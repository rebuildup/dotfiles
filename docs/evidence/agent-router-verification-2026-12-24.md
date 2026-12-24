# Agent-router verification — 2026-12-24 (#412)

Measured on the operator workstation (macOS, arm64) on the #412 ticket
worktree. The committed form of the verified `config/agents.toml` and the
unchanged `script/agent*` launcher runtime is
`44c05b1b8b856ff47ad61356c9ac40499d5fc6b0`, on the v0.2.4 baseline
`7b4153c9e00c1e3afb3f5e64d2e8ae4a594fbe81` — the baseline predates the
zen provider and the new allowlist entries, so it is context, not
execution evidence. All provider calls
went through `script/with-secrets` (Infisical project `d4c2fc09-…`, env
`dev`, 17 secrets injected); no secret values appear in this document.

Harness versions measured: opencode 2.6.6, claude 2.1.355, omp 19.8.9,
codex 0.179.0, devin 3000.17.27. `vibe` is not installed on this machine.

## Free-tier routes

### openrouter-free — model refresh

- Catalog: anonymous `GET /api/v1/models` works; the configured key has a
  $50 weekly limit, usage $6.59 on the measurement day.
- `nvidia/nemotron-3-ultra-550b-a55b:free` now answers 404 "Function
  … Not found" — retired upstream; every reseller still lists it at $0.
- Replacement default `nvidia/nemotron-3.5-lightning:free`: real
  response + file-create tool call verified through the launcher on
  **claude, opencode and omp** (2026-12-24), `usage.cost = 0`.

### requesty

- `GET /v1/models`: zero-price ids include
  `nvidia/nemotron-3.5-lightning-30b-a3b`,
  `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`,
  `google/gemma-4-31b-it`. The previous default
  `nvidia/nemotron-3-ultra-550b-a55b` answers 404 (retired upstream).
- `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` is newly allowlisted:
  real completion + `tool_call` verified, `usage.cost = 0`.
- Evidence layers are distinct: direct raw chat-completion probes
  succeeded, while launcher-driven harness E2E turns hit an in-flight
  concurrency cap (HTTP 429) for a period. The raw probe success does not
  establish harness-level success for that window; the 200/day, 20/min
  org-wide limits stand and the concurrency cap is noted in the catalog.

### kilo — credential dead

- `KILO_API_KEY` (Infisical `dev`): `POST /api/gateway/v1/chat/completions`
  answers HTTP 401 `INVALID_TOKEN` on every attempt. All `claude.kilo`,
  `opencode.kilo`, `omp.kilo` routes fail at authentication until the key
  is rotated.
- Kilo's anonymous tier still answers catalog and some free ids, but the
  launcher contract is account-scoped (`require_infisical`) — it is never
  used.
- `nvidia/nemotron-3-ultra-550b-a55b:free` is retired upstream (404 on
  Kilo, Requesty and OpenRouter). Route defaults moved to
  `nvidia/nemotron-3.5-lightning:free` (catalog entry verified live
  2026-12-24, not executable while the key is rejected).
- Provider-level `[catalog.providers.kilo.restriction]` records the 401.

### groq — `omp.groq` re-verified

- `openai/gpt-oss-120b` chat completion succeeds; launcher E2E verified
  a real file create (`probe-groq.txt`, 2026-12-24). OMP only — the 8K
  TPM free-tier cap rejects OpenCode-sized prompts (unchanged).

### ovhcloud — still unmeasured

- Anonymous tier returned persistent HTTP 429 (2 req/min per IP/model)
  on every probe 2026-12-24. Routes stay `restricted`; no re-attestation.

### modelscope — re-verified

- `Qwen/Qwen3.8-27B` real completion + write-tool effect verified through
  `opencode` on 2026-12-24. Note: the launcher workspace guard blocks
  `/private/tmp` workspaces on this machine, so the E2E write landed in
  the harness temp dir — an environment quirk, not a provider defect.

### zen — enabled (was pending client-list proof)

- `opencode models` on opencode 2.6.6 (393 ids) reconciled with the
  official free catalog. Enabled ids: `nemotron-3.5-lightning-free`
  (default), `flint-v1.1-free`, `iceman-free`,
  `deepseek-v4.1-flash-free`, `hy4-flash-free`, `mimo-v2.6-flash-free`,
  `muse-ember-1.1-free`, `nemotron-3.5-super-vl-free`, `big-pickle`.
- Client-bound: free-tier models answer only inside OpenCode clients, so
  the only route is `opencode.zen`; no claude/omp route exists.
- `OPENCODE_API_KEY` is optional — the client's stored OpenCode auth is
  the credential path.
- Per-model account quota measured 2026-12-24: `nemotron-3.5-lightning-free`
  (full file-create E2E, `probe-zen.txt`), `flint-v1.1-free` and
  `iceman-free` answered real completions — those three are the verified
  successes. The other six enabled ids returned "Free usage limit
  reached": a per-model quota state, neither a verified success nor a
  billing route.
- `subq-savant-1.4-free`, `jev-1.13-free`, `tidepool-alpha-free` dropped
  from the client list; not enabled.

### gemini — held, unchanged

`gemini-4-hydrogen` stays in the provider list; execution remains held
under issue #185 (authoritative billing metadata unverified).

## Native harnesses

Passthrough native logins only — no API-allowance accounting, secret
injection or automatic fallback:

- `devin` — logged in (3000.17.27); SWE-2 Flash has prior parallel
  implementation experience; SWE-2.1 is not a default until remeasured.
- `codex` — logged in (0.179.0), ChatGPT login.
- `agy` (Antigravity) — Google AI Pro keyring login.
- `vibe` — CLI not installed on this machine.

Login status was the only check performed; it is not evidence of per-task
execution capability, which was not re-verified on 2026-12-24.

## Routing outcome

- `openrouter-free` allowlist reduced to `nvidia/nemotron-3.5-lightning:free`
  (verified live across claude/opencode/omp); retired id removed from
  route e2e lists.
- `requesty` defaults to `nvidia/nemotron-3.5-lightning-30b-a3b`;
  `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` added; ultra id removed.
- `kilo` defaults to `nvidia/nemotron-3.5-lightning:free`; provider
  restriction records the 401.
- `opencode-requesty-quota` fallback profile candidate changed from the
  dead `opencode.kilo` ultra route to `opencode.openrouter-free` /
  `nvidia/nemotron-3.5-lightning:free`. `free-kilo-quota` unchanged
  (kilo primary, groq candidate).
- Catalog attestations dated 2026-12-24 carry evidence sha
  `44c05b1b8b856ff47ad61356c9ac40499d5fc6b0` — the commit that recorded
  these observations (corrected under #416; the v0.2.4 base sha was wrong
  because that tree contains neither `opencode.zen` nor the refreshed
  allowlist). Attestations keep the sha of the commit that recorded them;
  older entries are unchanged.

## Validation

- `agent check` → config OK: 10 providers, 8 harnesses, 24 routes,
  2 fallback profiles.
- `agent attest status` → both fallback profiles `usable` with fresh
  2026-12-24 evidence.
- `agent fallback` resolves both profiles.
- `bun test script/agent.*.test.ts script/agent/*.test.ts` → 403 pass,
  0 fail (catalog, contract, fallback, fallback-exec, quota, recommend,
  task, help, launcher mock suites).
