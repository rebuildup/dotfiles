# Personal workspace placement

Choose paths by purpose, lifetime and ownership. These are preferences, not an allowlist.

- Use the existing registered or explicitly selected project checkout and its worktree rules for continuing development.
- Prefer `~/work/` for temporary clones, investigation, prototypes and experiments.
- Prefer `~/Desktop/` for temporary handoff and artifacts the user needs to inspect directly. Resolve the actual Desktop location if the platform differs.
- Use the OS temporary directory for short-lived automated intermediates; keep required evidence in its designated durable location.
- Follow the owning tool's existing OS-specific data/config/state/cache/deployment conventions for persistent tool files.
- Do not independently establish generic permanent roots such as `~/src`, `~/projects`, or `~/workspace`. Existence of a directory is not authority to write anywhere beneath it.
- Use a reasonable alternative when the task, platform or existing ownership boundary calls for it. Do not ask the user merely to choose a path for routine reversible work. Preserve existing user data and other sessions' files; no implicit relocation or deletion.

WSL development with frequent build/watch operations stays on the Linux-native filesystem. These preferences do not override explicit project, tool, or sandbox requirements.
