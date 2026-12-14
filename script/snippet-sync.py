#!/usr/bin/env python3
"""
Deploy the shared snippet tree to VS Code and Cursor as directory symlinks.

Source of truth: <repo>/home/snippets/vscode/ — VS Code-format snippet JSON
only. The LuaSnip package.json manifest stays one level up at
home/snippets/package.json and is never deployed to editors. Neovim reads
the same files through the manifest (see home/vimfiles/nvim/init.lua).

Each detected editor install gets ONE directory symlink:

    <editor config root>/User/snippets -> <repo>/home/snippets/vscode

An install is detected by its existing config root; roots for apps that are
not installed are never created. Every target is preflighted before anything
changes: a target that already is the correct link is a no-op, a real
 directory containing only known per-file links from the previous deployment
 is adopted, and anything else (unmanaged snippets, foreign symlinks,
different content) is a conflict that is left untouched.

Commands:
    link     deploy (preflight all targets, then apply)
    verify   report whether every detected target is the correct link and
             the LuaSnip package manifest matches the snippet files

Test hooks (not part of the contract):
    SNIPPET_SYNC_SOURCE    override the deployed source directory
    SNIPPET_SYNC_HOME      override $HOME for target resolution
    SNIPPET_SYNC_PLATFORM  override platform detection (darwin|windows|linux|wsl)
    SNIPPET_SYNC_APPDATA   override the Windows APPDATA root
    SNIPPET_SYNC_TEST_FAIL_LINK   make the replacement-link creation fail
    SNIPPET_SYNC_TEST_ADOPT_HOOK  python code evaluated between the temp
                                  link and deletion (target = `target`)
"""

import json
import os
import platform
import re
import stat
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
REPO_HOME = REPO_ROOT / "home"
SOURCE_DIR = Path(os.environ.get("SNIPPET_SYNC_SOURCE", REPO_HOME / "snippets" / "vscode"))
HOME_DIR = Path(os.environ.get("SNIPPET_SYNC_HOME", Path.home()))


def _in_linked_worktree():
    """True when this checkout is a linked git worktree (git-dir differs
    from git-common-dir) — the deployment-entry guard from dotfiles#375:
    ticket worktrees must not rewrite the live deployment."""
    if os.environ.get("DOTFILES_DEPLOY_FROM_WORKTREE") == "1":
        return False
    try:
        gd = subprocess.run(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "--git-dir"],
            capture_output=True, text=True, timeout=15,
        )
        cd = subprocess.run(
            ["git", "-C", str(REPO_ROOT), "rev-parse", "--git-common-dir"],
            capture_output=True, text=True, timeout=15,
        )
        if gd.returncode != 0 or cd.returncode != 0:
            return False
        def resolve(p):
            p = p.strip()
            path = Path(p)
            if not path.is_absolute():
                path = REPO_ROOT / path
            return path.resolve()
        return resolve(gd.stdout) != resolve(cd.stdout)
    except (OSError, subprocess.SubprocessError):
        return False

# The previous deployment linked <editor>/User/snippets/<name>.json to
# <repo>/home/snippets/<name>.json. The repo was historically checked out at
# ~/.dotfiles, so leftovers may resolve under either root; both are proven
# managed payloads, never user data.
LEGACY_DIRS = {SOURCE_DIR.parent, HOME_DIR / ".dotfiles" / "home" / "snippets"}


def _platform():
    override = os.environ.get("SNIPPET_SYNC_PLATFORM")
    if override:
        return override
    system = platform.system().lower()
    if system == "windows":
        return "windows"
    if system == "darwin":
        return "darwin"
    if os.environ.get("WSL_DISTRO_NAME") or "microsoft" in platform.release().lower():
        return "wsl"
    return "linux"


def _windows_appdata():
    override = os.environ.get("SNIPPET_SYNC_APPDATA")
    if override:
        return Path(override)
    appdata = os.environ.get("APPDATA")
    if appdata:
        return Path(appdata)
    # WSL: ask Windows for %APPDATA% and translate the path through /mnt.
    try:
        out = subprocess.run(
            ["cmd.exe", "/c", "echo", "%APPDATA%"],
            capture_output=True, text=True, timeout=15,
        )
        match = re.match(r"^([A-Za-z]):[\\/](.*)$", out.stdout.strip().splitlines()[0].strip())
        if match:
            rest = match.group(2).replace("\\", "/")
            return Path(f"/mnt/{match.group(1).lower()}/{rest}")
    except (OSError, subprocess.SubprocessError, IndexError):
        pass
    return None


def editor_targets():
    """Yield (app label, User/snippets dir) for each detected install.

    An app counts as installed when its config root already exists; the
    User/snippets path itself is never used as the signal because creating
    it for an absent app would manufacture configuration roots.
    """
    plat = _platform()
    appdata = _windows_appdata() if plat == "windows" else None
    candidates = []
    if plat == "darwin":
        base = HOME_DIR / "Library" / "Application Support"
        candidates = [("Code", base / "Code"), ("Cursor", base / "Cursor")]
    elif plat == "windows":
        if appdata:
            candidates = [("Code", appdata / "Code"), ("Cursor", appdata / "Cursor")]
    else:  # linux / wsl — WSL manages only its own ~/.config roots; the
        # Windows-side %APPDATA% installs belong to the Windows-native
        # deployment (script/link.ps1), whose symlinks WSL cannot create
        # readably (dotfiles#360 audit S4).
        base = HOME_DIR / ".config"
        candidates = [("Code", base / "Code"), ("Cursor", base / "Cursor")]
    for app, root in candidates:
        if root.is_dir():
            yield app, root / "User" / "snippets"


def _entry_kind(path):
    """Classify a directory entry: 'link', 'dir' or 'file'.

    Windows junctions/mount points are reparse points that os.path.islink
    does not report; they are treated as links so they must prove themselves
    as known leftovers instead of being scanned through.
    """
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode):
        return "link"
    if stat.S_ISDIR(st.st_mode):
        if getattr(st, "st_file_attributes", 0) & 0x400:
            return "link"
        return "dir"
    return "file"


def _resolve_link(path):
    try:
        target = os.readlink(path)
    except OSError:
        return None
    # Windows stores absolute targets with a \\?\ prefix; strip it (and the
    # \\?\UNC\ form) so comparisons against plain paths still match.
    if target.startswith("\\\\?\\UNC\\"):
        target = "\\\\" + target[8:]
    elif target.startswith("\\\\?\\"):
        target = target[4:]
    if not os.path.isabs(target):
        target = os.path.join(os.path.dirname(path), target)
    return os.path.normcase(os.path.realpath(target))


def _known_leftover(path, name):
    """True when the link at path is a leftover of the per-file deployment:
    its target is exactly <legacy snippets root>/<name>, where the name is
    the link's own file name. Links for snippets since deleted from the repo
    still qualify — they resolve inside the managed payload either way."""
    if os.path.sep in name or "/" in name or name in ("", ".", ".."):
        return False
    resolved = _resolve_link(path)
    if resolved is None:
        return False
    for legacy in LEGACY_DIRS:
        expected = os.path.normcase(os.path.realpath(legacy / name))
        if resolved == expected:
            return True
    return False


def _dir_snapshot(target):
    """Record the exact tree _dir_adoptable proves safe (dotfiles#360 audit
    S1/S2, same contract as managed_dir_snapshot): returns (links, dirs)
    where links is a list of (path, raw target text) for every known
    leftover symlink and dirs every real directory including target
    itself — or None on any unmanaged entry."""
    links = []
    dirs = []

    def walk(d):
        try:
            entries = list(os.scandir(d))
        except OSError:
            return False
        for entry in entries:
            kind = _entry_kind(entry.path)
            if kind == "dir":
                dirs.append(Path(entry.path))
                if not walk(entry.path):
                    return False
            elif kind == "link":
                if not _known_leftover(entry.path, entry.name):
                    return False
                try:
                    raw = os.readlink(entry.path)
                except OSError:
                    return False
                links.append((Path(entry.path), raw))
            else:
                return False
        return True

    if not walk(target):
        return None
    dirs.append(Path(target))
    return links, dirs


def _dir_adoptable(target):
    """Every entry below target is a real directory or a known leftover
    link. An unreadable or foreign entry makes the whole target a conflict."""
    return _dir_snapshot(target) is not None


def _same_link(target, source):
    resolved = _resolve_link(target)
    return resolved is not None and resolved == os.path.normcase(os.path.realpath(source))


def _plan(src, dst):
    """Classify one target without touching it."""
    if os.path.islink(dst):
        if _same_link(dst, src):
            return "ok", "already linked"
        return "conflict", f"symlink points elsewhere (expected {src})"
    if not os.path.lexists(dst):
        return "link", "absent"
    kind = _entry_kind(dst)
    if kind == "link":
        return "conflict", "reparse point where the snippet directory belongs"
    if kind == "dir":
        if _dir_adoptable(dst):
            return "adopt", "directory holds only known managed links"
        return "conflict", "directory contains unmanaged snippets or links"
    return "conflict", "a non-directory file occupies the snippets path"


def _remove_snapshot(snapshot):
    """Delete exactly the snapshot-recorded entries (dotfiles#360 audit
    S2): each link only while it still is the recorded link with the same
    raw target, directories only via rmdir which refuses anything not
    empty — an entry added or changed after the snapshot can never be
    deleted. Returns False on any mismatch so the caller restores."""
    links, dirs = snapshot
    for path, raw in links:
        try:
            if not (os.path.islink(path) and os.readlink(path) == raw):
                return False
            os.remove(path)
        except OSError:
            return False
    for d in sorted(dirs, key=lambda p: len(p.parts), reverse=True):
        try:
            os.rmdir(d)
        except OSError:
            return False
    return True


def _restore_snapshot(snapshot):
    """Recreate the recorded tree after a failed adoption: directories
    first so links land inside them, then each leftover link with its
    original target text. Best effort — the caller still reports failure."""
    links, dirs = snapshot
    for d in dirs:
        try:
            os.makedirs(d, exist_ok=True)
        except OSError:
            pass
    for path, raw in links:
        try:
            if not os.path.lexists(path):
                os.symlink(raw, path)
        except OSError:
            pass


def _read_through(dst):
    """Real I/O through the deployed link: an unreadable link is not a
    successful deployment (same contract as link.ps1's probe)."""
    try:
        os.listdir(dst)
        return True
    except OSError:
        return False


def _apply(src, dst, action):
    dst = Path(dst)
    snapshot = None
    tmp = None
    if action == "adopt":
        snapshot = _dir_snapshot(dst)
        if snapshot is None:
            return False, "target is not adoptable; left untouched"
        # The replacement link is created BEFORE anything is deleted, so a
        # permission failure leaves the old deployment fully intact
        # (dotfiles#360 audit S1).
        tmp = dst.parent / f".{dst.name}.dotfiles-adopt-{os.getpid()}-{id(dst):x}"
        hook = os.environ.get("SNIPPET_SYNC_TEST_FAIL_LINK")
        if hook:
            return False, f"symlink failed: {hook}"
        try:
            os.symlink(src, tmp, target_is_directory=True)
        except OSError as exc:
            return False, f"symlink failed: {exc}"
        inject = os.environ.get("SNIPPET_SYNC_TEST_ADOPT_HOOK")
        if inject:
            try:
                exec(inject, {"os": os, "Path": Path, "target": dst})
            except Exception:
                pass
        if not _remove_snapshot(snapshot) or os.path.lexists(dst):
            _restore_snapshot(snapshot)
            _remove_quiet(tmp)
            return False, "target changed during adoption; recorded tree restored"
    else:
        try:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if os.environ.get("SNIPPET_SYNC_TEST_FAIL_LINK"):
                raise OSError(os.environ["SNIPPET_SYNC_TEST_FAIL_LINK"])
            os.symlink(src, dst, target_is_directory=True)
        except OSError as exc:
            return False, f"symlink failed: {exc}"
        if not _read_through(dst):
            _remove_quiet(dst)
            return False, "link created but cannot be read through"
        return True, "linked"

    try:
        os.rename(tmp, dst)
    except OSError as exc:
        _restore_snapshot(snapshot)
        _remove_quiet(tmp)
        return False, f"rename failed: {exc}"
    _remove_quiet(tmp)
    if not _read_through(dst):
        _remove_quiet(dst)
        _restore_snapshot(snapshot)
        return False, "link created but cannot be read through"
    return True, "linked"


def _remove_quiet(path):
    try:
        os.remove(path)
    except OSError:
        pass


def _manifest_problems():
    """LuaSnip from_vscode loads only the files registered in
    home/snippets/package.json contributes.snippets (dotfiles#360 audit
    S5): every deployed snippet JSON must be registered and every
    registration must have a file, or the snippet silently loads on the
    GUI editors but not in Neovim."""
    pkg = SOURCE_DIR.parent / "package.json"
    problems = []
    try:
        data = json.loads(pkg.read_text(encoding="utf-8"))
        snippets = data.get("contributes", {}).get("snippets", [])
        # contributes.snippets is a list of {"language": ..., "path": ...};
        # several languages may share one file, so compare file names.
        registered = {Path(entry["path"]).name for entry in snippets}
    except (OSError, ValueError, AttributeError, KeyError, TypeError) as exc:
        return [f"cannot read snippet manifest {pkg}: {exc}"]
    files = {p.name for p in SOURCE_DIR.glob("*.json")}
    for name in sorted(files - registered):
        problems.append(f"{name} is not registered in package.json contributes.snippets")
    for name in sorted(registered - files):
        problems.append(f"contributes.snippets entry {name} has no file in {SOURCE_DIR}")
    return problems


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("link", "verify"):
        print("Usage: snippet-sync.py {link|verify}", file=sys.stderr)
        sys.exit(2)
    cmd = sys.argv[1]

    worktree = _in_linked_worktree()
    if worktree:
        if cmd == "link":
            print(
                f"refusing to deploy snippets from a linked git worktree ({REPO_ROOT}); "
                "run from the primary deployment clone or set DOTFILES_DEPLOY_FROM_WORKTREE=1",
                file=sys.stderr,
            )
            return 1
        print("notice: linked git worktree detected; link mode will refuse without DOTFILES_DEPLOY_FROM_WORKTREE=1")

    if not SOURCE_DIR.is_dir():
        # A repository without the snippet payload skips the step entirely
        # (same gate as script/link.ps1); it is not a deployment failure.
        print("snippet payload absent; nothing to do")
        return 0

    # The LuaSnip manifest must cover exactly the deployed snippet files;
    # drift means a snippet loads on the GUI editors but not in Neovim, so
    # it is reported even when no GUI editor is installed.
    manifest_problems = _manifest_problems()
    for problem in manifest_problems:
        print(f"manifest  {'':15}  {problem}", file=sys.stderr)

    if worktree and cmd == "verify":
        # Live snippet links resolve into the primary deployment checkout,
        # not this worktree, so deployment-state comparison would report
        # false drift. Only the repo-local manifest consistency above is
        # meaningful here (dotfiles#375).
        return 1 if manifest_problems else 0

    src = str(SOURCE_DIR)
    targets = list(editor_targets())
    if not targets:
        print("no VS Code/Cursor install detected; nothing to do")
        return 1 if cmd == "verify" and manifest_problems else 0

    plans = []
    failed = False
    for app, dst in targets:
        dst = str(dst)
        action, detail = _plan(src, dst)
        plans.append((app, dst, action, detail))
        if action == "conflict":
            failed = True

    for app, dst, action, detail in plans:
        print(f"{action:9} {app:15} {dst}  ({detail})")

    if cmd == "verify":
        return 1 if failed or manifest_problems or any(a != "ok" for _, _, a, _ in plans) else 0
    if failed:
        print("conflicts found; nothing was changed", file=sys.stderr)
        return 1

    status = 0
    for app, dst, action, _ in plans:
        if action == "ok":
            continue
        ok, detail = _apply(src, dst, action)
        print(f"{'linked' if ok else 'error':9} {app:15} {dst}  ({detail})")
        if not ok:
            status = 1
    return status


if __name__ == "__main__":
    sys.exit(main())
