# Provider-specific runtime entrypoints

This directory hosts provider-specific shell entrypoints. They are the
only place where a specific AI provider's URL, model, or compatibility
flag is set.

The pattern is intentional and is anchored in `docs/adr/0008` (keep
Claude common configuration provider-neutral; isolate MiniMax as a
transitional / legacy provider).

## What goes here

One executable file per provider, named after the provider id:

- `minimax` — retired compatibility tombstone; exits without launching a command (#409).
- `mimo` — Xiaomi MiMo provider. Canonical Claude Code path.

A provider entrypoint:

1. Sets the provider URL, model names, and compatibility flags as
   process-scoped `env` values.
2. Execs the dotfiles `script/with-secrets` wrapper so that secrets are
   injected from the self-hosted Infisical project.
3. Forwards the rest of the argv to the wrapped command.

## What does NOT go here

- Login-shell global exports. The `~/.bashrc`-level exports belong in
  the user's host, not in this repository. Interactive shells source
  `config/agent-init.bash`, which exports no provider URL, model, or
  credential state.
- Provider-specific Claude Code values that masquerade as `ANTHROPIC_*`
  canonical names in the common layer. If a downstream consumer expects
  `ANTHROPIC_AUTH_TOKEN`, the provider wrapper remaps it after
  `script/with-secrets` injection (for example MiMo:
  `MIMO_API_KEY` → `ANTHROPIC_AUTH_TOKEN`). The fact that this happens
  here, not in the common layer, is the whole point of `docs/adr/0008`.
- Plaintext secrets. All secrets are sourced from Infisical via
  `script/with-secrets`.

## Why per-provider wrappers and not a single switcher

A single switcher would still require the common layer to know about
every possible provider, which would re-create the coupling this ADR
deliberately removes.

Per-provider wrappers keep the common layer truly provider-neutral, at
the cost of one extra shell entrypoint per provider.

## Invocation

```bash
script/agent/mimo claude
script/agent/mimo claude -p 'say ok'
```

`config/agent-init.bash` no longer wraps `claude`: plain `claude` is the
native CLI with its official login. These per-provider entrypoints remain
available as explicit, provider-tuned wrappers (ADR-0008). For the general
cross-provider route table (OpenRouter / DeepSeek and other currently configured providers across
Claude Code, OpenCode, Pi and DSH) use the unified `agent` launcher; see
`docs/agent-launcher.md`.

## Migration to a future provider

When a future provider needs to be added, the only required change is
adding a new entrypoint in this directory. The Claude common
configuration in `home/` and the `agent-config/claude` submodule remain
untouched.
