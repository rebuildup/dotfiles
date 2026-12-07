#!/usr/bin/env bash
# skill-graph-overlay.sh — keep ONE skill-graph registration, and let the
# live file own it.
#
# The Claude Code settings are composed from the shared baseline plus the
# machine-local overlay, and the composer APPENDS overlay entries that the
# baseline does not carry. A skill-graph registration therefore survives
# twice: once from the overlay and once imported from the live file, and
# a registration left over from an older release survives forever — that
# is how a hook came to name `skill-graph-recommend-hook`, a file that no
# longer exists, so every session's hook exited 127
# (rebuildup/skill-graph#600).
#
# The skill-graph CLI owns its own registration: `adapter enable` writes it
# into the live file and removes the ones it wrote before. This step only
# clears the overlay's copies, so the composer imports exactly the live
# file's current registration — one entry per event, never a stale one,
# and no duplicate injection.
#
# It touches only skill-graph entries: every other hook, plugin and
# setting in the overlay is left alone. It is idempotent.
set -euo pipefail

overlay="${XDG_CONFIG_HOME:-$HOME/.config}/dotfiles/claude/settings.local.json"
[ -f "$overlay" ] || exit 0

python3 - "$overlay" <<'PY'
import json, sys

path = sys.argv[1]
with open(path, encoding="utf-8") as fh:
    config = json.load(fh)


def is_ours(command: str) -> bool:
    """A skill-graph registration: the legacy hook binary, or ours by
    marker. A foreign hook that merely mentions skill-graph is not ours."""
    if "# skill-graph-managed" in command:
        return True
    words = command.split()
    for word in words:
        name = word.strip("\"'").rsplit("/", 1)[-1]
        if name == "skill-graph-recommend-hook":
            return True
    return False


hooks = config.get("hooks")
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
        ours = [h for h in group["hooks"] if isinstance(h, dict) and is_ours(str(h.get("command", "")))]
        rest = [h for h in group["hooks"] if h not in ours]
        if ours:
            changed = True
            if not rest:
                # The group existed only for skill-graph: drop it.
                continue
            group = dict(group)
            group["hooks"] = rest
        kept.append(group)
    hooks[event] = kept

if not changed:
    sys.exit(0)

with open(path, "w", encoding="utf-8") as fh:
    json.dump(config, fh, indent=2)
    fh.write("\n")
print(f"cleared the overlay's skill-graph registrations: {path}")
PY
