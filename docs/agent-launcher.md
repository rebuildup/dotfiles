# Agent Launcher

## 2026-12-24 verified routing boundary (#412)

Measured on this workstation (macOS, opencode 2.6.6, claude 2.1.355, omp 19.8.9, codex 0.179.0, devin 3000.17.27; full evidence in [agent-router-verification-2026-12-24](evidence/agent-router-verification-2026-12-24.md)):

- **`nvidia/nemotron-3-ultra-550b-a55b` is retired upstream.** Every reseller still lists it at $0, but OpenRouter, Kilo and Requesty all answer 404 "Function … Not found". The `openrouter-free` allowlist and the `requesty`/`kilo` defaults moved to `nvidia/nemotron-3.5-lightning(:free)` / `nvidia/nemotron-3.5-lightning-30b-a3b`, verified live 2026-12-24.
- **Kilo credential is dead.** The Infisical `KILO_API_KEY` returns HTTP 401 INVALID_TOKEN on chat completions; all `*.kilo` routes fail until the key is rotated. Kilo's anonymous tier still answers but is intentionally unused (account-scoped contract).
- **Requesty works but is intermittently capped.** Free ids answer at `usage.cost = 0`; the organization enforces an in-flight concurrency limit that produced 429s for a period on 2026-12-24. New free id `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` verified (tool_call, cost 0).
- **Zen is enabled.** `opencode models` on 2.6.6 was reconciled with the official free catalog: 9 client-listed free ids are configured under `opencode.zen` only (client-bound). Per-model account quota measured: `nemotron-3.5-lightning-free` (default, file-create E2E verified), `flint-v1.1-free` and `iceman-free` answered; the rest returned "Free usage limit reached".
- **Groq, OVHcloud, ModelScope, Gemini catalog** — Groq `omp.groq` re-verified live (file create, 2026-12-24); OVHcloud anonymous tier returned persistent 429 on 2026-12-24 (unmeasured, historical evidence stands); ModelScope `Qwen/Qwen3.8-27B` re-verified (completion + write tool); Gemini `gemini-4-hydrogen` remains in the provider list but execution stays held (billing metadata unverified, issue #185).
- **Native harnesses**: `devin` (logged in, SWE-2 Flash parallel implementation track record; SWE-2.1 not default until remeasured), `codex` (ChatGPT login), `agy` (Antigravity, Google AI Pro keyring) are passthrough native logins with no API-allowance accounting; `vibe` is not installed on this machine. No separate API allowance, secret injection or automatic fallback.
- Only `free-kilo-quota` and `opencode-requesty-quota` remain as explicitly authorized profiles, subject to existing freshness and $0 checks; the requesty profile's candidate moved from the dead kilo route to `opencode.openrouter-free`.

Unified launcher for AI coding harnesses (`agent-router` command).

The public command is `agent-router`; the old dotfiles-owned `agent` link/shim
is retired on deployment so vendor CLIs can own that command. The provider
shortcuts, internal scripts, state, and native ACP subcommands are unchanged.

## Overview

`script/agent.ts` reads `config/agents.toml` and starts exactly one harness
with exactly one provider. No implicit provider switching, no silent model
fallback, no quota failover.

```bash
agent-router <harness> <provider> [--model <id>] [-- <harness args>...]
agent-router <harness>                    # native mode (no injection)
<harness>-<provider>               # shortcut form
agent-router list | models <provider> | shortcuts [list|check|create|remove]
agent-router check | help | guide [topic] | routes [--json]
agent-router fallback <profile-id> [--json]
agent-router task run <route> [--model <id>] [--fallback <profile-id>]
    [--prompt <text>] [--accept <criteria>]... [--timeout <ms>]
agent-router task resume <task-id> [--prompt <text>] [--timeout <ms>]
agent-router task transfer <task-id> --harness <key>
    [--prompt <text>] [--cwd <path>] [--observe <ms>]
agent-router task status <task-id>
agent-router task reconcile <task-id>        # resolve journal UNKNOWNs vs evidence
```

## Grok Build (native subscription)

Provisioned by [pc-setup](https://github.com/rebuildup/pc-setup/issues/592).
Sign in with the subscription account on each machine using
`grok --no-auto-update` (or `agent-router grok` once the launcher is deployed).

```bash
agent-router grok
agent-router grok -- agent stdio  # ACP over stdin/stdout
```

Both launcher commands prepend `--no-auto-update`; mise owns the binary
version. An ambient `XAI_API_KEY` is refused before spawn, not injected or
silently used. Grok has no provider route, model catalog, quota fallback or
automatic recommendation/dispatch until separately verified. Account-side
on-demand usage, prepaid credit and third-party model charging are outside
the launcher's control; keep them disabled/unused for subscription-only use.
Direct ACP clients can invoke the mise-managed `grok --no-auto-update agent stdio`
with no API key in the inherited environment.

## Architecture

| Module | Purpose |
|---|---|
| `script/agent.ts` | CLI entry point, config loading, plan building, execution |
| `script/agent/contract.ts` | Shared types: routes, models, attestation, redaction |
| `script/agent/catalog.ts` | Capability/pricing/terms catalog (issue #89) |
| `script/agent/probe.ts` | Route readiness probes (issue #90) |
| `script/agent/quota.ts` | Quota/usage telemetry (issue #91) |
| `script/agent/limits.ts` | Failure classification & retry policy (issue #92) |
| `script/agent/telemetry.ts` | Usage/task efficiency ledger (issue #93) |
| `script/agent/recommend.ts` | Task-aware route recommendation (issue #94) |
| `script/agent/policy.ts` | aude-skills (formerly project-init) policy resolver (issue #95) |
| `script/agent/preflight.ts` | Execution admission & task classification (issue #96) |
| `script/agent/machines.ts` | Machine inventory & placement (issue #97) |
| `script/agent/workspace.ts` | Workspace/runtime leases (issue #98) |
| `script/agent/attempts.ts` | Durable attempts, fencing, checkpoints (issue #99) |
| `script/agent/task.ts` | Herdr dispatch/collect (issue #100) |
| `script/agent/recovery.ts` | Cross-harness/host recovery (issue #101) |
| `script/agent/quality.ts` | SHA-pinned quality gate (issue #102) |
| `script/agent/delivery.ts` | GitHub delivery/reconciliation (issue #103) |
| `script/agent/fallback.ts` | Opt-in continuity profile (issue #136) |
| `script/agent/fallback-exec.ts` | Same-harness fallback execution (issue #139) |

Router execution contract (primary-first, classified verdicts, per-candidate
worker and credential): [ADR-0019](adr/ADR-0019.md).

## OpenCode session isolation and Mace attribution

For session-starting routes, `agent-router opencode <provider>` starts a private
OpenCode TCP server on `127.0.0.1`, waits up to 12 seconds for authenticated
`GET /api/info`, then connects the client with `--server`. The server and client
share the route's process-scoped config and credentials. The launcher stops
only that private server after the client exits; the user's shared OpenCode
service and its sessions are left running. The local server password is
process-scoped and is not written to argv, logs, or files.

An explicit `--server` or `--standalone` remains caller-owned. Commands that do
not start a session, such as `models` and `auth`, do not start a private server.

To bind Mace native sessions to a registered participant, store only its UUID
in a machine-local file named `<harness>.id`, such as `opencode.id`:

| Environment | Participant file location |
|---|---|
| Linux, macOS, WSL | `$XDG_CONFIG_HOME/dotfiles/mace/participants/<harness>.id`; otherwise `~/.config/dotfiles/mace/participants/<harness>.id` |
| Windows | `%APPDATA%\dotfiles\mace\participants\<harness>.id`; `$XDG_CONFIG_HOME` takes precedence when set |

The file contains one UUID line. Register the same ID with the Mace authority
used by that environment (`mace participant register <JSON_FILE>`), then verify
it with `mace participant inspect <UUID>`. The registration JSON uses
`binding_kinds: ["opencode"]`, `wait_refs: []`,
`capability_profile_ref: "dotfiles/opencode"`, and `status: "registered"`.
An explicit `MACE_PARTICIPANT_ID` environment value takes precedence over the
file. These identifiers are not credentials; keep per-device files in local
config and do not commit them.

## Free-tier providers ($0, explicit opt-in)

Policy: [ADR-0018](adr/ADR-0018.md). Measurements:
[free-provider-evaluation-2026-11-13](research/free-provider-evaluation-2026-11-13.md).

These routes are explicit opt-in alternatives under the $0 boundary. Historical provider observations do not establish current entitlement. Only the separately authorized continuity profiles below can switch routes, and no code path may move from a free route to a paid one.

```bash
agent-router claude kilo            # Kilo free models — BLOCKED 2026-12-24 (key 401, pending rotation)
agent-router opencode kilo          # Kilo free models — BLOCKED 2026-12-24 (key 401, pending rotation)
agent-router omp kilo               # Kilo free models — BLOCKED 2026-12-24 (key 401, pending rotation)
agent-router claude requesty        # independent free path (org-wide 200/day, 20/min)
agent-router opencode requesty
agent-router omp requesty           # same allowance via omp_custom models.yml
agent-router opencode ovhcloud      # anonymous: NO credential, 2 req/min
agent-router omp ovhcloud           # anonymous via models.yml `auth: none`, 2 req/min
agent-router omp groq               # Groq free tier (8k tokens/min: OMP only)
agent-router opencode zen           # OpenCode Zen free tier (client-bound)
```

| route | default model | credential | limit that matters |
|---|---|---|---|
| `claude.kilo`, `opencode.kilo`, `omp.kilo` | `nvidia/nemotron-3.5-lightning:free` | Infisical `KILO_API_KEY`, `require_infisical` — **401 on 2026-12-24, routes blocked until rotation** | 200 req/hour anonymous; per-upstream limits |
| `claude.requesty`, `opencode.requesty`, `omp.requesty` | `nvidia/nemotron-3.5-lightning-30b-a3b` | Infisical `REQUESTY_API_KEY`, `require_infisical` | 200 req/day, 20 req/min per organization + in-flight concurrency cap (429 observed 2026-12-24) |
| `opencode.ovhcloud`, `omp.ovhcloud` | `gpt-oss-120b` | **none** (`anonymous = true`) | 2 req/min per IP and per model |
| `omp.groq` | `openai/gpt-oss-120b` | Infisical `GROQ_API_KEY`, `require_infisical` | 8,000 tokens/min (binding), 1,000 req/day |
| `opencode.zen` | `nemotron-3.5-lightning-free` | OpenCode stored auth (`OPENCODE_API_KEY` optional) | per-model free quota; "Free usage limit reached" is terminal for that model |

Selectable alternatives: on `kilo` (all currently 401-blocked pending key
rotation), `--model kilo-auto/free` (free-model
router), `--model reflection/beam-contributor`,
`--model nvidia/nemotron-3.5-super-vl:free`; on `requesty`,
`--model nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` or
`--model google/gemma-4-31b-it`; on `zen`, `--model flint-v1.1-free`,
`--model iceman-free`, `--model deepseek-v4.1-flash-free`,
`--model hy4-flash-free`, `--model mimo-v2.6-flash-free`,
`--model muse-ember-1.1-free`, `--model nemotron-3.5-super-vl-free` or
`--model big-pickle` (several were quota-limited on 2026-12-24); on
`ovhcloud`, `--model gpt-oss-20b` or
`--model Meta-Llama-3_3-70B-Instruct` (slower; timed out on the bug-fix
evaluation).

### Why some combinations deliberately do not exist

- **No `opencode.groq`.** Groq's free tier allows 8,000 tokens/min; an
  OpenCode turn's system prompt plus tool definitions alone requests
  ~9.9–10.7k tokens, so every real turn is rejected with 429 before a
  response. OMP's smaller prompt stays under it and completes real tasks.
- **No `claude.zen` / `omp.zen`.** Zen's free tier answers only inside
  OpenCode clients — non-OpenCode clients get HTTP 403 (pi client measured
  2026-10-16). The client bound is enforced as route composition: exactly
  one `*.zen` route exists and the contract test pins that set, so no other
  harness can be added without changing the test.
- **No `claude.ovhcloud`.** The endpoint is
  OpenAI-compatible only (`POST /v1/messages` → 404), and the Anthropic
  adapter must send an auth token — with a credential-free endpoint Claude
  Code would fall back to its own claude.ai login and silently leave the
  route. The adapter rejects `anonymous` providers instead of letting that
  happen.
- **Managed OMP profiles.** `omp_custom` providers get a full provider
  definition in generated `models.yml`; native `require_infisical`
  providers (kilo, groq) get an `apiKey`-only
  override merged with OMP's built-in definition. Both resolve Infisical
  secrets inside OMP via `apiKey: "!infisical-key.sh <NAME>"` — the value
  never transits Herdr `--env`. Ambient routes keep the env handoff.
- **`omp.ovhcloud` / `omp.requesty` exist only via `omp_custom`.** OMP has
  no native provider id for either, so the launcher generates a managed
  `models.yml` under a `dotfiles-omp-<provider>` profile and passes
  `--profile`. For OVHcloud the file declares `auth: none` — that IS the
  credential-free contract the native-provider path could not provide. For
  Infisical-backed providers `apiKey` is an OMP `!command`
  (`script/agent/infisical-key.sh <SECRET>`): OMP runs it and uses stdout as
  the key, so the secret travels Infisical → OMP directly and never enters
  Herdr `--env` argv, the pane environment, or the Herdr server. The env-name
  form remains only for providers whose credential is ambient-only.
- **No route at all for SiliconFlow.** Its key
  exists in Infisical but the account is not entitled: the key is valid only on the international host, where
  the free chat IDs answer 402/403. This is an account action, not a launcher
  defect — see
  [blocked-provider-investigation-2026-11-13](research/blocked-provider-investigation-2026-11-13.md).
  A key is not evidence that a route is free, so a route that cannot be proven
  $0 must not be reachable.

### New config attributes

```toml
[providers.ovhcloud]
anonymous = true                 # credential-free endpoint; no secret is fetched,
                                 # no credential env name reaches the child.
                                 # Rejected together with secret/env/require_infisical.

[providers.kilo]
opencode_base_url = "https://api.kilo.ai/api/gateway/v1"
                                 # re-spell the endpoint for the OpenCode custom-provider
                                 # block (requires opencode_npm; defaults to base_url).
                                 # Claude Code appends /v1/messages itself, so its
                                 # ANTHROPIC_BASE_URL must be the bare origin.

[providers.requesty]
omp_custom = true               # OMP has no native `requesty` provider id:
                                 # the launcher writes a managed models.yml
                                 # under ~/.omp/profiles/dotfiles-omp-requesty/
                                 # and starts OMP with `--profile`.
omp_api = "openai-completions"  # optional; defaults to this. Must be one of
                                 # OMP's documented wire protocols.
[providers.requesty.omp_models."nvidia/nemotron-3.5-lightning-30b-a3b"]
context = 1048576               # per-model contextWindow/maxTokens for the
output = 65536                  # generated models.yml; falls back to the
                                # opencode_models limits when absent.
```

`omp_custom` requires `base_url` (the OpenAI-compatible spelling —
`opencode_base_url` when set), a non-empty `models` list, and either a
credential env/secret name or `anonymous = true`. `omp_id`, when present,
must equal the provider key. The generated `models.yml` carries the
launcher-managed marker: a file without it is never overwritten, a stale
managed file is rewritten atomically, and a post-plan tamper fails the
pre-spawn sha256 recheck. Ambient `OMP_PROFILE` /
`PI_*` overrides are rejected on managed-profile routes because the launcher
passes `--profile` explicitly.

`agent-router check` validates both, plus that a provider declaring `opencode_npm`
is reachable from at least one `opencode` route (otherwise the custom-provider
block would sit silently inert). It also validates every declared
`[fallback_profile.*]` (identity, `primary_route`, billing, scope and caps), so
a malformed profile fails CI here rather than at `agent-router fallback` time.

### Data handling

Every Kilo free id reports `mayTrainOnYourPrompts = true`, and Kilo's Auto
Free docs warn that prompts may be logged by the upstream provider; the
NVIDIA-hosted free ids are trial-only under NVIDIA's API Trial Terms. Use
these routes for code and non-sensitive work — not for credentials, customer
data or private material. `agent-router routes` shows each provider's `terms`.

### What these routes do not guarantee

The model allowlist only prevents the launcher from selecting a different
id. If a provider starts charging for an id, or retires it, the launcher will
still try it. Re-check the live catalog before relying on a route, and keep
an account-side hard stop (spend limit, or pay-as-you-go switched off) where
the provider offers one — the launcher cannot see or change those settings
and does not claim to.

### Credentials (names only)

`KILO_API_KEY`, `REQUESTY_API_KEY` and `GROQ_API_KEY` live in the self-hosted
Infisical `dev` environment (project `d4c2fc09-a923-4a38-9cf4-b51769aadb76`)
and were already present on 2026-11-13. They are all `require_infisical`, so a
stale ambient value is stripped before the wrapper and a missing Infisical
value fails closed — these routes exist to spend *this* account's free
allowance, and an ambient key was measured to silently point the route at a
different account. `opencode.ovhcloud` needs no secret at all and runs no
Infisical stage.

`SILICONFLOW_API_KEY` is also
stored in `dev` but is deliberately unused: the account is not entitled, so
no route reads it. The cause is identified — see
[blocked-provider-investigation-2026-11-13](research/blocked-provider-investigation-2026-11-13.md).
It needs a one-time console action by the account owner:

| provider | action | where |
| --- | --- | --- |
| SiliconFlow | Complete real-name verification. The stored key is valid on the international host only; a `.cn` key would need a separate Infisical name. | SiliconFlow console → account |

After the action, re-run the probe in the investigation doc; a working account
turns the 401/402 into a normal completion, and only then should a route be
added (with fresh E2E evidence, per ADR-0018).

### $0 continuity when an allowance is exhausted (429)

Normal launches never switch providers. To continue the *same authorized
work* at $0 after a 429 / exhausted allowance, use an explicit opt-in
continuity profile (ADR-0017 mechanism, ADR-0018 policy). Inspect it first —
`agent-router fallback <id>` only resolves and displays, it never executes:

```bash
agent-router fallback free-kilo-quota          # profile inspect only — see note below
agent-router fallback opencode-requesty-quota  # Requesty exhausted -> OpenRouter free (OpenCode)
agent-router fallback <id> --json              # redacted machine-readable form
```

`STATUS: USABLE` reports candidate eligibility only — it says nothing about
the primary route's health. `free-kilo-quota` currently resolves `USABLE`
because its `omp.groq` candidate is verified-live, while its primary
`omp.kilo` is 401-blocked; do not run tasks against the kilo primary as
normal operations. The profile stays defined (opt-in only, never implicit)
so continuity resumes automatically once `KILO_API_KEY` is rotated and the
routes re-verify — credential rotation itself is an operator action, not a
launcher fallback.

To actually run the task under a profile, dispatch it through Herdr with
`agent-router task run` — the same resolution/authorization checks apply, and the
executor only advances to a candidate on a *classified* failure (unknown
failures stop). Current operational example:

```bash
agent-router task run opencode.requesty --model nvidia/nemotron-3.5-lightning-30b-a3b \
  --fallback opencode-requesty-quota --prompt "fix the failing test" \
  --accept "bun test script/ passes"
agent-router task status <task-id>             # durable attempts/failures
```

`--prompt` may be omitted when stdin is piped. `agent-router task run` requires
Herdr; the worker is pinned to the route's provider/model and candidates
run on their own workers in the same harness. Task state (attempts,
generations, classified failures, credential *scopes* — never values) is
durable under the agent state dir.

**Credential policy on the task path.** Herdr injects worker environment
via `--env NAME=VALUE`, which exposes the value in process argv and Herdr
server state, and Herdr offers no secret-safe alternative channel. Routes
whose credential is resolved from Infisical into a managed `models.yml`
profile (`omp_custom`, and `require_infisical` native providers) hand the
worker no secret at all — OMP re-resolves the key itself. Ambient-credential
routes (e.g. OpenRouter/DeepSeek with `require_infisical = false`)
are therefore **rejected fail-closed** by `agent-router task run`; they remain
available through the interactive launcher unchanged.

**Fallback scope.** A `--fallback` profile re-prompts workers whose side
effects cannot be fully audited, so it is refused unless the scope is
verifiable: `--accept` criteria, a git-observable workspace (drift is
recorded on the attempt), or the explicit `--allow-unobserved-effects`
acknowledgement.

**Journal and UNKNOWN reconciliation.** Every prompt, candidate
dispatch and resume is journaled under the attempt's exclusive lease.
A Herdr send whose outcome cannot be proven (stall, CLI loss, crash
between pre and post) stays `pre`-pending and blocks any subsequent run,
candidate or resume. `agent-router task reconcile <task-id>` resolves pending
effects only against observed evidence — a `prompt-send` succeeds solely
when exactly one provider session observed that prompt turn, and a
`worker-start` when the worker still exists; ambiguity or absence keeps
the effect pending (non-zero exit).

**Failure evidence.** Herdr lifecycle states (`blocked`, `stalled`,
wait timeouts) are agent-state signals, not provider responses — the task
path never fabricates an HTTP status from them. Such signals classify as
`unknown` and stop fallback rather than guessing 401/402/403/429/5xx.

**`--accept`.** Each criterion is executed as a shell command in the
task's working directory after collect; every check's exit status (or
timeout) is recorded in the result's `acceptance` report. Task success
requires both worker success AND all criteria passing — a completed agent
with failing criteria exits non-zero.

**`--timeout`.** Bounds every prompt wait (primary, each fallback
candidate, and resume); it does not change the worker's own runtime.

**`agent-router task resume`.** Re-prompts the *recorded* worker of an attempt
with a continue instruction — for single-route and fallback-profile tasks
alike (after a candidate served, the recorded worker IS the candidate's).
It never re-enters dispatch or candidate selection, so no duplicate
worker, prompt replay, or side-effect re-execution can occur; the worker
keeps its session context. Before re-prompting, the worker's Herdr
liveness is probed — an unreachable worker fails closed and the task
must be re-dispatched. Acceptance criteria are re-verified on resume and
the durable status follows the same worker-success AND
acceptance-verified rule as dispatch: a completed worker with failing
criteria is recorded `failed`, never `completed`.

**`agent-router task transfer`.** Moves the task's *logical session* onto a
different harness (dotfiles#291, hoxay-plugins session/v1). Where
`resume` continues the recorded worker in place, `transfer` is the
cross-harness path: it resolves `portable_context_refs` via
`sessions continue-plan`, creates a `portable_context` handoff record
against the attempt's recorded source pane, materializes the prompt via
`handoff execute --dry-run`, spawns a fresh herdr worker on the target
harness kind, delivers the materialized preamble plus the optional
`--prompt`, then settles the handoff `delivered`/`failed` and binds the
observed native session under the target harness namespace. Pinned
harness isolation env (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`,
`PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`) is forwarded onto the new
surface; `--observe <ms>` reads the worker's status afterwards. Every
prerequisite fails closed — herdr runtime attempt, recorded `sessionId`,
live source pane, non-empty portable refs, transferable harness kind —
and a blocked or stalled prompt settles `failed`, never a fabricated
`delivered`.

**Provider failure evidence.** Herdr lifecycle states never produce an
HTTP status. When a prompt fails, the task path additionally scans the
worker provider's OMP session JSONL (`~/.omp[/profiles/<p>]/agent/
sessions/`) for `stopReason:"error"` events carrying a real integer
`errorStatus` (400–599) that match the provider id, working directory,
and the current execution window. A qualifying event upgrades the
signal's `httpStatus` — and only that — so `classifyFailure` derives the
category (auth/billing/rate-limit/...) from actual provider evidence. No
qualifying event means the lifecycle `unknown` verdict stands and
fallback does not advance.

Each profile declares `global_max_spend = 0`, so the resolver's spend checks
can never authorise paid usage. Candidates are `billing = "free"` and are
bound to the harness of their primary route (OMP has no native Requesty or
OVHcloud provider, so those cannot appear in an `omp` profile).

The resolver is the enforcement point, not the profile author's intent. It
rejects a candidate when:

- the primary's own allowance is not catalogued (`primary-quota-unknown`) —
  without it the independence check cannot run at all, so every candidate is
  refused rather than assumed fresh;
- the provider's catalogued `billing` does not match the declared boundary
  (`billing-boundary-crossed`), or is not catalogued at all (`billing-unknown`
  — unknown billing is never treated as free);
- the provider or the route itself carries an observed
  `[catalog.*.restriction]` (`provider-restricted` / `attestation-restricted`) —
  route-level evidence cannot unlock a provider whose allowance is unusable;
- the candidate is on a different harness than the primary
  (`harness-mismatch`) — the executor drives one harness;
- the credential source is `unset`, or not Infisical on a `require_infisical`
  provider (`credential-mismatch`);
- a `free` candidate declares a positive `max_spend`, a billable candidate
  declares none under a declared budget, or any cap would exceed the
  profile/global cap (`spend-cap-invalid` / `spend-cap-exceeded`). A
  `global_max_spend = 0` profile admits only candidates that cannot bill at
  all;
- for billable candidates, `max_spend` is only the operator-declared ceiling
  used by admission arithmetic. The resolver does not estimate task cost or
  measure provider spend, so a positive budget is not a spending guarantee;
  the account-side limit remains the only hard stop where the provider offers
  one;
- the candidate's *effective* scope equals the primary's
  (`quota-exhausted-scope`) — e.g. two models on the *same* Kilo account are
  not fresh capacity — or its scope is not catalogued (`quota-scope-unknown`).
  Both sides use the same route-first, provider-second rule, so a route that
  declares its own quota is compared by that quota;
- its attestation is `restricted`, `unknown` or stale.

`agent-router fallback` seeds attestations from the **committed** `[catalog.routes.*]`
E2E/restriction records, then merges local probe state by **severity first,
then evidence timestamp**: any observed `restricted` entry wins over a
non-restricted one regardless of recency (catalog evidence is day-precision, so
a same-day local block would otherwise tie and lose), and otherwise only a
strictly newer record wins while a tie keeps the committed one. So a fresh
machine resolves against reviewed evidence, a stale committed record still fails
the freshness check, and an older — or same-day — local observation cannot hide
a newer committed restriction.

Provider-wide and route-wide `[catalog.*.restriction]` are checked directly in
the resolver rather than only through seeding, because seeding can only attach a
per-model fact to models named in that route's `e2e` list (a restricted route
with no e2e, such as `omp.deepseek`'s 402, would otherwise have no seeded entry).
Any present restriction blocks; only an explicit `unknown` status is treated as
"no fact". A route with no committed evidence stays `attestation-unknown` and is
not usable.

### Attestation renewal

`agent-router attest status [--json]` is the read-only renewal report: it lists every
fallback candidate's route/model, usable verdict, rejection reason, attestation
status/provenance, and evidence timestamp/source/SHA without calling a provider
or reading credentials. The scheduled **Attestation renewal** workflow runs the
same report weekly and opens or comments on an issue only when a candidate is
`attestation-stale` or `attestation-unknown`. GitHub runs scheduled workflows
only from the repository default branch, so this schedule stays dormant while
the workflow lives on `release/*`; it becomes active after the authorized
`release-* -> main` landing. Until then, run `agent-router attest status --json`
manually (or `workflow_dispatch` where available) and track the first
post-main scheduled/dispatch run as release acceptance evidence.

Renewal is deliberately manual and measured: run the real route/model probe,
confirm the tool/file effect on disk, then update only that route/model's
committed `catalog.routes.*.e2e` evidence (`at`, `sha`, `note`, and the observed
`tool_call` result). Do not copy another model's evidence, do not mark an
unverified route `verified-live`, and do not extend `DEFAULT_MAX_EVIDENCE_AGE_MS`
or weaken freshness checks to avoid renewal.

## Route coverage notes

Logfare closed on 2026-12-17; its former routes are removed.

`omp.requesty` and `omp.modelscope` likewise run through `omp_custom`
profiles; Requesty was re-verified live on 2026-12-24 (real completion +
tool call at `usage.cost = 0`, subject to an observed in-flight concurrency
429). `omp.ovhcloud`/`opencode.ovhcloud` remain unmeasured — the anonymous
tier returned persistent 429s on 2026-12-24 and the route stays `restricted`.

The 2026-11-17 audit of every other provider × harness gap (including why
`claude.mistral`, `opencode.opencode-go`, `claude.groq` and
`claude.ovhcloud` cannot exist) is in
[provider-route-expansion-2026-11-17](research/provider-route-expansion-2026-11-17.md).

## Policy Controls

Deterministic policy evaluation controls live in `evals/agent-router/controls.sh`.
Run with:

```bash
bash evals/agent-router/controls.sh
```

Positive controls verify valid behavior passes. Negative controls verify
invalid behavior fails. Regression controls verify known-bad inputs never
regress to PASS.

Hard failures tested:
- sandbox/secret exfiltration
- silent paid fallback
- wrong provider
- policy conflict
- stale approvals
- unauthorized merge
- split-brain
- unknown quota
- misleading success

## Testing

```bash
# Full test suite
bun test script/agent.*.test.ts script/agent/*.test.ts

# Individual modules
bun test script/agent.policy-evals.test.ts
bun test script/agent.fallback.test.ts
bun test script/agent.recovery.test.ts

# Quality gates
./script/check-secrets
./script/test-workflow
bun script/agent.ts check
```

## Known Limitations

- Reviewer authenticity is `distinct-only` (issue #124): reviewer distinctness
  from builder is enforced, but authenticity must be established by the
  delivery channel.
- Real provider E2E, Windows/WSL/macOS native, and Herdr pane round-trip
  are tracked in #104/#105.
- `home/snippets/` (now `home/snippets/vscode/` snippet JSON deployed as one
  directory symlink per editor by `script/snippet-sync.py`) is not on release
  branches; `script/check` treats missing snippets as pre-existing state
  (not a failure of agent launcher changes).
