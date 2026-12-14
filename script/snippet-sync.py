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
    verify   report whether every detected target is the correct link

Test hooks (not part of the contract):
    SNIPPET_SYNC_SOURCE    override the deployed source directory
    SNIPPET_SYNC_HOME      override $HOME for target resolution
    SNIPPET_SYNC_PLATFORM  override platform detection (darwin|windows|linux|wsl)
    SNIPPET_SYNC_APPDATA   override the Windows APPDATA root (also feeds WSL)
"""

import os
import platform
import re
import stat
import subprocess
import sys
from pathlib import Path

REPO_HOME = Path(__file__).resolve().parents[1] / "home"
SOURCE_DIR = Path(os.environ.get("SNIPPET_SYNC_SOURCE", REPO_HOME / "snippets" / "vscode"))
HOME_DIR = Path(os.environ.get("SNIPPET_SYNC_HOME", Path.home()))

# The previous deployment linked <editor>/User/snippets/<name>.json to
# <repo>/home/snippets/<name>.json. The repo was historically checked out at
# ~/.dotfiles, so leftovers may resolve under either root; both are proven
# managed payloads, never user data.
LEGACY_DIRS = {SOURCE_DIR.parent, Path.home() / ".dotfiles" / "home" / "snippets"}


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
    appdata = _windows_appdata() if plat in ("windows", "wsl") else None
    candidates = []
    if plat == "darwin":
        base = HOME_DIR / "Library" / "Application Support"
        candidates = [("Code", base / "Code"), ("Cursor", base / "Cursor")]
    elif plat == "windows":
        if appdata:
            candidates = [("Code", appdata / "Code"), ("Cursor", appdata / "Cursor")]
    else:  # linux / wsl
        base = HOME_DIR / ".config"
        candidates = [("Code", base / "Code"), ("Cursor", base / "Cursor")]
        if plat == "wsl" and appdata:
            candidates += [
                ("Code (Windows)", appdata / "Code"),
                ("Cursor (Windows)", appdata / "Cursor"),
            ]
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


def _dir_adoptable(target):
    """Every entry below target is a real directory or a known leftover
    link. An unreadable or foreign entry makes the whole target a conflict."""
    try:
        entries = list(os.scandir(target))
    except OSError:
        return False
    for entry in entries:
        kind = _entry_kind(entry.path)
        if kind == "dir":
            if not _dir_adoptable(entry.path):
                return False
        elif kind == "link":
            if not _known_leftover(entry.path, entry.name):
                return False
        else:
            return False
    return True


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


def _remove_adopted_dir(target):
    """Delete the known leftover links and emptied directories proven by
    _dir_adoptable, deepest first. Returns False if anything remains."""
    for root, dirs, files in os.walk(target, topdown=False):
        for name in files:
            os.remove(os.path.join(root, name))
        for name in dirs:
            path = os.path.join(root, name)
            # os.walk does not descend into symlinked dirs; remove the link
            # itself, never rmdir through it.
            if os.path.islink(path):
                os.remove(path)
            else:
                os.rmdir(path)
    try:
        os.rmdir(target)
    except OSError:
        return False
    return not os.path.lexists(target)


def _apply(src, dst, action):
    if action == "adopt":
        if not _dir_adoptable(dst) or not _remove_adopted_dir(dst):
            return False, "target changed during adoption; left untouched"
    try:
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        os.symlink(src, dst, target_is_directory=True)
    except OSError as exc:
        return False, f"symlink failed: {exc}"
    return True, "linked"


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("link", "verify"):
        print("Usage: snippet-sync.py {link|verify}", file=sys.stderr)
        sys.exit(2)
    cmd = sys.argv[1]

    if not SOURCE_DIR.is_dir():
        print(f"snippet source missing: {SOURCE_DIR}", file=sys.stderr)
        sys.exit(1)

    src = str(SOURCE_DIR)
    targets = list(editor_targets())
    if not targets:
        print("no VS Code/Cursor install detected; nothing to do")
        return 0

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
        return 1 if failed or any(a != "ok" for _, _, a, _ in plans) else 0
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
