#!/usr/bin/env bash
# skill-graph/overlay.sh — keep ONE skill-graph registration, owned by the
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
# that registration — but ONLY where the machine already opted in: the
# status counts the CLI's OWN entries, so a disabled route, a plugin-only
# route or a route with no binary is left alone, and a second integration
# is never created. A refresh that fails is reported and stops the step;
# it is never papered over by copying whatever the live file happens to
# hold.
#
# It touches only skill-graph entries: every other hook, plugin and
# setting in the overlay is left alone. It is idempotent.
set -euo pipefail

overlay="${XDG_CONFIG_HOME:-$HOME/.config}/dotfiles/claude/settings.local.json"
live="$HOME/.claude/settings.json"

python3 - "$overlay" "$live" "${1:-all}" <<'PY'
import json, os, re, shutil, subprocess, sys

overlay_path, live_path, mode = sys.argv[1], sys.argv[2], sys.argv[3]
if mode not in {"all", "refresh", "reconcile"}:
    sys.stderr.write("usage: skill-graph/overlay.sh [all|refresh|reconcile]\n")
    sys.exit(2)

RUNTIMES = ("claude-code", "codex", "opencode")
# The CLI's status line: "<runtime> (--user): enabled — 2 entries in <path>".
STATUS = re.compile(r":\s*(enabled|disabled|broken)\s+—\s+(\d+)\s+entr")


def is_ours(command: str) -> bool:
    """A skill-graph registration: the legacy hook binary, or ours by
    marker. A foreign hook that merely mentions skill-graph is not ours."""
    if "# skill-graph-managed" in command:
        return True
    for word in command.split():
        if word.strip("\"'").rsplit("/", 1)[-1] == "skill-graph-recommend-hook":
            return True
    return False


def hook_runtime(command: str):
    words = command.split()
    if "hook" not in words:
        return None
    index = words.index("hook")
    return words[index + 1] if index + 1 < len(words) else None


def has_explicit_override(config) -> set[str]:
    """The runtimes whose registration names its own binary.

    A registration that carries a SKILL_GRAPH_BIN override is an
    explicit choice — the candidate a machine is trialling, say — and the
    managed refresh must not replace it behind the owner's back."""
    out = set()
    for groups in (config.get("hooks") or {}).values():
        if not isinstance(groups, list):
            continue
        for group in groups:
            if not isinstance(group, dict):
                continue
            for hook in group.get("hooks", []):
                if not isinstance(hook, dict):
                    continue
                command = str(hook.get("command", ""))
                if "SKILL_GRAPH_BIN=" not in command:
                    continue
                runtime = hook_runtime(command)
                if runtime:
                    out.add(runtime)
    return out


def pick_live_groups(live, overlay_overrides):
    """The live file's skill-graph groups: the current registration, in the
    shape the CLI writes it. Only the LAST one is kept — the CLI writes its
    own last, and a registration left over from an older release is the
    earlier one."""
    live_groups = {}
    for event, groups in (live.get("hooks") or {}).items():
        if not isinstance(groups, list):
            continue
        picked = []
        for group in groups:
            if not isinstance(group, dict):
                continue
            hooks = [
                h
                for h in group.get("hooks", [])
                if isinstance(h, dict) and is_ours(str(h.get("command", "")))
            ]
            hooks = [
                h for h in hooks
                if hook_runtime(str(h.get("command", ""))) not in overlay_overrides
            ]
            if hooks:
                picked.append(dict(group, hooks=hooks))
        if picked:
            last = picked[-1]
            last["hooks"] = last["hooks"][-1:]
            live_groups[event] = [last]
    return live_groups


def refresh(binary: str, live_config, overlay_config) -> list[str]:
    """Refresh the registration of the runtimes this machine opted in.

    The status counts the CLI's OWN entries: a route with none of them is
    not ours to touch, so a disabled route, a plugin-only route and a
    route whose binary is missing are all left alone — a second
    integration is never created. A refresh that fails is an error."""
    refreshed = []
    overridden = has_explicit_override(live_config) | has_explicit_override(overlay_config)
    # `adapter enable` resolves what it embeds on its own (env, then
    # PATH), so invoking the candidate binary is not enough — PATH's
    # stable install would be embedded. SKILL_GRAPH_BIN makes the
    # resolved binary explicit to the child.
    child_env = dict(os.environ, SKILL_GRAPH_BIN=binary)
    for runtime in RUNTIMES:
        probe = subprocess.run(
            [binary, "adapter", "status", runtime, "--user"],
            capture_output=True, text=True, env=child_env,
        )
        match = STATUS.search(probe.stdout)
        if not match:
            # No config file, or an unexpected shape: nothing to do.
            continue
        state, count = match.group(1), int(match.group(2))
        if runtime in overridden:
            # An explicit override is the machine's own choice; the
            # managed refresh does not replace it.
            continue
        if state != "enabled" and not (state == "broken" and count >= 1):
            # Not enabled, or carrying none of our entries: this machine
            # has not opted in for this runtime. A BROKEN route still
            # carrying our entries is ours to repair — a removed
            # candidate leaves a dead path behind, and skipping it would
            # keep the rollback broken forever.
            continue
        result = subprocess.run(
            [binary, "adapter", "enable", runtime, "--user"],
            capture_output=True, text=True, env=child_env,
        )
        if result.returncode != 0:
            sys.stderr.write(
                "skill-graph adapter enable %s failed: %s\n"
                % (runtime, (result.stderr or result.stdout).strip())
            )
            sys.exit(1)
        refreshed.append(runtime)
    return refreshed


def _version_key(name: str):
    # Numeric compare for version directory names like "1.0.1": a plain
    # string sort would rank "9.9.0" above "10.0.0".
    return [int(p) if p.isdigit() else -1 for p in re.split(r"[.-]", name)]


def _newest_version(root: str, real_only: bool = False):
    try:
        names = os.listdir(root)
    except OSError:
        return None
    versions = []
    for name in names:
        path = os.path.join(root, name)
        if not name[:1].isdigit() or not os.path.isdir(path):
            continue
        # With real_only, a symlinked alias (latest, 0.6, global) must
        # not count as a second version.
        if real_only and os.path.islink(path):
            continue
        versions.append(name)
    return max(versions, key=_version_key) if versions else None


def resolve_binary():
    """The binary the managed refresh registers.

    SKILL_GRAPH_BIN wins — it is the owner's own choice — then the
    candidate under trial while it is strictly newer than the managed
    mise install, then PATH. Once a published release catches up, the
    managed path takes over again so a stale candidate can never shadow
    a later update (rebuildup/pc-setup#445)."""
    override = os.environ.get("SKILL_GRAPH_BIN")
    if override:
        if os.sep in override or os.access(override, os.X_OK) or shutil.which(override):
            return override
        # Set but unresolvable: do not let it poison `adapter enable`
        # inside the refresh — resolve the managed binary instead.
        os.environ.pop("SKILL_GRAPH_BIN", None)
    state = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    cand_root = os.path.join(state, "pc-setup", "skill-graph-candidate")
    candidate = _newest_version(cand_root)
    if candidate:
        data = os.environ.get("MISE_DATA_DIR") or os.path.join(
            os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "mise")
        stable = _newest_version(
            os.path.join(data, "installs", "github-rebuildup-skill-graph"), real_only=True)
        binary = os.path.join(cand_root, candidate, "skill-graph")
        if (stable is None or _version_key(candidate) > _version_key(stable)) \
                and os.access(binary, os.X_OK):
            return binary
    return shutil.which("skill-graph")


binary = resolve_binary()
if not binary:
    # Without the CLI the registration cannot be verified or refreshed,
    # and a stale one cannot be told from a current one. Touching the
    # overlay now would copy whatever the live file happens to hold and
    # call it success — so the step says what it did and stops.
    print("no skill-graph CLI found: the adapter registration was left alone")
    sys.exit(0)
live_config = {}
if os.path.exists(live_path):
    with open(live_path, encoding="utf-8") as fh:
        live_config = json.load(fh)
overlay_config = {}
if os.path.exists(overlay_path):
    with open(overlay_path, encoding="utf-8") as fh:
        overlay_config = json.load(fh)
refreshed = [] if mode == "reconcile" else refresh(binary, live_config, overlay_config)
# The selection the refresh just produced must survive the compose step
# between refresh and reconcile: array merge deduplicates without
# reordering, so the composed live file can present a stale group as the
# last registration. refresh captures its selection to this file and the
# immediately following reconcile consumes it.
selection_path = overlay_path + ".refresh-selection.json"
if mode == "refresh":
    for runtime in refreshed:
        print("refreshed the skill-graph adapter: %s" % runtime)
    if refreshed and os.path.exists(live_path):
        with open(live_path, encoding="utf-8") as fh:
            refreshed_live = json.load(fh)
        selection = {
            "groups": pick_live_groups(
                refreshed_live, has_explicit_override(overlay_config)
            )
        }
        with open(selection_path, "w", encoding="utf-8") as fh:
            json.dump(selection, fh)
            fh.write("\n")
    elif os.path.exists(selection_path):
        os.remove(selection_path)
    sys.exit(0)

if not os.path.exists(overlay_path) or not os.path.exists(live_path):
    # Nothing to reconcile: the composer will import the live file's
    # registration on the next run.
    for runtime in refreshed:
        print("refreshed the skill-graph adapter: %s" % runtime)
    sys.exit(0)

with open(overlay_path, encoding="utf-8") as fh:
    overlay = json.load(fh)
with open(live_path, encoding="utf-8") as fh:
    live = json.load(fh)

overlay_overrides = has_explicit_override(overlay)
if mode == "reconcile" and os.path.exists(selection_path):
    # Use the selection captured right after refresh — before compose could
    # reorder the live file's groups — instead of re-deriving it here.
    with open(selection_path, encoding="utf-8") as fh:
        live_groups = (json.load(fh) or {}).get("groups") or {}
    os.remove(selection_path)
else:
    if os.path.exists(selection_path):
        os.remove(selection_path)
    live_groups = pick_live_groups(live, overlay_overrides)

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
        rest = [
            h
            for h in group["hooks"]
            if not (
                isinstance(h, dict)
                and is_ours(str(h.get("command", "")))
                and not (
                    "SKILL_GRAPH_BIN=" in str(h.get("command", ""))
                    and hook_runtime(str(h.get("command", "")))
                )
            )
        ]
        if len(rest) != len(group["hooks"]):
            changed = True
            if rest:
                kept.append(dict(group, hooks=rest))
            continue
        kept.append(group)
    for group in live_groups.get(event, []):
        kept.append(group)
        changed = True
    hooks[event] = kept

if changed:
    with open(overlay_path, "w", encoding="utf-8") as fh:
        json.dump(overlay, fh, indent=2)
        fh.write("\n")
    print("reconciled the overlay's skill-graph registrations: %s" % overlay_path)
for runtime in refreshed:
    print("refreshed the skill-graph adapter: %s" % runtime)
PY
