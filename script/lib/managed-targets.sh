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
  local canonical expected
  canonical="$(managed_link_target "$link")" || return 1
  expected="$(managed_physical_path "$source_root/$relative")" || return 1
  [[ "$canonical" == "$expected" ]]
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
