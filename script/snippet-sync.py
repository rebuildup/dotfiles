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
    SNIPPET_SYNC_TEST_SHORT_WRITE         force 1-byte staging writes
    SNIPPET_SYNC_TEST_PUBLISH_HOOK  python code evaluated after the
                                  staging file verifies, before os.link
                                  (canonical = `canonical`)
    SNIPPET_SYNC_TEST_KILL_AT       journal|manifest|staging|publish|
                                  retire — hard-exit at that persistence
                                  boundary (crash-recovery tests)
    SNIPPET_SYNC_TEST_LOCK_HOLD   seconds to sleep inside the manifest
                                  lock during `edit` (concurrency tests)
    SNIPPET_SYNC_TEST_JOURNAL_HOOK  python code evaluated right after the
                                  edit journal is persisted (journal,
                                  stamp, pkg, snippet in scope)
    SNIPPET_SYNC_TEST_PRE_COMMIT_HOOK  python code evaluated after the
                                  manifest artifacts are acquired and
                                  before the pre-commit consistency check
                                  (pkg in scope)
"""

import contextlib
import hashlib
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


def _inode_of(path):
    try:
        st = os.stat(path)
        return (st.st_dev, st.st_ino)
    except OSError:
        return None


def _unlink_if_inode(path, ident):
    """Delete `path` only while it is still the SAME file object we
    created (device+inode identity). A foreign atomic replace produces a
    new inode and is preserved; an in-place foreign write is the same
    residual race every filesystem has and is out of scope."""
    if ident is None or _inode_of(path) != ident:
        return False
    try:
        Path(path).unlink()
        return True
    except OSError:
        return False


def _unlink_if_bytes(path, expected):
    """Delete `path` only while it still holds exactly `expected` bytes —
    the single retirement contract for complete transaction artifacts
    (journal, .bak, manifest temp). A file whose bytes cannot be proven
    ours is preserved."""
    try:
        if Path(path).read_bytes() != expected:
            return False
    except OSError:
        return False
    try:
        Path(path).unlink()
        return True
    except OSError:
        return False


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
    files = set()
    for p in SOURCE_DIR.glob("*.json"):
        if p.is_file():
            files.add(p.name)
        else:
            problems.append(f"{p.name} is not a regular file in {SOURCE_DIR}")
    for name in sorted(files - registered):
        problems.append(f"{name} is not registered in package.json contributes.snippets")
    for name in sorted(registered - files):
        problems.append(f"contributes.snippets entry {name} has no file in {SOURCE_DIR}")
    jpath = pkg.with_name(pkg.name + ".txn")
    if os.path.lexists(jpath):
        problems.append(
            f"interrupted edit transaction recorded at {jpath}; "
            "run snippet-sync.py edit/register to recover"
        )
    return problems


class _ManifestError(Exception):
    """The LuaSnip manifest could not be read or updated safely."""


_MANIFEST_LOCK_WAIT_S = 3
_CHECKOUT_LOCK_WAIT_S = 15
_CHECKOUT_LOCK_DIRNAME = "dotfiles-update.lock"


def _checkout_gitdir(pkg):
    """Absolute git dir of the checkout containing `pkg`, or None when the
    manifest is not inside a git worktree — a non-git manifest has no
    cooperative git writer that could rewrite it, so no checkout lock is
    needed (the manifest lock and the pre-commit check still apply)."""
    try:
        proc = subprocess.run(
            ["git", "-C", str(pkg.parent), "rev-parse", "--absolute-git-dir"],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    gitdir = proc.stdout.strip()
    return gitdir or None


def _pid_alive(pid):
    """Best-effort same-host process liveness for the checkout lock owner.
    Pid reuse is an accepted limitation — the same contract pc-setup's
    converge lock already uses."""
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
        if handle:
            kernel32.CloseHandle(handle)
            return True
        # ERROR_ACCESS_DENIED means the process exists but is not
        # queryable — still alive for lock purposes.
        return ctypes.get_last_error() == 5
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _checkout_lock_owner(lockdir):
    try:
        raw = (lockdir / "pid").read_text(encoding="ascii").strip()
        return int(raw)
    except (OSError, ValueError):
        return None


def _checkout_lock_remove(lockdir):
    """Remove `lockdir` via move-aside so a concurrently re-acquired lock
    is never deleted. Only a directory holding nothing but `pid` (or
    nothing) is deleted — foreign content is preserved in place."""
    aside = lockdir.with_name(
        f"{lockdir.name}.stale-{os.getpid()}-{time.time_ns()}"
    )
    try:
        os.rename(lockdir, aside)
    except OSError:
        return
    try:
        if aside.is_dir() and not aside.is_symlink():
            names = {p.name for p in aside.iterdir()}
            if names <= {"pid"}:
                shutil.rmtree(aside)
        else:
            aside.unlink(missing_ok=True)
    except OSError:
        pass


@contextlib.contextmanager
def _checkout_update_lock(pkg):
    """The checkout-scoped update lock shared with pc-setup's canonical
    git sync (syncDotfiles.sh/.ps1, ADR-0033): <gitdir>/
    dotfiles-update.lock held for the WHOLE manifest transaction so the
    manifest read->commit section can never interleave with a
    checkout-mutating git switch/merge --ff-only. This is a cooperative
    contract between the two regular writers — it does not and cannot
    block arbitrary non-cooperative writers; those are caught by the
    pre-commit consistency check in _write_manifest_verified instead.

    mkdir is the atomic primitive (same convention as pc-setup's
    converge lock — macOS has no flock); the owner pid gives kernel-free
    liveness, a dead owner's lock is reclaimed move-aside, and a live
    owner's lock is waited on for _CHECKOUT_LOCK_WAIT_S then refused."""
    gitdir = _checkout_gitdir(pkg)
    if not gitdir:
        yield
        return
    lockdir = Path(gitdir) / _CHECKOUT_LOCK_DIRNAME
    deadline = time.monotonic() + _CHECKOUT_LOCK_WAIT_S
    while True:
        try:
            os.mkdir(lockdir)
            break
        except FileExistsError:
            pass
        except OSError as exc:
            raise _ManifestError(
                f"cannot create checkout update lock {lockdir}: {exc}"
            )
        owner = _checkout_lock_owner(lockdir)
        if owner is None:
            # The holder may have created the directory and not yet
            # written its pid — give it a moment before calling it stale.
            time.sleep(0.2)
            owner = _checkout_lock_owner(lockdir)
        if owner == os.getpid():
            break
        if owner is not None and _pid_alive(owner):
            if time.monotonic() >= deadline:
                raise _ManifestError(
                    f"checkout update in progress; lock held by pid {owner} "
                    f"({lockdir})"
                )
            time.sleep(0.1)
            continue
        _checkout_lock_remove(lockdir)
    try:
        (lockdir / "pid").write_text(f"{os.getpid()}\n", encoding="ascii")
    except OSError as exc:
        _checkout_lock_remove(lockdir)
        raise _ManifestError(f"cannot mark checkout update lock {lockdir}: {exc}")
    try:
        yield
    finally:
        owner = _checkout_lock_owner(lockdir)
        if owner == os.getpid():
            _checkout_lock_remove(lockdir)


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
    """The update-transaction lock for `pkg`: first the checkout-scoped
    dotfiles-update.lock shared with pc-setup's git sync (so the manifest
    read->commit section can never interleave with a checkout-mutating
    git switch/merge --ff-only), then the OS-level exclusive lock on
    <pkg>.lock that serializes every manifest writer (this script is the
    only updater; Neovim reaches it through `snippet-sync.py edit`).
    Manifest-lock ownership is kernel-enforced: a crashed writer's lock
    is released by the OS, a live writer's lock is never broken
    regardless of how long it runs, and the lock file itself is never
    deleted. Lock order is always checkout -> manifest; pc-setup only
    ever takes the checkout lock, so no cycle exists."""
    with _checkout_update_lock(pkg):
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


def _write_exclusive(path, content):
    """Create `path` NEW with O_EXCL and write `content` completely,
    fsynced, then read back and verified. An existing path is NEVER
    truncated — FileExistsError propagates so the caller can preserve
    the occupying file and refuse."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    fd = os.open(path, flags, 0o644)
    try:
        view = memoryview(content)
        while view:
            n = os.write(fd, view)
            if n <= 0:
                raise OSError("write made no progress")
            view = view[n:]
        os.fsync(fd)
    except OSError:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
    try:
        os.close(fd)
    except OSError as exc:
        raise OSError(f"cannot finalize {path}: {exc}")
    if path.read_bytes() != content:
        raise OSError(f"write verification failed: {path}")


def _write_manifest_verified(pkg, content, orig, keep_backup=False, stamp=None):
    """Replace pkg's bytes with `content` atomically (the single manifest
    write contract shared by register/link/edit/recovery): sibling temp
    write + byte verify, preservation copy of the current bytes at .bak,
    a pre-commit consistency check, os.replace commit, committed-byte
    re-read, then proof-gated artifact retirement — unless keep_backup
    is set, in which case the .bak path is returned on success so the
    caller can keep the original preserved until its whole transaction
    commits. tmp/bak are created O_EXCL: a path already occupied by a
    file this transaction did not create is preserved and reported,
    never truncated. Any pre-commit failure leaves pkg untouched; a
    post-commit verification failure means the canonical path holds
    bytes this transaction cannot prove, so they are NEVER overwritten —
    the original stays at .bak and is reported. `stamp` lets a caller
    predict the artifact names (the edit journal records them before
    the write begins). Returns (ok, message, artifact) where artifact
    is the .bak path when it must be kept or reported."""
    stamp = stamp or f"{os.getpid()}-{time.time_ns()}-{random.randint(0, 10**8)}"
    tmp = pkg.with_name(f"{pkg.name}.tmp-{stamp}")
    bak = pkg.with_name(f"{pkg.name}.bak-{stamp}")
    # The .bak copy is deleted on every path except the one that reports
    # or keeps it.
    keep_bak = False
    try:
        try:
            _write_exclusive(tmp, content)
        except FileExistsError:
            return (
                False,
                f"temp path occupied by a file this transaction did not "
                f"create (preserved): {tmp}",
                None,
            )
        except OSError as exc:
            return False, f"temp write failed: {exc}", None

        have_bak = False
        if orig is not None:
            try:
                _write_exclusive(bak, orig)
            except FileExistsError:
                _unlink_if_bytes(tmp, content)
                return (
                    False,
                    f"backup path occupied by a file this transaction did "
                    f"not create (preserved): {bak}",
                    None,
                )
            except OSError as exc:
                _unlink_if_bytes(tmp, content)
                return False, f"backup write failed: {exc}", None
            have_bak = True

        # Test hook: a non-cooperative writer lands its change AFTER the
        # artifacts exist but BEFORE the consistency check — the check
        # must catch it and refuse rather than overwrite the new bytes.
        hook = os.environ.get("SNIPPET_SYNC_TEST_PRE_COMMIT_HOOK")
        if hook:
            try:
                exec(hook, {"os": os, "Path": Path, "pkg": pkg})
            except Exception:
                pass

        # Pre-commit consistency: the manifest must still hold exactly
        # the bytes this update was computed from. Cooperative writers
        # cannot interleave (the checkout lock is held); a detected
        # non-cooperative change is preserved — never overwritten.
        if orig is not None:
            try:
                current = pkg.read_bytes()
            except OSError:
                current = None
            if current != orig:
                # A non-cooperative writer changed the manifest after
                # this update was computed. Preserve BOTH sides: the new
                # bytes stay at pkg, the known original stays at .bak,
                # and the transaction refuses rather than overwriting.
                _unlink_if_bytes(tmp, content)
                keep_bak = have_bak
                return (
                    False,
                    "manifest changed during update; current bytes left "
                    "untouched and the pre-update bytes preserved",
                    str(bak) if have_bak else None,
                )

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

        # The canonical path now holds bytes this transaction cannot
        # prove — either a foreign writer won the path or the write is
        # corrupt. NEVER overwrite them with the old bytes: the original
        # stays preserved at .bak and both locations are reported.
        keep_bak = have_bak
        return (
            False,
            "committed content verification failed; current bytes left "
            "untouched",
            str(bak) if have_bak else None,
        )
    finally:
        # Artifact retirement follows the same contract as every other
        # transaction artifact: delete only while the bytes are provably
        # the ones this call wrote.
        _unlink_if_bytes(tmp, content)
        if not keep_bak and orig is not None:
            _unlink_if_bytes(bak, orig)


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
        _recover_transactions(pkg)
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
        # Only regular files count as snippet payloads — a directory or
        # dangling symlink named *.json is drift, not a snippet.
        files = {p.stem: p.name for p in SOURCE_DIR.glob("*.json") if p.is_file()}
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


_SNIPPET_BODY = b"{}\n"


def _uniq_stamp():
    return f"{os.getpid()}-{time.time_ns()}-{random.randint(0, 10**8)}"


def _txn_journal(pkg):
    return pkg.with_name(pkg.name + ".txn")


def _write_bytes_atomic(path, content):
    """Publish `content` at `path` without ever overwriting: a sibling
    temp is created O_EXCL, then exposed by os.link which fails EEXIST
    instead of clobbering — used for the small transaction journal only,
    where an occupying file this transaction did not create must be
    preserved."""
    tmp = path.with_name(f"{path.name}.tmp-{_uniq_stamp()}")
    try:
        _write_exclusive(tmp, content)
        try:
            os.link(tmp, path)
        except FileExistsError:
            raise _ManifestError(
                f"journal path occupied by a file this transaction did not "
                f"create (preserved): {path}"
            )
        except OSError as exc:
            raise OSError(f"cannot publish journal {path}: {exc}")
    finally:
        _unlink_if_bytes(tmp, content)


def _kill_point(name):
    """Test hook: SNIPPET_SYNC_TEST_KILL_AT=<name> hard-exits the process
    at a named persistence boundary — no cleanup runs and the OS releases
    the manifest lock, exactly like SIGKILL."""
    if os.environ.get("SNIPPET_SYNC_TEST_KILL_AT") == name:
        os._exit(97)


def _snippet_target_state(path):
    """'absent' | 'file' | 'invalid'. lexists keeps a dangling symlink or
    directory distinct from a real file — only a regular file is a valid
    snippet target."""
    if not os.path.lexists(path):
        return "absent"
    if os.path.isfile(path):
        return "file"
    return "invalid"


def _entries_have_path(entries, lang):
    want = f"./vscode/{lang}.json"
    for entry in entries:
        try:
            if entry.get("path") == want:
                return True
        except AttributeError:
            continue
    return False


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _write_journal(jpath, rec):
    """Persist the transaction journal atomically; returns the exact
    bytes written so a later verified removal can prove the file was
    not swapped by a foreign writer."""
    raw = (json.dumps(rec, indent=2) + "\n").encode("utf-8")
    _write_bytes_atomic(jpath, raw)
    return raw


_STAMP_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")


def _read_journal(jpath):
    """Read and validate the edit journal. The journal is INTENT, not
    ownership: it carries only a transaction id (lang + stamp) and
    content hashes — every artifact path is re-derived from the CURRENT
    checkout by the caller, so a journal copied to another checkout can
    never direct updates outside it. Returns (rec, raw_bytes)."""
    try:
        raw = jpath.read_bytes()
        rec = json.loads(raw)
    except (OSError, ValueError) as exc:
        raise _ManifestError(f"cannot read edit journal {jpath}: {exc} (preserved)")
    if not isinstance(rec, dict):
        raise _ManifestError(f"edit journal {jpath} is malformed (preserved)")
    lang = rec.get("lang")
    if not isinstance(lang, str) or not _SNIPPET_LANG.match(lang):
        raise _ManifestError(f"edit journal {jpath} is malformed (preserved)")
    stamp = rec.get("stamp")
    if stamp is None and isinstance(rec.get("staging"), str):
        # v1 journals recorded absolute artifact paths; recover only the
        # stamp suffix — paths themselves are never trusted.
        m = re.search(r"\.new-([A-Za-z0-9_.\-]+)\s*$", rec["staging"])
        stamp = m.group(1) if m else None
    if stamp is not None and not _STAMP_RE.match(stamp):
        stamp = None
    for key in ("orig_sha256", "committed_sha256"):
        v = rec.get(key)
        if v is not None and not (isinstance(v, str) and re.fullmatch(r"[0-9a-f]{64}", v)):
            rec[key] = None
    return rec, raw



def _publish_snippet(staging, canonical, content):
    """Publish `content` at `canonical` atomically and without
    overwriting: the bytes are written COMPLETELY to a unique staging
    sibling (short writes looped, fsynced, read back and verified), then
    exposed via os.link — which fails EEXIST instead of clobbering. The
    canonical path therefore only ever contains complete verified
    content; a crash can leave an inert uniquely-named staging file but
    never a partial snippet, and cleanup never has to guess at bytes.
    Returns 'published' or 'exists' (a foreign file won the path).
    Raises _ManifestError on I/O failure."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(staging, flags, 0o644)
    except OSError as exc:
        raise _ManifestError(f"cannot create staging file {staging}: {exc}")
    # Ownership is the file object itself: a foreign atomic replace lands
    # a new inode and is preserved by _unlink_if_inode even when its
    # bytes happen to match.
    try:
        st = os.fstat(fd)
        ident = (st.st_dev, st.st_ino)
    except OSError:
        ident = None
    try:
        view = memoryview(content)
        while view:
            if os.environ.get("SNIPPET_SYNC_TEST_SNIPPET_PARTIAL"):
                os.write(fd, b'{"partial"')
                raise OSError("injected partial write")
            if os.environ.get("SNIPPET_SYNC_TEST_SNIPPET_WRITE_FAIL"):
                raise OSError("injected snippet write failure")
            chunk = view[:1] if os.environ.get("SNIPPET_SYNC_TEST_SHORT_WRITE") else view
            n = os.write(fd, chunk)
            if n <= 0:
                raise OSError("write made no progress")
            view = view[n:]
        os.fsync(fd)
    except OSError as exc:
        try:
            os.close(fd)
        except OSError:
            pass
        _unlink_if_inode(staging, ident)
        raise _ManifestError(f"cannot write staging file {staging}: {exc}")
    try:
        os.close(fd)
    except OSError as exc:
        _unlink_if_inode(staging, ident)
        raise _ManifestError(f"cannot finalize staging file {staging}: {exc}")
    try:
        committed = staging.read_bytes()
    except OSError as exc:
        _unlink_if_inode(staging, ident)
        raise _ManifestError(f"cannot verify staging file {staging}: {exc}")
    if committed != content:
        _unlink_if_inode(staging, ident)
        raise _ManifestError(f"staging verification failed: {staging}")
    _kill_point("staging")
    # Test hook: runs after the staging file is verified, before publish.
    hook = os.environ.get("SNIPPET_SYNC_TEST_PUBLISH_HOOK")
    if hook:
        try:
            exec(hook, {"os": os, "Path": Path, "canonical": canonical})
        except Exception:
            pass
    try:
        os.link(staging, canonical)
    except FileExistsError:
        _unlink_if_inode(staging, ident)
        return "exists"
    except OSError as exc:
        _unlink_if_inode(staging, ident)
        raise _ManifestError(f"cannot publish {canonical}: {exc}")
    _unlink_if_inode(staging, ident)
    return "published"


def _recover_transactions(pkg):
    """Converge or refuse any interrupted edit transaction recorded in
    <pkg>.txn. Runs inside _manifest_lock before normal work. The journal
    is INTENT, not ownership: it carries only a transaction id (lang +
    stamp) and content hashes, and every artifact path is re-derived from
    the CURRENT checkout — a journal copied to another checkout can never
    direct updates outside it, and a path merely named in the record is
    never deleted. Recovery forward-completes when safe; it rolls the
    registration back ONLY when the manifest still holds exactly the
    bytes this transaction committed AND the preserved backup still
    holds exactly the original bytes (later writers are never clobbered
    by a stale backup); otherwise it abandons the journal while
    preserving every byte of existing and foreign data. Pre-existing
    staging/backup files are left in place — their ownership cannot be
    proven. The journal itself is removed last, only when its bytes are
    unchanged, so a recovery interrupted midway simply re-runs.
    Raises _ManifestError on refusal."""
    jpath = _txn_journal(pkg)
    if not os.path.lexists(jpath):
        return
    rec, journal_raw = _read_journal(jpath)
    lang = rec["lang"]
    stamp = rec.get("stamp")
    snippet = SOURCE_DIR / f"{lang}.json"
    bak = pkg.with_name(f"{pkg.name}.bak-{stamp}") if stamp else None
    try:
        raw, data, entries = _read_manifest_locked(pkg)
    except _ManifestError as exc:
        raise _ManifestError(
            f"cannot recover interrupted edit for '{lang}': {exc}; "
            f"preserved at {jpath}"
        )
    registered = _entries_have_path(entries, lang)
    target = _snippet_target_state(snippet)
    committed_sha = rec.get("committed_sha256")
    if target == "invalid":
        # Forward completion is impossible. Roll back through the SAME
        # proof-gated contract the normal path uses: _rollback_manifest
        # proceeds only when the manifest still equals the committed
        # bytes AND the backup still equals the original. 'unproven'
        # abandons the transaction (its entry remains ordinary drift),
        # 'failed' keeps the journal for a safe retry — every byte of
        # existing and foreign data is preserved either way.
        status = detail = None
        orig_sha = rec.get("orig_sha256")
        if registered and bak is not None and isinstance(orig_sha, str) and bak.is_file():
            try:
                orig_bytes = bak.read_bytes()
            except OSError:
                orig_bytes = None
            if orig_bytes is not None and _sha256(orig_bytes) == orig_sha:
                status, detail = _rollback_manifest(
                    pkg, orig_bytes, str(bak), committed_sha
                )
        if status == "failed":
            raise _ManifestError(
                f"cannot recover interrupted edit for '{lang}': "
                f"{snippet} is not a regular file and manifest rollback "
                f"failed: {detail}; preserved at {jpath} and {bak}"
            )
        rolled = status == "rolled"
        _unlink_if_bytes(jpath, journal_raw)
        if rolled:
            raise _ManifestError(
                f"recovered interrupted edit for '{lang}': {snippet} is not a "
                "regular file and was left untouched; registration rolled "
                "back to the preserved original"
            )
        raise _ManifestError(
            f"cannot recover interrupted edit for '{lang}': {snippet} is not a "
            "regular file; transaction journal cleared — manifest, backup "
            "and foreign data all preserved"
        )
    # Forward converge: ensure the registration, then ensure the file.
    if not registered:
        data, _ = _manifest_with_entry(data, entries, lang)
        content = (json.dumps(data, indent=2) + "\n").encode("utf-8")
        ok, message, artifact = _write_manifest_verified(pkg, content, raw)
        if not ok:
            raise _ManifestError(
                f"cannot recover interrupted edit for '{lang}': {message}; "
                f"preserved at {jpath}" + (f" and {artifact}" if artifact else "")
            )
    if target == "absent":
        # Always publish through a fresh staging name: a file already
        # sitting at a journal-era staging path is not provably ours and
        # is left untouched.
        staging = SOURCE_DIR / f"{lang}.json.new-{_uniq_stamp()}"
        try:
            _publish_snippet(staging, snippet, _SNIPPET_BODY)
        except _ManifestError as exc:
            raise _ManifestError(
                f"cannot recover interrupted edit for '{lang}': {exc}; "
                f"preserved at {jpath}"
            )
        # 'exists' means a foreign file won the path: it is a regular
        # file, so registered + present is the consistent end state.
    _unlink_if_bytes(jpath, journal_raw)


def _snippet_edit(lang):
    """The single :SnippetEdit transaction (ADR-0033): under the manifest
    lock, recover any interrupted transaction, then register <lang> in
    contributes.snippets AND publish vscode/<lang>.json — a staging file
    is written completely, verified, and exposed by hardlink so the
    canonical path only ever holds finished bytes and foreign files are
    never overwritten. A two-boundary change (register + create) first
    records a journal so any interruption converges or refuses safely on
    the next entry. Returns the snippet file path. Raises _ManifestError
    on any failure; pre-existing files and foreign data are preserved."""
    if not _SNIPPET_LANG.match(lang):
        raise _ManifestError(f"invalid language '{lang}'")
    pkg = SOURCE_DIR.parent / "package.json"
    snippet = SOURCE_DIR / f"{lang}.json"
    with _manifest_lock(pkg):
        hold = os.environ.get("SNIPPET_SYNC_TEST_LOCK_HOLD")
        if hold:
            time.sleep(float(hold))
        _recover_transactions(pkg)
        target = _snippet_target_state(snippet)
        if target == "invalid":
            raise _ManifestError(
                f"cannot edit {snippet}: path exists but is not a regular file"
            )
        raw, data, entries = _read_manifest_locked(pkg)
        data, added = _manifest_with_entry(data, entries, lang)
        need_create = target == "absent"
        if not added and not need_create:
            return snippet  # registered and present — nothing to do
        journal = None
        journal_raw = None
        bak = None
        staging = None
        stamp = None
        if need_create:
            stamp = _uniq_stamp()
            staging = snippet.with_name(f"{snippet.name}.new-{stamp}")
        content = None
        if added:
            content = (json.dumps(data, indent=2) + "\n").encode("utf-8")
        if added and need_create:
            # Two persistence boundaries (manifest commit, then file
            # publish): record the transaction id and the content hashes
            # of both sides up front. The journal stores NO paths —
            # recovery re-derives every artifact location from the
            # current checkout and proves ownership by content hash, so
            # an interrupted transaction can neither escape the checkout
            # nor mistake a later file for its own.
            journal = _txn_journal(pkg)
            rec = {
                "v": 2,
                "lang": lang,
                "stamp": stamp,
                "orig_sha256": _sha256(raw),
                "committed_sha256": _sha256(content),
            }
            try:
                journal_raw = _write_journal(journal, rec)
            except OSError as exc:
                raise _ManifestError(f"cannot write edit journal {journal}: {exc}")
            hook = os.environ.get("SNIPPET_SYNC_TEST_JOURNAL_HOOK")
            if hook:
                try:
                    exec(
                        hook,
                        {
                            "os": os,
                            "Path": Path,
                            "journal": journal,
                            "stamp": stamp,
                            "pkg": pkg,
                            "snippet": snippet,
                            "lang": lang,
                        },
                    )
                except Exception:
                    pass
            _kill_point("journal")
        if added:
            # keep_backup: the original bytes stay preserved until the
            # WHOLE edit transaction commits. The .bak name derives from
            # the same stamp the journal recorded.
            ok, message, artifact = _write_manifest_verified(
                pkg, content, raw, keep_backup=need_create, stamp=stamp
            )
            if not ok:
                if journal:
                    _unlink_if_bytes(journal, journal_raw)
                raise _ManifestError(
                    f"cannot write snippet manifest {pkg}: {message}"
                    + (f" (original preserved at {artifact})" if artifact else "")
                )
            bak = artifact
            _kill_point("manifest")
        if need_create:
            try:
                result = _publish_snippet(staging, snippet, _SNIPPET_BODY)
            except _ManifestError as exc:
                rb_detail = ""
                if added:
                    status, detail = _rollback_manifest(
                        pkg, raw, bak, _sha256(content)
                    )
                    if status != "rolled":
                        rb_detail = f"; manifest not rolled back: {detail}"
                if journal:
                    _unlink_if_bytes(journal, journal_raw)
                msg = f"cannot complete edit of {snippet}: {exc}{rb_detail}"
                raise _ManifestError(msg)
            _kill_point("publish")
            if result == "exists" and _snippet_target_state(snippet) == "invalid":
                rb_detail = ""
                if added:
                    status, detail = _rollback_manifest(
                        pkg, raw, bak, _sha256(content)
                    )
                    if status != "rolled":
                        rb_detail = f"; manifest not rolled back: {detail}"
                if journal:
                    _unlink_if_bytes(journal, journal_raw)
                msg = f"cannot complete edit of {snippet}: path is not a regular file{rb_detail}"
                raise _ManifestError(msg)
        # Transaction committed: registration and file are consistent.
        _kill_point("retire")
        if bak:
            _unlink_if_bytes(bak, raw)
        if journal:
            _unlink_if_bytes(journal, journal_raw)
    return snippet


def _rollback_manifest(pkg, restore_bytes, bak, committed_sha):
    """Restore `restore_bytes` into the manifest — the SAME proof-gated
    contract recovery uses. Rollback proceeds ONLY when both halves are
    proven: the current manifest is byte-identical to what the
    transaction committed (committed_sha — no later writer touched it)
    and the preservation copy still holds exactly `restore_bytes`. When
    either cannot be proven the transaction is NOT rolled back: every
    byte of existing and preserved data is kept and 'unproven' is
    returned so the caller can converge through normal drift handling.
    Returns (status, detail): 'rolled', 'unproven', or 'failed' (the
    restore write itself failed; the preserved location is named)."""
    try:
        current = pkg.read_bytes()
    except OSError:
        current = None
    proven = (
        committed_sha is not None
        and current is not None
        and _sha256(current) == committed_sha
        and bak is not None
    )
    if proven:
        try:
            proven = _sha256(Path(bak).read_bytes()) == _sha256(restore_bytes)
        except OSError:
            proven = False
    if not proven:
        return (
            "unproven",
            "later manifest changes or unverified backup detected; "
            "nothing rolled back — existing and preserved data kept",
        )
    ok, message, artifact = _write_manifest_verified(pkg, restore_bytes, current)
    if not ok:
        return "failed", f"{message}; original preserved at {bak or artifact or pkg}"
    if bak:
        _unlink_if_bytes(bak, restore_bytes)
    return "rolled", ""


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
