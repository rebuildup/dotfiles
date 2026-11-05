# Herdr machine catalog sync

Herdr machine profiles are saved on each Herdr client. Pulling dotfiles does
not by itself add or rename those profiles. The reviewed, non-secret desired
catalog lives in `config/herdr-machines.json`; client-specific SSH targets
remain separate because SSH aliases and routes differ by OS.

After pulling dotfiles, inspect the local drift:

```sh
bun script/herdr-machines.ts check
```

Preview reconciliation, then apply safe label updates:

```sh
bun script/herdr-machines.ts sync
bun script/herdr-machines.ts sync --apply
```

Adding a missing profile requires a separate opt-in. Herdr runs its normal
interactive setup and retains its own install/replacement prompts:

```sh
bun script/herdr-machines.ts sync --apply --add
```

The command never removes unknown saved profiles. It treats a different
remote session as a separate profile and never silently rebinds it. WSL
profile additions are currently gated in the manifest until the SSH PoC and
live endpoint are verified. The Windows `Ubuntu2` profile is therefore
reported as unmanaged and retained; it is not an installed WSL distribution.

The WSL client currently has no saved remote-machine profiles. Do not add
guessed SSH aliases: add its Windows/Mac targets to the manifest only after
the target and authentication are verified from that client.

This catalog sync manages machine identity, displayed label, target, and
remote Herdr session. Herdr theme/sidebar settings remain client-local because
the current Windows and macOS themes differ. SSH keys, host-key state, agent
state, and credentials remain local and are never read or copied by this
script.

Current inventory evidence (2026-11-01): Windows has only the WSL 2
distribution `Ubuntu`; its Herdr `default` session is stopped. The Mac's
saved WSL profile points at a different named session that is not present in
that distro. Both WSL connection attempts currently fail. See
[`ADR-0013`](adr/ADR-0013.md).
