#!/usr/bin/env bash
# skill-graph-overlay.sh — keep ONE skill-graph registration, owned by the
# CLI.
#
# The Claude Code settings are composed from the shared baseline plus the
# machine-local overlay, and the composer APPENDS overlay entries the
# baseline does not carry. A skill-graph registration therefore survives
# twice — once from the overlay, once imported from the live file — and a
# registration left over from an older release survives forever: that is
# how a hook came to name `skill-graph-recommend-hook`, a file that no
# longer exists, so every session's hook exited 127
# (rebuildup/skill-graph#600).
#
# The skill-graph CLI owns its own registration: `adapter enable` writes it
# into the live file and removes what it wrote before. This step refreshes
# that registration where the CLI is installed, and then makes the
# overlay's copy equal the live file's — so the composer imports nothing
# new, the composed file matches the live file, and the next run is
# identical. A stale overlay entry that the live file does not have goes
# with it.
#
# It touches only skill-graph entries: every other hook, plugin and
# setting in the overlay is left alone. It is idempotent.
set -euo pipefail

live="$HOME/.claude/settings.json"
overlay="${XDG_CONFIG_HOME:-$HOME/.config}/dotfiles/claude/settings.local.json"

# 1. The CLI writes the registration into the live file; it also removes
#    the ones it wrote before (an older release's hook binary, a
#    registration that carried an environment prefix).
if command -v skill-graph >/dev/null 2>&1; then
  for runtime in claude-code codex opencode; do
    if skill-graph adapter status "$runtime" --user 2>/dev/null | grep -q "skill-graph"; then
      skill-graph adapter enable "$runtime" --user >/dev/null 2>&1 || true
    fi
  done
fi

[ -f "$overlay" ] || exit 0
[ -f "$live" ] || exit 0

python3 - "$overlay" "$live" <<'PY'
import json, sys


def is_ours(command: str) -> bool:
    """A skill-graph registration: the legacy hook binary, or ours by
    marker. A foreign hook that merely mentions skill-graph is not ours."""
    if "# skill-graph-managed" in command:
        return True
    for word in command.split():
        if word.strip("\"'").rsplit("/", 1)[-1] == "skill-graph-recommend-hook":
            return True
    return False


overlay_path, live_path = sys.argv[1], sys.argv[2]
with open(overlay_path, encoding="utf-8") as fh:
    overlay = json.load(fh)
with open(live_path, encoding="utf-8") as fh:
    live = json.load(fh)

live_ours = {
    str(h.get("command", ""))
    for entries in (live.get("hooks") or {}).values()
    for group in entries
    for h in group.get("hooks", [])
    if isinstance(h, dict) and is_ours(str(h.get("command", "")))
}

hooks = overlay.get("hooks")
if not isinstance(hooks, dict):
    sys.exit(0)

changed = False
for event, groups in list(hooks.items()):
    if not isinstance(groups, list):
        continue
    kept = []
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
            kept.append(group)
            continue
        rest = []
        for h in group["hooks"]:
            command = str(h.get("command", "")) if isinstance(h, dict) else ""
            if is_ours(command):
                changed = True
                # Keep it only when the live file carries the same
                # registration: the stale one is dropped, the current one
                # is left for the composer to keep.
                if command in live_ours:
                    rest.append(h)
                continue
            rest.append(h)
        if not rest:
            continue
        group = dict(group)
        group["hooks"] = rest
        kept.append(group)
    hooks[event] = kept

if not changed:
    sys.exit(0)

with open(overlay_path, "w", encoding="utf-8") as fh:
    json.dump(overlay, fh, indent=2)
    fh.write("\n")
print(f"reconciled the overlay's skill-graph registrations: {overlay_path}")
PY
