# Workspace placement

Personal file placement follows `~/.config/dotfiles/workspace-policy.md`. Apply it when choosing workspace, scratch, handoff, or persistent tool paths.

# Execution placement

Before a heavy build, benchmark or render, run `place decide --repo <path>` and run the work on the device it names. `place status` compares the local device with its operating margin, and `place collect <host> <remote-path> <local-dest>` brings the artifact back. The decision criteria are canonical in aude-skills `organization/execution-placement.md`.

The `place` launcher is POSIX-only. On Windows, run the same subcommand through the implementation: `bun ~/.dotfiles/script/placement.ts decide --repo <path>`.
