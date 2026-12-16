# Personal workspace placement

- Use the registered or explicitly selected project checkout. Agent scratch, temporary clones, logs, captures and disposable scripts belong in the project's `.tmp/runs/<attempt-id>/`; linked worktrees belong in `.tmp/worktrees/` at the management root.
- Never create arbitrary files or folders at a drive root, in the user home root, on Desktop (including redirected Desktop), or on the UUU removable D: SSD. Do not use OS temp as a fallback. Read access and a user-requested, specifically authorized handoff are separate from agent scratch.
- Prefer existing file tools, direct CLI/API calls and versioned project tasks. Do not generate one-off scripts for work these already perform. If a script is essential, use the project scratch directory and remove it when no longer needed; do not substitute opaque inline execution.
- Preserve user data and other sessions. Existing tool-owned settings, caches and deployment paths retain only their own purpose-specific authority.
- The shared pre-tool guard is distributed by dotfiles. It rejects direct out-of-workspace edits and conspicuous protected-path shell writes. It is not an OS sandbox, and must not be bypassed. Arbitrary subprocess writes require runtime containment. WSL native filesystem is preferred for Linux builds; D: must not be a dependency.
