# Shared definition of the managed target set for script/link and
# script/check. Sourced, never executed directly: both commands must agree
# on exactly which $HOME entries dotfiles manages, so the mapping lives in
# home/manifest — one `<destination under $HOME><TAB><source under home/>`
# pair per line. Source payloads are grouped by responsibility, not by
# destination path, so repo layout and install layout stay independent.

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

# Remove a directory already proven adoptable by managed_dir_adoptable:
# deletes the known leftover links (never their targets) and the directories
# they empty, deepest first, then the top directory itself. Returns nonzero
# when anything remains, so a changed tree is never linked over.
managed_replace_adopted_dir() {
  local dir="$1"
  find "$dir" -depth \( -type l -o -type d -empty \) -delete 2>/dev/null || true
  [[ ! -e "$dir" && ! -L "$dir" ]]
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
