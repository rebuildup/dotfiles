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
    register sync home/snippets/package.json contributes.snippets with the
             snippet files (recovery for drift created outside :SnippetEdit,
             which now registers on the edit path itself — dotfiles#360)
    edit     the :SnippetEdit transaction: under the manifest lock,
             register <lang> AND create vscode/<lang.json without
             overwriting, rolling the registration back if creation
             fails. This script is the ONLY updater of the manifest and
             snippet files; Neovim's snippet_edit.lua is a thin adapter.

Concurrency (ADR-0033): every manifest writer serializes on an OS-level
lock at <package.json>.lock (flock/msvcrt). The kernel releases it when
the holder dies, so a live writer is never broken no matter how long it
runs and a crashed writer never wedges the lock. Manifest replacement is
temp-write + byte-verify + preservation copy + atomic rename + committed
re-read; failures restore the original bytes or report the preserved
.bak location.

Test hooks (not part of the contract):
    SNIPPET_SYNC_SOURCE    override the deployed source directory
    SNIPPET_SYNC_HOME      override $HOME for target resolution
    SNIPPET_SYNC_PLATFORM  override platform detection (darwin|windows|linux|wsl)
    SNIPPET_SYNC_APPDATA   override the Windows APPDATA root
    SNIPPET_SYNC_TEST_FAIL_LINK   make the replacement-link creation fail
    SNIPPET_SYNC_TEST_ADOPT_HOOK  python code evaluated between the temp
                                  link and the old-tree move-aside
                                  (target = `target`)
    SNIPPET_SYNC_TEST_PLACE_HOOK  python code evaluated after the
                                  move-aside, before the final link
                                  (target = `target`)
    SNIPPET_SYNC_TEST_RESTORE_FAIL  make the post-failure move-back fail
    SNIPPET_SYNC_TEST_MANIFEST_COMMIT_FAIL  make the manifest commit
                                  rename fail (verified-write contract test)
    SNIPPET_SYNC_TEST_SNIPPET_WRITE_FAIL  fail the edit snippet write
    SNIPPET_SYNC_TEST_SNIPPET_PARTIAL     write partial bytes then fail
    SNIPPET_SYNC_TEST_LOCK_HOLD   seconds to sleep inside the manifest
                                  lock during `edit` (concurrency tests)
"""

import contextlib
import json
import os
import platform
import random
import re
import shutil
import stat
import subprocess
import sys
import time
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
    where links is a sorted list of (path relative to target, raw target
    text) for every known leftover symlink and dirs every real directory
    relative to target including "." for target itself — or None on any
    unmanaged entry. Relative paths let the same record verify the tree
    after it is moved aside."""
    links = []
    dirs = []

    def walk(d, rel):
        try:
            entries = list(os.scandir(d))
        except OSError:
            return False
        for entry in entries:
            kind = _entry_kind(entry.path)
            child = entry.name if rel == "." else f"{rel}/{entry.name}"
            if kind == "dir":
                dirs.append(child)
                if not walk(entry.path, child):
                    return False
            elif kind == "link":
                if not _known_leftover(entry.path, entry.name):
                    return False
                try:
                    raw = os.readlink(entry.path)
                except OSError:
                    return False
                links.append((child, raw))
            else:
                return False
        return True

    if not walk(target, "."):
        return None
    dirs.append(".")
    links.sort()
    dirs.sort()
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


def _tree_matches(root, snapshot):
    """True when the tree at root is exactly the recorded snapshot: every
    recorded directory exists as a real directory, every recorded link is
    still a link with the same raw target, and no extra entries exist.
    Used to prove a moved-aside backup is still the old deployment before
    it is deleted (dotfiles#360 re-audit)."""
    links, dirs = snapshot
    found_dirs = set()
    found_links = {}

    def walk(d, rel):
        try:
            entries = list(os.scandir(d))
        except OSError:
            return False
        for entry in entries:
            kind = _entry_kind(entry.path)
            child = entry.name if rel == "." else f"{rel}/{entry.name}"
            if kind == "dir":
                found_dirs.add(child)
                if not walk(entry.path, child):
                    return False
            elif kind == "link":
                try:
                    found_links[child] = os.readlink(entry.path)
                except OSError:
                    return False
            else:
                return False
        return True

    if not walk(root, "."):
        return False
    found_dirs.add(".")
    return found_dirs == set(dirs) and found_links == dict(links)


def _move_aside(dst, snapshot):
    """Rename the recorded old deployment to a unique sibling backup path
    BEFORE the replacement link is placed (dotfiles#360 re-audit). The old
    tree is never deleted up front and never recreated entry-by-entry, so
    a failure at any later step can restore it with a single atomic
    rename. Returns (backup, error): backup is the preserved path whenever
    the tree was moved (even when the move itself failed verification),
    error is None on success."""
    backup = None
    for attempt in range(100):
        candidate = dst.parent / f".{dst.name}.dotfiles-adopt-old-{os.getpid()}-{attempt}"
        if not os.path.lexists(candidate):
            backup = candidate
            break
    if backup is None:
        return None, "no unique backup path available"
    try:
        os.rename(dst, backup)
    except OSError as exc:
        return None, f"could not preserve old deployment: {exc}"
    if not _tree_matches(backup, snapshot):
        # The moved tree does not match what was recorded; put it back and
        # refuse rather than preserve a tree we cannot account for.
        try:
            os.rename(backup, dst)
            return None, "moved tree did not match the recorded snapshot; restored"
        except OSError:
            return backup, ("moved tree did not match the recorded snapshot "
                            "and could not be restored")
    return backup, None


def _restore_moved(backup, dst):
    """Move the preserved old deployment back to dst. Returns True on
    success; on failure the caller must report the preserved path so the
    old deployment stays recoverable (dotfiles#360 re-audit)."""
    if os.environ.get("SNIPPET_SYNC_TEST_RESTORE_FAIL"):
        return False
    # Never rename over an occupied dst: on POSIX a rename onto an existing
    # empty directory would silently replace it, losing the foreign entry.
    if os.path.lexists(dst):
        return False
    try:
        os.rename(backup, dst)
        return True
    except OSError:
        return False


def _retire_backup(backup, snapshot):
    """Delete exactly the snapshot-recorded entries from the moved-aside
    backup — never a recursive delete (dotfiles#360 re-audit): an
    unrecorded file written into the backup after the match check must
    survive. Each link is removed only while it still is the recorded
    link with the same raw target, directories only via os.rmdir which
    refuses anything not empty, deepest first, the backup root last.
    Returns True only when the backup is fully gone."""
    links, dirs = snapshot
    # Verify every recorded link before deleting any, so a mismatch never
    # leaves a half-retired backup.
    for rel, raw in links:
        path = backup / rel
        try:
            if not (os.path.islink(path) and os.readlink(path) == raw):
                return False
        except OSError:
            return False
    for rel, raw in links:
        path = backup / rel
        try:
            if not (os.path.islink(path) and os.readlink(path) == raw):
                return False
            os.remove(path)
        except OSError:
            return False
    for rel in sorted((d for d in dirs if d != "."),
                      key=lambda s: s.count("/"), reverse=True):
        try:
            os.rmdir(backup / rel)
        except OSError:
            return False
    try:
        os.rmdir(backup)
    except OSError:
        return False
    return True


def _read_through(dst):
    """Real I/O through the deployed link: an unreadable link is not a
    successful deployment (same contract as link.ps1's probe)."""
    try:
        os.listdir(dst)
        return True
    except OSError:
        return False


def _fail_adoption(dst, tmp, backup, reason):
    """Shared failure path for adoption: remove the temp link, move the
    preserved old deployment back when possible, and report the preserved
    location when it is not — the old deployment must stay recoverable
    (dotfiles#360 re-audit)."""
    _remove_quiet(tmp)
    if backup is not None and os.path.lexists(backup):
        if _restore_moved(backup, dst):
            return False, f"{reason}; old deployment restored"
        return False, (
            f"{reason}; old deployment preserved at {backup} "
            "(move it back manually to recover)"
        )
    return False, reason


def _apply(src, dst, action):
    dst = Path(dst)
    if action == "adopt":
        snapshot = _dir_snapshot(dst)
        if snapshot is None:
            return False, "target is not adoptable; left untouched"
        # The replacement link is created BEFORE anything is moved, so a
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
        # Re-snapshot: the recorded tree must be unchanged since planning,
        # otherwise a foreign entry could be moved aside or deleted.
        if _dir_snapshot(dst) != snapshot:
            return _fail_adoption(dst, tmp, None,
                                  "target changed during adoption")
        # Preserve the old deployment by atomic rename BEFORE placing the
        # link — no delete-then-recreate window, no entry-by-entry restore
        # that can partially fail (dotfiles#360 re-audit).
        backup, move_error = _move_aside(dst, snapshot)
        if move_error is not None:
            return _fail_adoption(dst, tmp, backup, move_error)
        place = os.environ.get("SNIPPET_SYNC_TEST_PLACE_HOOK")
        if place:
            try:
                exec(place, {"os": os, "Path": Path, "target": dst})
            except Exception:
                pass
        try:
            # os.symlink fails when dst exists, so a foreign entry that
            # appeared after the move-aside can never be nested into or
            # overwritten.
            os.symlink(src, dst, target_is_directory=True)
        except OSError as exc:
            return _fail_adoption(dst, tmp, backup,
                                  f"placement failed: {exc}")
        _remove_quiet(tmp)
        if not _read_through(dst):
            _remove_quiet(dst)
            return _fail_adoption(dst, tmp, backup,
                                  "link created but cannot be read through")
        # Success: retire the preserved tree entry-by-entry, never by
        # recursive delete — anything unrecorded that appeared in the
        # backup survives and the backup stays at its reported path
        # (dotfiles#360 re-audit).
        if _retire_backup(backup, snapshot):
            pass
        else:
            print(f"notice: preserved old deployment at {backup} "
                  "(unrecorded or changed content; not deleted)",
                  file=sys.stderr)
        return True, "linked"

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


def _remove_quiet(path):
    try:
        os.remove(path)
    except OSError:
        pass


def _manifest_entries(pkg):
    data = json.loads(pkg.read_text(encoding="utf-8"))
    entries = data.get("contributes", {}).get("snippets")
    if not isinstance(entries, list):
        raise ValueError("contributes.snippets is not a list")
    return data, entries


def _manifest_problems():
    """LuaSnip from_vscode loads only the files registered in
    home/snippets/package.json contributes.snippets (dotfiles#360 audit
    S5): every deployed snippet JSON must be registered and every
    registration must have a file, or the snippet silently loads on the
    GUI editors but not in Neovim."""
    pkg = SOURCE_DIR.parent / "package.json"
    problems = []
    try:
        _, entries = _manifest_entries(pkg)
        # contributes.snippets is a list of {"language": ..., "path": ...};
        # several languages may share one file, so compare file names.
        registered = {Path(entry["path"]).name for entry in entries}
    except (OSError, ValueError, AttributeError, KeyError, TypeError) as exc:
        return [f"cannot read snippet manifest {pkg}: {exc}"]
    files = {p.name for p in SOURCE_DIR.glob("*.json")}
    for name in sorted(files - registered):
        problems.append(f"{name} is not registered in package.json contributes.snippets")
    for name in sorted(registered - files):
        problems.append(f"contributes.snippets entry {name} has no file in {SOURCE_DIR}")
    return problems


class _ManifestError(Exception):
    """The LuaSnip manifest could not be read or updated safely."""


_MANIFEST_LOCK_WAIT_S = 3


def _os_lock(fd, timeout_s):
    """Acquire an OS-level exclusive lock on `fd`. The kernel releases
    it automatically when the holding process dies, so a live writer's
    lock can never be mistaken for stale and a dead writer's lock never
    blocks forever. Returns False on timeout."""
    deadline = time.monotonic() + timeout_s
    if os.name == "nt":
        import msvcrt

        os.lseek(fd, 0, os.SEEK_SET)
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return True
            except OSError:
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.02)
    else:
        import fcntl

        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return True
            except OSError:
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.02)


def _os_unlock(fd):
    try:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass


@contextlib.contextmanager
def _manifest_lock(pkg):
    """OS-level exclusive lock on <pkg>.lock — the single serialization
    point for every manifest writer (this script is the only updater;
    Neovim reaches it through `snippet-sync.py edit`). Ownership is
    kernel-enforced: a crashed writer's lock is released by the OS, a
    live writer's lock is never broken regardless of how long it runs,
    and the lock file itself is never deleted."""
    lock = pkg.with_name(pkg.name + ".lock")
    try:
        fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o644)
    except OSError as exc:
        raise _ManifestError(f"cannot open manifest lock {lock}: {exc}")
    try:
        if not _os_lock(fd, _MANIFEST_LOCK_WAIT_S):
            raise _ManifestError(f"manifest is locked by another writer ({lock})")
        yield
    finally:
        _os_unlock(fd)
        os.close(fd)


def _write_manifest_verified(pkg, content, orig, keep_backup=False):
    """Replace pkg's bytes with `content` atomically (ADR-0033 contract
    shared with snippet_edit.lua): sibling temp write + byte verify,
    preservation copy of the current bytes at .bak, os.replace commit,
    committed-byte re-read, then backup removal — unless keep_backup is
    set, in which case the .bak path is returned on success so the caller
    can keep the original preserved until its whole transaction commits.
    Any failure leaves the original untouched or restores it; when even
    the restore fails the preserved location is reported. Returns
    (ok, message, artifact) where artifact is the .bak path when it must
    be kept or reported."""
    stamp = f"{os.getpid()}-{time.time_ns()}-{random.randint(0, 10**8)}"
    tmp = pkg.with_name(f"{pkg.name}.tmp-{stamp}")
    bak = pkg.with_name(f"{pkg.name}.bak-{stamp}")
    # The .bak copy is deleted on every path except the one that reports
    # or keeps it.
    keep_bak = False
    try:
        try:
            tmp.write_bytes(content)
        except OSError as exc:
            return False, f"temp write failed: {exc}", None
        try:
            if tmp.read_bytes() != content:
                return False, "temp write verification failed", None
        except OSError as exc:
            return False, f"temp write verification failed: {exc}", None

        have_bak = False
        if orig is not None:
            try:
                bak.write_bytes(orig)
                if bak.read_bytes() != orig:
                    return False, "backup verification failed", None
            except OSError as exc:
                return False, f"backup write failed: {exc}", None
            have_bak = True

        try:
            if os.environ.get("SNIPPET_SYNC_TEST_MANIFEST_COMMIT_FAIL"):
                raise OSError("injected commit failure")
            os.replace(tmp, pkg)
        except OSError as exc:
            return False, f"commit rename failed: {exc}", None

        try:
            committed = pkg.read_bytes()
        except OSError:
            committed = None
        if committed == content:
            if keep_backup:
                keep_bak = True
                return True, "", str(bak)
            return True, "", None

        restored = False
        if orig is None:
            try:
                pkg.unlink()
                restored = True
            except OSError:
                pass
        else:
            rtmp = pkg.with_name(f"{pkg.name}.restore-{stamp}")
            try:
                rtmp.write_bytes(orig)
                os.replace(rtmp, pkg)
                restored = pkg.read_bytes() == orig
            except OSError:
                restored = False
            finally:
                rtmp.unlink(missing_ok=True)
        if restored:
            return False, "committed content verification failed; original restored", None
        keep_bak = have_bak
        return (
            False,
            "committed content verification failed and restore failed",
            str(bak) if have_bak else None,
        )
    finally:
        tmp.unlink(missing_ok=True)
        if not keep_bak:
            bak.unlink(missing_ok=True)


def _register_manifest():
    """Sync contributes.snippets with the snippet files (dotfiles#360
    re-audit) under the shared manifest lock and verified write. Every
    file keeps at least its stem-language entry, existing entries
    (including aliases sharing one file) are preserved while their file
    exists, and entries whose file is gone are dropped. Returns
    (changed, message); raises _ManifestError when the manifest cannot
    be read or safely updated — callers must treat that as failure, not
    success."""
    pkg = SOURCE_DIR.parent / "package.json"
    with _manifest_lock(pkg):
        try:
            raw = pkg.read_bytes()
        except OSError as exc:
            raise _ManifestError(f"cannot read snippet manifest {pkg}: {exc}")
        try:
            data = json.loads(raw)
        except ValueError as exc:
            raise _ManifestError(f"cannot parse snippet manifest {pkg}: {exc}")
        entries = (
            data.get("contributes", {}).get("snippets")
            if isinstance(data, dict)
            else None
        )
        if not isinstance(entries, list):
            raise _ManifestError(f"contributes.snippets is not a list in {pkg}")
        files = {p.stem: p.name for p in SOURCE_DIR.glob("*.json")}
        kept = []
        covered = set()
        for entry in entries:
            try:
                name = Path(entry["path"]).name
            except (KeyError, TypeError, AttributeError):
                continue
            if name in files.values():
                kept.append(entry)
                covered.add(Path(name).stem)
        added = []
        for stem in sorted(files):
            if stem not in covered:
                added.append({"language": stem, "path": f"./vscode/{files[stem]}"})
        if not added:
            # Nothing to add, but stale entries pointing at deleted files
            # must still be pruned for the manifest to match the file set.
            stale = len(entries) - len(kept)
            if stale == 0:
                return False, "manifest already matches snippet files"
        new_entries = kept + added
        if new_entries == entries:
            return False, "manifest already matches snippet files"
        data["contributes"]["snippets"] = new_entries
        content = (json.dumps(data, indent=2) + "\n").encode("utf-8")
        ok, message, preserved = _write_manifest_verified(pkg, content, raw)
        if not ok:
            detail = f"cannot write snippet manifest {pkg}: {message}"
            if preserved:
                detail += f" (original preserved at {preserved})"
            raise _ManifestError(detail)
    parts = []
    if added:
        parts.append(f"registered {', '.join(e['language'] for e in added)}")
    removed = len(entries) - len(kept)
    if removed:
        parts.append(f"pruned {removed} stale entr{'y' if removed == 1 else 'ies'}")
    return True, "; ".join(parts)


_SNIPPET_LANG = re.compile(r"^[A-Za-z0-9_+\-]+$")


def _read_manifest_locked(pkg):
    """Read + validate the manifest. Caller must hold _manifest_lock."""
    try:
        raw = pkg.read_bytes()
    except OSError as exc:
        raise _ManifestError(f"cannot read snippet manifest {pkg}: {exc}")
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise _ManifestError(f"cannot parse snippet manifest {pkg}: {exc}")
    entries = (
        data.get("contributes", {}).get("snippets")
        if isinstance(data, dict)
        else None
    )
    if not isinstance(entries, list):
        raise _ManifestError(f"contributes.snippets is not a list in {pkg}")
    return raw, data, entries


def _manifest_with_entry(data, entries, lang):
    """Return (new_data, added) with ./vscode/<lang>.json registered."""
    want = f"./vscode/{lang}.json"
    for entry in entries:
        try:
            if entry.get("path") == want:
                return data, False
        except AttributeError:
            continue
    new_entries = list(entries) + [{"language": lang, "path": want}]
    data["contributes"]["snippets"] = new_entries
    return data, True


def _snippet_edit(lang):
    """The single :SnippetEdit transaction (ADR-0033): under the manifest
    lock, register <lang> in contributes.snippets AND create
    vscode/<lang>.json — never overwriting an existing file (a foreign
    file that appears mid-transaction wins; we open it instead).
    Returns the snippet file path. Raises _ManifestError on any failure;
    the pre-edit manifest bytes and any pre-existing file are preserved."""
    if not _SNIPPET_LANG.match(lang):
        raise _ManifestError(f"invalid language '{lang}'")
    pkg = SOURCE_DIR.parent / "package.json"
    snippet = SOURCE_DIR / f"{lang}.json"
    with _manifest_lock(pkg):
        hold = os.environ.get("SNIPPET_SYNC_TEST_LOCK_HOLD")
        if hold:
            time.sleep(float(hold))
        raw, data, entries = _read_manifest_locked(pkg)
        data, added = _manifest_with_entry(data, entries, lang)
        bak = None
        if added:
            content = (json.dumps(data, indent=2) + "\n").encode("utf-8")
            # keep_backup: the original bytes stay preserved until the
            # WHOLE edit transaction (registration + file creation)
            # commits, not just the manifest write.
            ok, message, artifact = _write_manifest_verified(
                pkg, content, raw, keep_backup=True
            )
            if not ok:
                raise _ManifestError(
                    f"cannot write snippet manifest {pkg}: {message}"
                    + (f" (original preserved at {artifact})" if artifact else "")
                )
            bak = artifact
        # Create the snippet file without ever overwriting: O_EXCL makes
        # a racing foreign file win the path instead of being clobbered.
        try:
            # O_BINARY: on Windows os.open defaults to text mode and would
            # translate the payload's \n into \r\n, failing verification.
            fd = os.open(
                snippet,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0),
                0o644,
            )
        except FileExistsError:
            pass  # already exists — ours or foreign; never touch it
        except OSError as exc:
            raise _ManifestError(_edit_failure(snippet, exc, added, pkg, raw, bak))
        else:
            try:
                if os.environ.get("SNIPPET_SYNC_TEST_SNIPPET_PARTIAL"):
                    os.write(fd, b'{"partial"')
                    raise OSError("injected partial write")
                if os.environ.get("SNIPPET_SYNC_TEST_SNIPPET_WRITE_FAIL"):
                    raise OSError("injected snippet write failure")
                if os.write(fd, b"{}\n") != 3:
                    raise OSError("short write")
            except OSError as exc:
                os.close(fd)
                _remove_own_snippet_artifact(snippet)
                raise _ManifestError(_edit_failure(snippet, exc, added, pkg, raw, bak))
            try:
                os.close(fd)
            except OSError as exc:
                _remove_own_snippet_artifact(snippet)
                raise _ManifestError(_edit_failure(snippet, exc, added, pkg, raw, bak))
            try:
                committed = snippet.read_bytes()
            except OSError:
                committed = None
            if committed != b"{}\n":
                _remove_own_snippet_artifact(snippet)
                raise _ManifestError(
                    _edit_failure(snippet, OSError("verification failed"), added, pkg, raw, bak)
                )
        # Transaction committed: registration + file are consistent.
        if bak:
            try:
                Path(bak).unlink()
            except OSError:
                pass
    return snippet


def _remove_own_snippet_artifact(snippet):
    """Delete the snippet file only when it still holds bytes this
    transaction could have written (empty or the injected partial
    marker). Anything else may be a foreign writer's data — leave it."""
    try:
        data = snippet.read_bytes()
    except OSError:
        return
    if data in (b"", b'{"partial"', b"{}\n"):
        try:
            snippet.unlink()
        except OSError:
            pass


def _edit_failure(snippet, exc, added, pkg, raw, bak):
    """Compose the edit failure message, rolling the registration back
    first when this transaction added it. A rollback failure is appended
    to — never substituted for — the original reason, and the preserved
    .bak path is always named."""
    msg = f"cannot complete edit of {snippet}: {exc}"
    if added:
        rb = _rollback_manifest(pkg, raw, bak)
        if rb:
            msg += f"; manifest rollback failed: {rb}"
    return msg


def _rollback_manifest(pkg, raw, bak):
    """Restore the pre-edit manifest bytes after a failed edit
    transaction. Returns None on verified success (the .bak preservation
    copy is then removed); on failure returns a reason string and `bak`
    is left in place so the original bytes stay recoverable at a path
    the caller reports."""
    try:
        current = pkg.read_bytes()
    except OSError:
        current = None
    ok, message, artifact = _write_manifest_verified(pkg, raw, current)
    if not ok:
        return f"{message}; original preserved at {bak or artifact or pkg}"
    if bak:
        try:
            Path(bak).unlink()
        except OSError:
            pass
    return None


def main():
    if len(sys.argv) < 2 or sys.argv[1] not in ("link", "verify", "register", "edit"):
        print("Usage: snippet-sync.py {link|verify|register|edit <lang>}", file=sys.stderr)
        sys.exit(2)
    cmd = sys.argv[1]

    if cmd == "register":
        # Repo-local operation: it rewrites home/snippets/package.json in
        # this checkout, so it is meaningful from any checkout including a
        # linked worktree — no deployment guard needed.
        if not SOURCE_DIR.is_dir():
            print("snippet payload absent; nothing to do")
            return 0
        try:
            changed, message = _register_manifest()
        except _ManifestError as exc:
            print(f"error     manifest  {exc}", file=sys.stderr)
            return 1
        print(f"{'updated' if changed else 'ok      '} manifest  {message}")
        return 0

    if cmd == "edit":
        # Repo-local like register: it rewrites this checkout's
        # home/snippets manifest and creates the snippet file here —
        # the deployed checkout is where :SnippetEdit runs it.
        if len(sys.argv) < 3:
            print("Usage: snippet-sync.py edit <language>", file=sys.stderr)
            return 2
        if not SOURCE_DIR.is_dir():
            print(f"snippet payload absent: {SOURCE_DIR}", file=sys.stderr)
            return 1
        try:
            path = _snippet_edit(sys.argv[2])
        except _ManifestError as exc:
            print(f"error     snippet   {exc}", file=sys.stderr)
            return 1
        print(f"edited    {path}")
        return 0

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
    if cmd == "link" and manifest_problems:
        # :SnippetEdit (and any other editor-side addition) creates files
        # the manifest does not know about; link completes the registration
        # itself so an edited snippet is never left silently unloaded
        # (dotfiles#360 re-audit).
        try:
            changed, message = _register_manifest()
        except _ManifestError as exc:
            print(f"manifest  {'':15}  {exc}", file=sys.stderr)
        else:
            if changed:
                print(f"manifest  updated       {message}")
        manifest_problems = _manifest_problems()
    for problem in manifest_problems:
        print(f"manifest  {'':15}  {problem}", file=sys.stderr)
    if manifest_problems:
        print("manifest  {'':15}  Neovim will not load unregistered snippets; "
              "run script/snippet-sync.py register to fix", file=sys.stderr)
    if cmd == "link" and manifest_problems:
        # Fail before any target is touched: an unfixable manifest drift
        # must not be papered over by a partially applied link.
        print("manifest drift could not be resolved; nothing was changed",
              file=sys.stderr)
        return 1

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
