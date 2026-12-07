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

# Emit every managed entry as NUL-separated `absolute-source<TAB>destination`
# records, in manifest order. Missing sources are reported on stderr and
# skipped; script/check then reports the destination as missing/drifted, so a
# manifest typo can never produce a silent unmanaged link.
managed_sources() {
  local source_root="$1"
  local dest src source

  while IFS=$'\t' read -r dest src; do
    [[ -z "${dest:-}" || "$dest" == \#* || -z "${src:-}" ]] && continue
    managed_is_platform_owned "$dest" && continue
    source="$source_root/$src"
    if [[ ! -e "$source" && ! -L "$source" ]]; then
      printf 'manifest source missing: %s\n' "$source" >&2
      continue
    fi
    printf '%s\t%s\0' "$source" "$dest"
  done < "$source_root/manifest"
}
