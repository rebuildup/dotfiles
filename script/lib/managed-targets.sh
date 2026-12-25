# Shared definition of the managed target set for script/link and
# script/check. Sourced, never executed directly: both commands must agree
# on exactly which $HOME entries dotfiles manages, so the mapping lives in
# home/manifest — one `<destination under $HOME><TAB><source under home/>`
# pair per line. Source payloads are grouped by responsibility, not by
# destination path, so repo layout and install layout stay independent.

# Deployment-entry guard (dotfiles#375): the checkout at ~/.dotfiles is the
# production deployment that running apps, managed links, and guard rules
# read directly. Ticket development happens in linked git worktrees, and a
# worktree must never rewrite the real HOME deployment: git-dir and
# git-common-dir differ exactly when the checkout is a linked worktree.
# Primary clones anywhere (including a fresh clone at a nonstandard path)
# keep working; DOTFILES_DEPLOY_FROM_WORKTREE=1 is the explicit opt-in for
# the rare intentional case. $1 is the repository root to inspect — never
# the caller's cwd, which may be unrelated to the checkout being deployed.
# Returns 0 when $1 is a linked git worktree (and the opt-out is unset), 1
# otherwise — including when git is unavailable, matching the historical
# no-op behavior for non-git fixture trees.
managed_in_linked_worktree() {
  local repo_root="${1:-$PWD}"
  [[ "${DOTFILES_DEPLOY_FROM_WORKTREE:-0}" == "1" ]] && return 1
  local git_dir common_dir
  git_dir="$(git -C "$repo_root" rev-parse --path-format=absolute --git-dir 2>/dev/null)" || return 1
  common_dir="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  local norm_git norm_common
  norm_git="$(managed_physical_path "$git_dir")" || norm_git="$git_dir"
  norm_common="$(managed_physical_path "$common_dir")" || norm_common="$common_dir"
  [[ -n "$norm_git" && -n "$norm_common" && "$norm_git" != "$norm_common" ]]
}

managed_deployment_guard() {
  if managed_in_linked_worktree "$1"; then
    printf 'refusing to deploy from a linked git worktree (%s); check out the primary deployment clone or set DOTFILES_DEPLOY_FROM_WORKTREE=1\n' "$(managed_physical_path "$1" 2>/dev/null || printf '%s' "$1")" >&2
    return 1
  fi
  return 0
}

# home/AppData mirrors %LOCALAPPDATA% for Windows-native editors. POSIX link/check
# must never create ~/AppData; the Windows adapter (script/link.ps1) owns those
# entries. Skipped sources are never deleted, so an older POSIX link stays put.
managed_is_platform_owned() {
  case "$1" in
    AppData/*) return 0 ;;
  esac
  return 1
}

# A relative path is safe only when every component is an ordinary name:
# no absolute path, no `.`/`..`/empty components that could escape the root.
managed_is_safe_relative() {
  local path="$1" comp remaining
  [[ -n "$path" && "$path" != /* && "$path" != */ && "$path" != *$'\t'* && "$path" != *$'\n'* ]] || return 1
  remaining="$path"
  while [[ -n "$remaining" ]]; do
    comp="${remaining%%/*}"
    if [[ "$comp" == "$remaining" ]]; then
      remaining=''
    else
      remaining="${remaining#*/}"
    fi
    case "$comp" in
      ''|.|..) return 1 ;;
    esac
  done
  return 0
}

# Fail-closed manifest validation. Runs in the caller's shell (not a process
# substitution) so its exit status propagates: any malformed line, unsafe
# path, duplicate destination, or missing source aborts link/check instead
# of silently dropping a managed entry. The same source may serve several
# destinations (documented in the manifest header), so only destinations
# must be unique.
managed_validate() {
  local source_root="$1"
  local manifest="$source_root/manifest"
  local line_no=0 dest src source
  local seen_dests='' failed=0

  [[ -f "$manifest" ]] || { printf 'managed target manifest missing: %s\n' "$manifest" >&2; return 1; }

  while IFS= read -r line || [[ -n "$line" ]]; do
    line_no=$((line_no + 1))
    [[ -z "$line" || "$line" == \#* ]] && continue
    dest="${line%%$'\t'*}"
    src="${line#*$'\t'}"
    if [[ "$dest" == "$line" || "$src" == "$line" || -z "$dest" || -z "$src" || "$src" == *$'\t'* ]]; then
      printf 'manifest line %d: expected <destination><TAB><source>\n' "$line_no" >&2
      failed=1
      continue
    fi
    if ! managed_is_safe_relative "$dest"; then
      printf 'manifest line %d: unsafe destination %q\n' "$line_no" "$dest" >&2
      failed=1
      continue
    fi
    if ! managed_is_safe_relative "$src"; then
      printf 'manifest line %d: unsafe source %q\n' "$line_no" "$src" >&2
      failed=1
      continue
    fi
    if printf '%s\n' "$seen_dests" | grep -qxF -- "$dest"; then
      printf 'manifest line %d: duplicate destination %q\n' "$line_no" "$dest" >&2
      failed=1
      continue
    fi
    # A directory unit owns its whole destination subtree, so no other
    # managed destination may nest inside it (or contain it).
    local nested=0 seen_dest
    while IFS= read -r seen_dest; do
      [[ -z "$seen_dest" ]] && continue
      if [[ "$dest" == "$seen_dest/"* || "$seen_dest" == "$dest/"* ]]; then
        printf 'manifest line %d: destination %q nests with managed destination %q\n' "$line_no" "$dest" "$seen_dest" >&2
        nested=1
      fi
    done <<< "$seen_dests"
    if [[ "$nested" -ne 0 ]]; then
      failed=1
      continue
    fi
    seen_dests="${seen_dests}${dest}"$'\n'
    source="$source_root/$src"
    if [[ ! -e "$source" && ! -L "$source" ]]; then
      printf 'manifest line %d: source missing: %s\n' "$line_no" "$source" >&2
      failed=1
    fi
  done < "$manifest"

  return "$failed"
}

# Lexically normalize an absolute path: resolve `.` and `..` components
# without touching the filesystem, so a dangling link still compares
# correctly. `..` at the root clamps to the root.
managed_normalize_path() {
  local path="$1" comp remaining
  local IFS='/'
  local -a parts=()
  remaining="${path#/}"
  while [[ -n "$remaining" ]]; do
    comp="${remaining%%/*}"
    if [[ "$comp" == "$remaining" ]]; then
      remaining=''
    else
      remaining="${remaining#*/}"
    fi
    case "$comp" in
      ''|.) ;;
      ..)
        if ((${#parts[@]} > 0)); then unset 'parts[${#parts[@]}-1]'; fi
        ;;
      *) parts+=("$comp") ;;
    esac
  done
  if ((${#parts[@]} == 0)); then
    printf '/\n'
  else
    printf '/%s\n' "${parts[*]}"
  fi
}

# Resolve an absolute path to its physical location even when its tail does
# not exist: cd -P the deepest existing ancestor (which resolves every
# symlink on disk), then fold the remaining components lexically. `..` can
# only cancel components that cannot be live symlinks — anything still
# unresolved stays literal — so a `..` that follows a symlinked directory
# resolves to the real on-disk location instead of the string-level one.
managed_physical_path() {
  local path="$1" probe base rest
  probe="$path"
  while [[ "$probe" != "/" && ! -d "$probe" ]]; do
    probe="${probe%/*}"
    [[ -z "$probe" ]] && probe="/"
  done
  base="$(cd -P "$probe" 2>/dev/null && pwd)" || return 1
  rest="${path#"$probe"}"
  managed_normalize_path "$base$rest"
}

# Resolve a symlink's target to a canonical absolute path without requiring
# the target to exist: the pre-manifest sources were removed by the
# restructure, so old managed links are expected to dangle.
managed_link_target() {
  local link="$1" target dir
  target="$(readlink "$link")"
  if [[ "$target" != /* ]]; then
    dir="$(cd -P "$(dirname "$link")" 2>/dev/null && pwd)" || return 1
    target="$dir/$target"
  fi
  managed_physical_path "$target"
}

# True only when the link at $1 resolves to exactly the pre-manifest mirror
# source for destination $3 under $2 — i.e. home/<dest>, the path the old
# layout used for that same managed entry. The comparison is physical, not
# lexical: a `..` that crosses a symlinked directory resolves to a different
# file on disk and stays foreign. Anything else, including other payloads
# under home/ or paths that reach it through `..`, must keep conflicting.
managed_is_stale_source() {
  local link="$1" source_root="$2" relative="$3"
  local canonical expected root_phys legacy_root
  canonical="$(managed_link_target "$link")" || return 1
  expected="$(managed_physical_path "$source_root/$relative")" || return 1
  [[ "$canonical" == "$expected" ]] && return 0
  # The agents/ -> agent-config/ rename (dotfiles#361): a link created before
  # the rename resolves into <repo>/agents/<unit>; the same unit now lives at
  # <repo>/agent-config/<unit>. source_root is <repo>/home, so the renamed
  # roots sit one level up. Only a path that differs solely by that first
  # segment is provably ours — anything else stays foreign.
  root_phys="$(managed_physical_path "$source_root/..")" || return 1
  legacy_root="$root_phys/agents/"
  if [[ "$canonical" == "$legacy_root"* ]]; then
    [[ "$root_phys/agent-config/${canonical#"$legacy_root"}" == "$expected" ]] && return 0
  fi
  return 1
}

# Print the retired managed source for destination-relative path $2, if an
# earlier manifest revision managed that exact destination. Reads
# home/manifest.retired; advisory only — malformed or missing entries simply
# mean "not a known leftover" and keep the target a conflict.
managed_retired_src() {
  local source_root="$1" relative="$2"
  local manifest="$source_root/manifest.retired"
  local line dest src
  [[ -f "$manifest" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    dest="${line%%$'\t'*}"
    src="${line#*$'\t'}"
    if [[ "$dest" == "$relative" && -n "$src" && "$src" != *$'\t'* ]]; then
      printf '%s\n' "$src"
      return 0
    fi
  done < "$manifest"
  return 1
}

# True only when the symlink at $1 is a provably dotfiles-managed leftover for
# destination-relative path $3: the path must be a retired managed
# destination, and the link must resolve to either the pre-manifest mirror
# source home/<dest> or the retired managed source from
# home/manifest.retired. Anything else — unmanaged files' links, foreign
# symlinks, links into other home/ payloads — is not a known leftover.
managed_is_known_leftover() {
  local link="$1" source_root="$2" relative="$3"
  local canonical expected src
  src="$(managed_retired_src "$source_root" "$relative")" || return 1
  canonical="$(managed_link_target "$link")" || return 1
  expected="$(managed_physical_path "$source_root/$relative")" || return 1
  [[ "$canonical" == "$expected" ]] && return 0
  expected="$(managed_physical_path "$source_root/$src")" || return 1
  [[ "$canonical" == "$expected" ]]
}

# True when directory $1 may be replaced by the managed directory symlink for
# destination $2: every entry below it is a real directory or a symlink that
# is a known managed leftover for its destination-relative path. An empty
# directory is adoptable; a single unmanaged file or foreign symlink makes
# the whole target a conflict. An unreadable tree is also a conflict.
managed_dir_adoptable() {
  local dir="$1" dest="$2" source_root="$3"
  local list_file entry rel adoptable=0
  [[ -d "$dir" && ! -L "$dir" ]] || return 1
  list_file="$(mktemp)" || return 1
  if find "$dir" -mindepth 1 -print0 > "$list_file" 2>/dev/null; then
    adoptable=1
    while IFS= read -r -d '' entry; do
      rel="${entry#"$dir"/}"
      if [[ -L "$entry" ]]; then
        managed_is_known_leftover "$entry" "$source_root" "$dest/$rel" || { adoptable=0; break; }
      elif [[ ! -d "$entry" ]]; then
        adoptable=0
        break
      fi
    done < "$list_file"
  fi
  rm -f "$list_file"
  return "$((1 - adoptable))"
}

# Record the exact tree managed_dir_adoptable proved safe as NUL-separated
# fields on stdout: 'L'<NUL>path<NUL>raw-link-target<NUL> for every known
# leftover symlink and 'D'<NUL>path<NUL> for every real directory (the top
# directory itself last). Fails — emitting nothing trustworthy — on any
# unmanaged entry, so the record is always the complete deletion set.
managed_dir_snapshot() {
  local dir="$1" dest="$2" source_root="$3"
  local list_file entry rel ok=1
  [[ -d "$dir" && ! -L "$dir" ]] || return 1
  list_file="$(mktemp)" || return 1
  if ! find "$dir" -mindepth 1 -print0 > "$list_file" 2>/dev/null; then
    rm -f "$list_file"
    return 1
  fi
  while IFS= read -r -d '' entry; do
    rel="${entry#"$dir"/}"
    if [[ -L "$entry" ]]; then
      managed_is_known_leftover "$entry" "$source_root" "$dest/$rel" || { ok=0; break; }
      printf 'L\0%s\0%s\0' "$entry" "$(readlink "$entry")"
    elif [[ -d "$entry" ]]; then
      printf 'D\0%s\0' "$entry"
    else
      ok=0
      break
    fi
  done < "$list_file"
  rm -f "$list_file"
  [[ "$ok" -eq 1 ]] || return 1
  printf 'D\0%s\0' "$dir"
  return 0
}

# Parse a snapshot file into the parallel arrays used by apply/restore.
# Record grammar: 'L' path raw-target | 'D' path, all NUL-terminated.
managed_dir_parse() {
  local snap="$1"
  MANAGED_L_PATHS=() MANAGED_L_TARGETS=() MANAGED_D_PATHS=()
  local kind path raw
  while IFS= read -r -d '' kind && IFS= read -r -d '' path; do
    if [[ "$kind" == L ]]; then
      IFS= read -r -d '' raw || return 1
      MANAGED_L_PATHS+=("$path")
      MANAGED_L_TARGETS+=("$raw")
    elif [[ "$kind" == D ]]; then
      MANAGED_D_PATHS+=("$path")
    else
      return 1
    fi
  done < "$snap"
  return 0
}

# Recreate the recorded tree after a failed deletion pass: directories
# first so links land inside them (mkdir -p tolerates survivors), then each
# leftover link with its original target text. Best effort — used only to
# undo a partially applied recorded-entry deletion on a preserved tree.
managed_dir_restore() {
  local snap="$1" i
  managed_dir_parse "$snap" || return 1
  # ${#arr[@]} guards keep bash 3.2 (macOS) from tripping set -u on the
  # empty-array expansions below.
  if ((${#MANAGED_D_PATHS[@]} > 0)); then
    for i in "${!MANAGED_D_PATHS[@]}"; do
      mkdir -p "${MANAGED_D_PATHS[$i]}" 2>/dev/null \
        || printf 'warning: managed_dir_restore could not recreate %s\n' "${MANAGED_D_PATHS[$i]}" >&2
    done
  fi
  if ((${#MANAGED_L_PATHS[@]} > 0)); then
    for i in "${!MANAGED_L_PATHS[@]}"; do
      if [[ ! -e "${MANAGED_L_PATHS[$i]}" && ! -L "${MANAGED_L_PATHS[$i]}" ]]; then
        ln -s "${MANAGED_L_TARGETS[$i]}" "${MANAGED_L_PATHS[$i]}" 2>/dev/null \
          || printf 'warning: managed_dir_restore could not relink %s\n' "${MANAGED_L_PATHS[$i]}" >&2
      fi
    done
  fi
  return 0
}

# Canonicalize a snapshot for equality checks: sorted "kind<TAB>relpath
# [TAB target]" records with every path relativized to $2 (the recorded
# root). Two snapshots of the same tree under different roots compare
# equal, which is how a preserved tree is proven unchanged before it is
# deleted.
managed_dir_snapshot_canonical() {
  local snap="$1" root="$2"
  managed_dir_parse "$snap" || return 1
  local i p rel
  {
    if ((${#MANAGED_L_PATHS[@]} > 0)); then
      for i in "${!MANAGED_L_PATHS[@]}"; do
        p="${MANAGED_L_PATHS[$i]}"
        rel="${p#"$root"}"
        rel="${rel#/}"
        printf 'L\t%s\t%s\n' "$rel" "${MANAGED_L_TARGETS[$i]}"
      done
    fi
    if ((${#MANAGED_D_PATHS[@]} > 0)); then
      for i in "${!MANAGED_D_PATHS[@]}"; do
        p="${MANAGED_D_PATHS[$i]}"
        rel="${p#"$root"}"
        rel="${rel#/}"
        printf 'D\t%s\n' "$rel"
      done
    fi
  } | LC_ALL=C sort
}

# Rewrite a snapshot's absolute paths from root $2 to root $3, preserving
# record kinds, order, and link targets. Lets a preserved tree be deleted
# with the same recorded-entry-only contract as the live path.
managed_dir_rebase() {
  local snap="$1" from="$2" to="$3"
  managed_dir_parse "$snap" || return 1
  local i p
  if ((${#MANAGED_L_PATHS[@]} > 0)); then
    for i in "${!MANAGED_L_PATHS[@]}"; do
      p="${MANAGED_L_PATHS[$i]}"
      printf 'L\0%s\0%s\0' "$to${p#"$from"}" "${MANAGED_L_TARGETS[$i]}"
    done
  fi
  if ((${#MANAGED_D_PATHS[@]} > 0)); then
    for i in "${!MANAGED_D_PATHS[@]}"; do
      p="${MANAGED_D_PATHS[$i]}"
      printf 'D\0%s\0' "$to${p#"$from"}"
    done
  fi
}

# Delete exactly the snapshot-recorded entries: leftover links are removed
# only while they still are the recorded link (same raw target), and
# directories only via rmdir, which refuses anything that is not empty —
# so an entry added or changed after the snapshot can never be deleted.
# Any mismatch or failed removal returns nonzero and the caller restores.
managed_dir_apply_snapshot() {
  local dir="$1" snap="$2" i p remaining
  managed_dir_parse "$snap" || return 1
  if ((${#MANAGED_L_PATHS[@]} > 0)); then
    for i in "${!MANAGED_L_PATHS[@]}"; do
      p="${MANAGED_L_PATHS[$i]}"
      if [[ ! -L "$p" || "$(readlink "$p")" != "${MANAGED_L_TARGETS[$i]}" ]]; then
        return 1
      fi
      rm -f -- "$p" || return 1
    done
  fi
  # Directories are removed by repeated rmdir passes: a directory still
  # holding an unrecorded entry simply never becomes empty, the loop makes
  # no progress, and the whole adoption is rolled back.
  remaining=("${MANAGED_D_PATHS[@]+"${MANAGED_D_PATHS[@]}"}")
  while ((${#remaining[@]} > 0)); do
    local -a next=()
    for p in "${remaining[@]}"; do
      if rmdir -- "$p" 2>/dev/null; then
        :
      else
        next+=("$p")
      fi
    done
    ((${#next[@]} == ${#remaining[@]})) && return 1
    # bash 3.2 (macOS) treats "${next[@]}" on an empty array as unbound
    # under set -u; the + guard expands to nothing instead.
    remaining=("${next[@]+"${next[@]}"}")
  done
  [[ ! -e "$dir" && ! -L "$dir" ]]
}

# Replace a directory proven adoptable with the managed directory symlink
# without ever losing the old deployment (dotfiles#359 acceptance audit):
#
#   1. snapshot the tree — fails on any unmanaged entry, recording exactly
#      the links and directories that may be removed;
#   2. create a sibling temp link so a permission failure leaves the old
#      deployment fully intact;
#   3. re-snapshot and require byte equality before touching anything, so
#      a tree that changed since the plan is refused, not adopted;
#   4. PRESERVE: rename the proven tree to a sibling backup path — an
#      atomic rename that keeps every recorded entry (and anything added
#      since) recoverable; nothing is deleted up front, so failure never
#      depends on recreating links;
#   5. PLACE: create the managed link at the destination with ln -s, which
#      fails when anything occupies the path — a concurrently created
#      directory can never swallow the link into itself (the mv-into-
#      directory false success from the audit);
#   6. on success delete the preserved tree only after proving it still
#      holds exactly the recorded set; on any failure rename it back, or
#      leave it preserved and report where.
#
# Returns 0 on success, 1 when the tree is not adoptable or changed, 2 on
# infrastructure failure. A preserved tree that cannot be proven equal to
# the snapshot is left in place with a warning naming its path.
# Test hook: DOTFILES_TEST_ADOPT_HOOK runs between the temp link and the
# preservation step so fixtures can inject a foreign entry.
managed_dir_adopt() {
  local dir="$1" source="$2" dest="$3" source_root="$4"
  local snap verify old tmp base n=0 snap_old canon_a rebased
  snap="$(mktemp)" || return 2
  if ! managed_dir_snapshot "$dir" "$dest" "$source_root" > "$snap"; then
    rm -f "$snap"
    return 1
  fi
  tmp="$(dirname "$dir")/.$(basename "$dir").dotfiles-adopt-$$"
  if ! ln -s "$source" "$tmp" 2>/dev/null; then
    rm -f "$snap"
    return 2
  fi
  if [[ -n "${DOTFILES_TEST_ADOPT_HOOK:-}" ]]; then
    DOTFILES_TEST_ADOPT_DIR="$dir" bash -c "$DOTFILES_TEST_ADOPT_HOOK" \
      || printf 'warning: DOTFILES_TEST_ADOPT_HOOK exited nonzero\n' >&2
  fi
  verify="$(mktemp)" || { rm -f "$snap" "$tmp"; return 2; }
  if ! managed_dir_snapshot "$dir" "$dest" "$source_root" > "$verify" || ! cmp -s "$snap" "$verify"; then
    rm -f "$snap" "$verify" "$tmp"
    return 1
  fi
  rm -f "$verify"
  # Preserve the proven tree by atomic rename. The backup path is unique
  # and verified absent so the rename can never nest into an existing
  # directory.
  base="$(dirname "$dir")/.$(basename "$dir").dotfiles-adopt-old-$$"
  old="$base"
  while [[ -e "$old" || -L "$old" ]]; do
    n=$((n + 1))
    old="$base-$n"
    if [[ "$n" -gt 100 ]]; then
      rm -f "$snap" "$tmp"
      return 2
    fi
  done
  if ! mv -- "$dir" "$old" 2>/dev/null; then
    rm -f "$snap" "$tmp"
    # The tree vanished concurrently: changed, not an infrastructure error.
    [[ ! -e "$dir" && ! -L "$dir" ]] && return 1
    return 2
  fi
  # Place with ln -s: the destination must be verified absent immediately
  # before creation — both mv and ln nest a link inside a directory that
  # occupies the path, which is the false success from the audit. ln never
  # overwrites an existing file or link, and the read-through check stats
  # through the placed link.
  # Test hook: DOTFILES_TEST_ADOPT_PLACE_HOOK runs after the tree is
  # preserved and before placement so fixtures can race a foreign entry
  # into the destination deterministically.
  if [[ -n "${DOTFILES_TEST_ADOPT_PLACE_HOOK:-}" ]]; then
    DOTFILES_TEST_ADOPT_DIR="$dir" bash -c "$DOTFILES_TEST_ADOPT_PLACE_HOOK" \
      || printf 'warning: DOTFILES_TEST_ADOPT_PLACE_HOOK exited nonzero\n' >&2
  fi
  if [[ ! -e "$dir" && ! -L "$dir" ]] \
     && ln -s "$source" "$dir" 2>/dev/null \
     && [[ -L "$dir" && "$(readlink "$dir")" == "$source" && -d "$dir" ]]; then
    # The preserved tree may be deleted only while it still holds exactly
    # the recorded set; anything else keeps it at $old for manual recovery.
    snap_old="$(mktemp)" || snap_old=""
    canon_a="$(managed_dir_snapshot_canonical "$snap" "$dir")"
    if [[ -n "$snap_old" ]] \
       && managed_dir_snapshot "$old" "$dest" "$source_root" > "$snap_old" 2>/dev/null \
       && [[ "$canon_a" == "$(managed_dir_snapshot_canonical "$snap_old" "$old")" ]]; then
      rebased="$(mktemp)" || rebased=""
      if [[ -n "$rebased" ]] \
         && managed_dir_rebase "$snap" "$dir" "$old" > "$rebased"; then
        if managed_dir_apply_snapshot "$old" "$rebased"; then
          rm -f "$snap" "$snap_old" "$rebased" "$tmp"
          return 0
        fi
        # Recorded-entry deletion is partial on failure; put the recorded
        # links and directories back before preserving the tree.
        managed_dir_restore "$rebased"
      fi
      [[ -n "$rebased" ]] && rm -f "$rebased"
    fi
    printf 'warning: previous deployment preserved at %s; review before removing\n' "$old" >&2
    [[ -n "$snap_old" ]] && rm -f "$snap_old"
    rm -f "$snap" "$tmp"
    return 0
  fi
  # Placement failed: drop a partially created link of ours, then restore
  # by renaming the preserved tree back. If the destination is occupied the
  # rename fails and $old stays preserved — never deleted, never nested.
  if [[ -L "$dir" && "$(readlink "$dir")" == "$source" ]]; then
    rm -f -- "$dir"
  fi
  # A directory that appeared inside the check/place window can still have
  # swallowed the ln -s as <dir>/<source-basename>; remove only that exact
  # artifact — a link pointing at the managed source — never anything else.
  if [[ -d "$dir" && ! -L "$dir" ]]; then
    local nested
    nested="$dir/$(basename "$source")"
    if [[ -L "$nested" && "$(readlink "$nested")" == "$source" ]]; then
      rm -f -- "$nested"
    fi
  fi
  if [[ ! -e "$dir" && ! -L "$dir" ]] && mv -- "$old" "$dir" 2>/dev/null; then
    rm -f "$snap" "$tmp"
    return 2
  fi
  printf 'warning: previous deployment preserved at %s; destination occupied or restore failed\n' "$old" >&2
  rm -f "$snap" "$tmp"
  return 2
}

# Emit every managed entry as NUL-separated `absolute-source<TAB>destination`
# records, in manifest order. Callers must run managed_validate first; the
# existence check below is defensive only and can never be reached for a
# validated manifest.
managed_sources() {
  local source_root="$1"
  local line dest src source

  # Same EOF handling as managed_validate: `read` fails on an unterminated
  # final record, so the `|| [[ -n "$line" ]]` guard keeps that record.
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    dest="${line%%$'\t'*}"
    src="${line#*$'\t'}"
    if [[ "$dest" == "$line" || "$src" == "$line" || -z "$dest" || -z "$src" || "$src" == *$'\t'* ]]; then
      continue
    fi
    managed_is_platform_owned "$dest" && continue
    source="$source_root/$src"
    if [[ ! -e "$source" && ! -L "$source" ]]; then
      printf 'manifest source missing: %s\n' "$source" >&2
      continue
    fi
    printf '%s\t%s\0' "$source" "$dest"
  done < "$source_root/manifest"
}

# Only the two literal source spellings previously produced by script/link
# are owned by this migration. Keep regular files and every foreign link.
managed_legacy_agent_link() {
  local target="$1/.local/bin/agent" source_root="$2" current
  [[ -L "$target" ]] || return 1
  current="$(readlink "$target")"
  [[ "$current" == "$source_root/bin/agent" || "$current" == "$source_root/.local/bin/agent" ]]
}
