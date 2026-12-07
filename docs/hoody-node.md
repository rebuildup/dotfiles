# Hoody cloud dev node

Runbook for the Hoody Free Computer used as an independent persistent Linux
dev node (dotfiles #303). Free-tier facts verified 2026-12-05 against the
live platform; CLI/SSH/agent paths verified end to end, proxy lockdown,
credentialed Kit path, and post-restart checks verified 2026-12-06.

Environment identifiers (project id, computer id, SSH hostname, server
name) are **not** committed. They live only in the Infisical `/devices`
record `DEVICE_HOODY`; `config/hoody/device.example.json` is the
schema. Resolve them at runtime via `script/hoody-node`.

## Verified platform facts (2026-12-05)

| Item | Value |
|---|---|
| Plan | Hoody free slice, shared, Debian 13 x86_64 |
| Computers on slice | 1 (`default`) |
| Real resources (SSH-measured) | 2 vCPU, 3 GiB RAM, 20 GiB disk |
| Free-tier limits | 3 computers incl. stopped, 2 snapshots/computer, 3 proxy aliases, 4096 tasks/slice, no swap |
| Kit URLs | `https://{projectId}-{computerId}-{service}[-{n}].{server}.computers.hoody.com` |

## One key per computer (API constraint)

`PUT /api/v1/computers/{id}` takes a single `ssh_public_key`; sending a
multi-line value is rejected with `400 Invalid ssh_public_key: SSH key
cannot contain newline characters`. Registering a second machine therefore
replaces the first machine's key. Measured: multi-line update → `400`,
documented single-key semantics → `ssh_key_fingerprint` reflects one key.
The registered key is currently the dotfiles devices shared key — see
[SSH access](#ssh-access-canonical-scriptdevices).

## CLI install (managed channel)

`hoody` is declared in this repo's `mise.toml` as
`npm:hoody-sdk` with an explicit `allow_low_downloads` exception (the
package is below mise's default 1000-weekly-download npm threshold; the
exception is the same supply-chain policy mechanism pc-setup tracks).
Install/refresh with:

```bash
cd ~/.dotfiles   # or any dotfiles checkout
mise install     # provides `hoody` via mise shims/exec
mise exec -- hoody --version
```

Verified: hoody-sdk 1.0.4 on macOS arm64 and WSL2 through this path.
Machines that only need the CLI ad hoc can still use
`mise exec node@26 -- npm i -g hoody-sdk`, but the mise.toml declaration
is the reproducible channel.

## Authentication

- Humans: `hoody login` (first-party session, config under `~/.hoody/`).
- Automation: `HOODY_TOKEN=<scoped hdy_ token>` env only; tokens are
  created with least scope (no financial, no token-issuance rights).
- On headless hosts the Hoody token itself is fetched from Infisical
  (`/hoody/HOODY_CLI_TOKEN`) and injected per process — never stored in
  plaintext on the node. Do not inject the token or other secrets until
  [proxy lockdown](#proxy-lockdown-default-deny-verified-2026-12-06) is
  applied and unauthenticated access has been rechecked: before lockdown,
  a holder of a Kit URL can reach a sudo-capable terminal.

## SSH access (canonical: `script/devices`)

The node is registered as a standard dotfiles device (`DEVICE_HOODY` in
Infisical `/devices`, id `hoody`; schema:
`config/hoody/device.example.json` is the schema — populate a
copy with the real record and publish via
`script/hoody-node device register <node.json>`), so `bun
script/devices.ts sync` on a client generates `device-hoody` /
`rex-hoody` aliases with strict host-key checking against
`~/.ssh/devices_known_hosts`. Caveat: the computer's single
`ssh_public_key` slot holds the devices shared key, so `sync` on a client
whose device key is not the registered one still writes the alias but
fails the live SSH check and exits non-zero — on such clients (e.g. WSL)
use the Kit CLI path below instead. The registered key is the devices
shared key (`~/.ssh/id_ed25519_devices.pub`, fingerprint
`SHA256:ezqYr0QtogUx9Bs4g+rmhHxQ3Mn1QIQhPn7A9mXHp+A`); `devices check hoody`
verified OS/user/`/etc/machine-id` and the pinned host key end to end.

Device record: os `linux`, user `root`, host = `ssh_hostname`, port 22,
instanceId = node `/etc/machine-id`, session `hoody` (herdr session name).

Host-key trust note: the SSH endpoint is Hoody's per-server gateway, not a
node sshd (the container has no `/etc/ssh` host keys and no
`authorized_keys`; the gateway terminates SSH and executes inside the
slice). Hoody publishes no gateway host-key fingerprint, so the pinned
key is TOFU-verified only; it survived a `computers restart` unchanged
(2026-12-05). Treat first-connect trust as unverified against an
independent channel — the hostname embeds project+computer IDs and auth
requires the registered key, but a gateway-side key change would only be
caught by `devices check` failing.

## Proxy lockdown (default deny, verified 2026-12-06)

The proxy permission document replaces the whole project/computer rule set;
`If-Match` comes from a prior GET. Without it, anyone holding a Kit URL can
reach every service (verified: unauthenticated `terminal-0` exec returned
`200` with root-adjacent sudo-capable `user` shell).

The supported path is `script/hoody-node permissions check|apply`
(`--project` selects the project-scoped document; without it only the
computer document is reconciled — run both). Under the hood it is:

```bash
hoody computers proxy permissions set -c "$COMPUTER_ID" \
  --project "$PROJECT_ID" --if-match 'file:v<N>' \
  --groups @groups.json --permissions @permissions.json \
  --default deny --enable-proxy
```

`--groups`/`--permissions` accept a whole map as one JSON document via
`@file.json`. `file:v<N>` comes from a prior GET — always redact group
secrets first (`permissions get -o json | jq 'del(..|.secret?)'`); the
raw response prints them. `hoody-node` performs this whole flow without
disclosing secrets: it resolves `$env` markers into a 0600 temp file,
skips the write when converged, fails closed on ETag conflict, and
suppresses secret-bearing CLI output. The desired state is checked in under
`config/hoody/` (`groups.json` — JWT secret intentionally a
`{"$env": ...}` placeholder resolved at apply time — and
`permissions.json`); `script/hoody-node permissions check` diffs live vs.
repo (group secrets compared without disclosure) and `permissions apply`
converges idempotently: no API write when already converged, ETag-guarded
(`--if-match`), fails closed on conflict. Auth: first-party `hoody login`
session — scoped `hdy_` tokens get `INSUFFICIENT_PERMISSIONS` by design;
run both `permissions check` and `permissions apply` under
`infisical run --path /hoody -- ...` so `HOODY_PROXY_JWT_SECRET` is
injected into each process (`check` refuses to run without it while
`groups.json` contains a `$env` placeholder).

Live documents (2026-12-06): **both** the project-level and computer-level
documents are `default: deny` with a single credential group.

| Group | Type | Credential | Grants |
|---|---|---|---|
| `owner-jwt` | `jwt` HS256 | `Authorization: Bearer <jwt>`, secret in Infisical `/hoody/HOODY_PROXY_JWT_SECRET` | terminal [1,2], files, browser, display 1, exec, logs, http 3000-8100, agent |

`agent: true` is required in the grant list (added 2026-12-06): without it
the Hoody Agent Kit (`agent-1`) is denied even for owner groups, which
blocks `hoody agent * -c <id>` control calls.

`default: "deny"`, `enable_proxy: true` on both scopes. The project-level
document previously stayed `default: allow` with no groups — a fail-open
default that new computers/aliases would inherit; it was converged to the
same `owner-jwt`-only document on 2026-12-06.

### Removed groups (2026-12-06)

- `owner-ip` (`ip` type): an IP-allowlist grant is not a credential —
  anyone on the egress IP (or able to spoof/reroute to it) inherits full
  access, and it silently breaks on IP change. Removed from desired state
  and live document; `script/hoody-node` refuses to apply any `ip`-type
  group. `permissions check` FAILS while the live document still contains
  one.
- `owner-id` (`hoody-identity` type): evaluated extensively — the claim
  transport does not match the deployed edge (every presentation variant
  returned `403` while an HS256 `jwt` group with identical grants
  returned `200`, ruling out transport/header issues). The SDK exposes no
  `hoody-identity` auth variant and Hoody docs are soft-launch, so the
  group was inert. Removed rather than kept as dead configuration.

### Verified probes (real API paths, not HTML shells)

| Source | Credential | `GET /api/v1/files/etc/hostname` on `files-1` |
|---|---|---|
| node (internal egress) | none | `403` |
| node | valid HS256 JWT (`owner-jwt`) | `200` |
| node | signed identity claim | `403` |
| external client | none | `403` (default deny) |
| external client | valid HS256 JWT (`owner-jwt`) | `200` |

After removing `owner-ip`, the same probes were re-run: no-credential
requests from both the node and an external IP return `403`; only the
JWT credential returns `200`. Project/alias/new-computer inheritance is
fail-closed because the project document itself is `default: deny` with
no IP group — a new computer or proxy alias inherits deny until an
explicit credentialed group is granted.

Proxy logs (`hoody proxy logs list`) show the denials as
`Access denied by default policy` / `ACCESS_DENIED` from the backend.
Proxy **aliases are covered by the same document**: an alias URL answered
`403` without credentials and `200` with the JWT, with no alias-specific
config.

Unauthenticated probes before lockdown (all 200/410/302 open):
`terminal-0/1 200`, `files-1 200`, `browser-1 200`, `desktop-1 302`,
`curl-1 400`, `exec-1 404`, `agent-1 410`, `db-1 404`, `http-3000 502`.

## Resource guards (2 cores / 3 GiB / 20 GiB shared slice)

- No swap on the free slice: cap build parallelism (`cargo` defaults to
  nproc=2 — safe), avoid `--release` LTO-class jobs unattended.
- Disk: 20 GiB slice-wide. Reclaim with `cargo clean` per worktree;
  `~/.cache` on the node holds mise/bun caches — check with `gdu`/`du`.
- Process cap: 4096 tasks counted across the slice (threads included);
  thread-heavy workloads fail spawn with `EAGAIN` at the cap, no restart
  needed to recover once tasks exit.
- `script/hoody-node resources` reports live CPU/memory/disk/uptime over
  SSH against these budgets; `agent preflight`/`dispatch` refuse
  non-writable workspaces before an agent job starts (the failure mode
  that caused the first agent run to wander into privesc probing).

## Reproducibility map

Each piece maps to an existing implementation; no parallel mechanism was
added.

| Concern | Implementation |
|---|---|
| Operator CLI (`hoody`) | `npm:hoody-sdk` in this repo's `mise.toml` with explicit `allow_low_downloads` exception (below the 1000 weekly-download npm threshold); `mise install` in a dotfiles checkout provides `hoody` — verified on macOS arm64 and WSL2. The node's own `/usr/bin/hoody` is the platform-injected CLI (1.0.3), not ours to manage. |
| Node bootstrap | Existing dotfiles path: clone repo to `~/.dotfiles`, run `script/bootstrap` (links `home/` into `$HOME`, Infisical wrappers). Verified live: `/home/user/.gitconfig -> .dotfiles/home/.gitconfig`, `.config/*` links applied. |
| Device identity / SSH aliases | `script/devices.ts` + Infisical `/devices` (`DEVICE_HOODY`); `hoody-node device register` publishes schema-shaped records. |
| Proxy desired state | `config/hoody/` + `hoody-node permissions check\|apply` — run both scopes (`--project` for the project document, default for the computer document); ETag-guarded, converged-no-write, fail-closed. |
| Kit credential | `hoody-node token` / `exec` — HS256 JWT minted locally, secret via `HOODY_PROXY_JWT_SECRET` env only. |
| Agent dispatch safety | `hoody-node agent preflight\|dispatch` — writable-workspace gate bounded to `/home/<agent-user>` over SSH or Kit terminal; passthrough args cannot rebind cwd/computer. |
| Resource guard | No cgroup-level guard exists on the free slice and none was added. Observation maps to the existing `res` device utility (`script/res.ts` convergence) — not installed on the node since it is not a mise-managed device. Enforcement evidence: measured limits above + the preflight refusal gate + `hoody-node resources` reporting. Constraint proof is behavioral (agent job evidence, EAGAIN/task-cap notes), not a new monitoring mechanism. |

## Agent free routes on shared egress IPs (measured 2026-12-05)

- `ovhcloud` anonymous route: HTTP 429 on this shared egress IP; the
  retry-after value (~385 h) indicates the anonymous pool quota for the IP
  is exhausted, not a transient limit.
- `groq` route: OMP 19.4.x system prompt (~9,987 tokens) exceeds Groq's
  8,000 TPM for `gpt-oss-120b`; every request returns 413 regardless of
  retry timing. The route verifies only with OMP versions whose prompt fits
  the TPM budget.
- Infisical read on the node: `INFISICAL_TOKEN=<st.…>` + `--path /hoody`
  resolves folder-scoped secrets; process-scoped injection keeps the value
  out of argv, pane environment and disk.

## Post-restart re-verification

2026-12-06 (owner-jwt-only policy, computer `file:v13` / project
`file:v1`): after `hoody computers restart` (~100 s to `running`),
unauthenticated `files-1` → `403` from an external client, minted
`owner-jwt` → `200`, both permission documents still converged, strict
SSH host-key check passed and `/etc/machine-id` unchanged. Earlier
restart (2026-12-06, `file:v11`): permission document unchanged,
unauthenticated `files-1`/`agent-1` → `403` from the node, rotated
`owner-jwt` credential → `200`, agent's uncommitted diff in
`~/github-delivery-work` persisted.

## Node credential / exposure audit (2026-12-06)

Audited via SSH before and after lockdown: process environment contains
only platform-injected `HOODY_*` kit variables (incl. `HOODY_CLI_AI_KEY`,
the container's own agent AI credential — expected, not owner-placed);
no `HOODY_TOKEN`/`hdy_`/Infisical token in env, bash history (root and
user) contains no token material, no `.env`/token files under
`/root` or `/home/user` outside platform paths (`/hoody/secrets` is
`0700` and unreadable as `user`). `/home/user/.dotfiles` is the canonical
dotfiles clone with `home/` links applied (`.gitconfig`, `.config/*`).

## Hoody Agent free tier (verified 2026-12-06)

- `hoody agent whoami|version|sessions|jobs -c <id>` work from the Mac
  once `agent: true` is in the permission groups (see above).
- Wallet credits are `0.00`; the free allowance is the
  `hoody-ai/hoody-free` model, which runs without credits.
- `hoody agent headless start --prompt … --cwd <repo> -c <id>` returns a
  job id immediately; the run executes server-side on the computer and
  the result is fetched later via `hoody agent jobs get|result get` —
  disconnect-safe by design.
- Evidence run: job `4012ffde-059f-473a-9caf-d2b566b971d0`, session
  `c86663af-475e-41c0-abd6-e58eff2f1dbc`, 25.6 s, outcome `completed`.
  Task: github-delivery-work issue #8 (add `fib` + `--selftest` to
  `app/main.py`). Result: real diff touching only `app/main.py`;
  independently re-verified on the node (`selftest ok`, `ok`,
  `git status` = ` M app/main.py` only); agent left the change
  uncommitted. No residual task processes — only the standard kit
  daemons remain.
- Caution: the first attempt (job `89c3a7e7`, canceled via
  `hoody agent work stop --all`) spent ~15 min probing for local
  privilege-escalation paths (supervisor configs, root-run kit ports)
  because the cloned repo was root-owned and unwritable by the agent's
  `user` account. No escalation succeeded and `/hoody/secrets` stayed
  denied to `user`, but
  agent workspaces must be user-writable before dispatch.
- Dispatch safety is enforced by `script/hoody-node agent
  preflight|dispatch`: the workspace must be absolute, under
  `/home/user` (`HOODY_NODE_WORKSPACE_ROOT`), and writable by the agent
  user — checked over SSH or the Kit terminal (`--via kit`) before
  `agent headless start`. Passthrough args cannot rebind `--cwd`,
  `--config-dir`, or the computer id; `agent hoody` additionally pins
  `--model hoody-ai/hoody-free` and refuses model/workflow/billing
  switches before launch.

## WSL / Windows SSH path (verified 2026-12-06)

The computer accepts exactly one `ssh_public_key`; the Mac's devices key
currently holds the slot, so WSL cannot SSH directly — its own devices key
(`wsl-ubuntu-basic`) is rejected `publickey` (verified live). Key swap is
rejected: it breaks the Mac and violates the no-key-copying rule.

**Working path — authenticated bastion, no key copying:** the devices
mesh already cross-authorizes each device's `id_ed25519_devices` on the
other devices, so from WSL:

```bash
ssh -t device-mac ssh device-hoody        # interactive (pty for job control)
ssh device-mac ssh device-hoody <cmd>     # one-shot
```

Verified 2026-12-06 from `device-wsl` (Ubuntu 26.04 WSL2): the nested
command returned `hoody-54lpcq` from the node. The Mac holds the
hoody-registered key; WSL
only ever authenticates to the Mac with its own device key. Constraint:
requires the Mac online (bastion dependency). A `ProxyJump` alias does
NOT work — the hoody-leg auth would still come from WSL's unregistered
key.

CLI path verified 2026-12-06 from `device-wsl` (Ubuntu WSL2), fully
Mac-independent over Kit HTTPS + Infisical-injected secrets:

- `~/.dotfiles` checkout at this branch: `mise install` provides
  `hoody` 1.0.4; `infisical` 0.45.19 via pc-setup `mise.global.toml`.
- `infisical run --path /hoody -- script/hoody-node agent preflight
  /home/user/github-delivery-work --via kit`
  → writable (kit terminal 2); `/root` → REFUSED (kit exit 1; also
  outside the `/home/user` workspace root).
- `infisical run --path /hoody -- script/hoody-node exec -- hoody files
  stat -c <id> /etc/hostname` → `200`
  JSON stat over the `files-1` Kit URL with the minted `owner-jwt`.
- Agent job over the same path: `infisical run --path /hoody --
  script/hoody-node agent dispatch
  --cwd /home/user/github-delivery-work --via kit -- --prompt "…" -o json`
  → job `6e2dbb95-965d-4a75-8143-1a1fdd5ce65d`, `jobs get` →
  `outcome: completed`, result `PONG` (~2 s). Dispatch, status, and
  result fetch all ran on WSL with no Mac/bastion hop.
- Secrets fetched per-process from Infisical `/hoody`
  (`HOODY_PROXY_JWT_SECRET`, `HOODY_CLI_TOKEN`) and `/devices`
  (`DEVICE_HOODY`); nothing persisted on WSL.
- `permissions check\|apply` still requires a first-party `hoody login`
  session (scoped `hdy_` tokens get `INSUFFICIENT_PERMISSIONS` on the
  management API) — that remains a Mac/operator-machine operation; the
  day-to-day Kit/agent path does not need it.

## Herdr machine profile + `agent hoody` entry (#320, verified 2026-12-07)

Two distinct daily surfaces now exist; they are not interchangeable:

- **Interactive work** — Herdr remote machine. The node runs a non-root
  Herdr server as systemd unit `hoody-herdr.service`
  (`User=user`, `Restart=on-failure`,
  `herdr --session hoody server`, socket
  `/home/user/.config/herdr/sessions/hoody/herdr.sock`). SSH management
  lands as `root`; the session and all panes run as `user`. The unit is
  managed state: `config/devnodes/hoody/hoody-herdr.service` is the
  checked-in definition and `script/hoody-node service install`
  converges it over SSH — byte-compares the remote unit, rewrites +
  `daemon-reload` + `enable` + `restart` only on drift, and starts the
  unit if it is not active (verified live 2026-12-07: `unchanged`,
  `enabled`/`active`; `systemctl restart` recovered the socket and the
  managed-profile session while `hoody-daemon.service` stayed active).
  `devices sync` registers the machine like any other device
  (`DEVICE_HOODY.session = "hoody"` → managed profile
  `eac12154…` "Hoody dev node"); `devices herdr hoody` and
  `herdr --machine <profile>` reach the same session. Verified live:
  `api snapshot`, workspace create / list / close, `pane
  send-text`+`send-keys`+`read` executing `echo MANAGED_OK; hostname;
  id -un` → `user@hoody-54lpcq` / `user`, and a fresh snapshot after
  the ops (reconnect persistence).
- **Hoody headless jobs** — `agent hoody` (script/agent/hoody.ts). The
  job is owned server-side by the Hoody computer on the free model
  (`hoody-ai/hoody-free`); it is NOT a Herdr pane worker and NOT an
  agents.toml route. Commands: `dispatch --cwd <ws> [--fix] [--via
  ssh|kit] [--timeout-ms <ms>] --prompt <t>`, `status|result|cancel
  <job-id>`, `list`, `check [--json]`. All transport/preflight/id
  resolution/kit auth delegates to `script/hoody-node`; secrets
  self-wrap via `infisical run --path /hoody` when
  `HOODY_PROXY_JWT_SECRET` is not already injected, so daily use is a
  single command — including `check`, which self-wraps first and only
  falls back to the unwrapped classifier (reporting the failing layer)
  when no Infisical session exists.
  - **Free-tier pinning**: dispatch always passes `--model
    hoody-ai/hoody-free` explicitly; `--model`, `--workflow`,
    `--inputs`, `--agent-realm`, and passthrough equivalents are
    refused before launch — paid models and billing switches cannot be
    selected through this entry.
  - **Job records are device-local**: `~/.local/state/agent/hoody/`
    binds job id → cwd/via/model **and the computer id** resolved from
    `DEVICE_HOODY` at dispatch time. `status`/`result`/`cancel` refuse
    when the registry now resolves to a different computer, and records
    predating the binding are refused rather than guessed. There is no
    cross-device job-history sync — the shared object is the
    `DEVICE_HOODY` definition. On the node itself, select any job with
    the existing CLI: `hoody agent jobs get|delete|result get --id
    <job-id> -c <computer-id>`.
  - **Cancel is fail-closed**: only an explicit `pending|queued|running`
    status from `jobs get` permits `jobs delete`; finished, unknown, or
    unparseable states are refused (the API's delete also drops finished
    records — cancel never conflates the two).
  `check` reports `ready|not-installed|unauthenticated|unreachable|
  quota|error`.

`devices sync` now labels each device `unavailable` (transport/session)
vs `rejected` (identity/policy); an unreachable node never blocks or
disables other devices' registrations and sync still exits non-zero.

**WSL native Herdr — measured failure, documented alternative.** WSL has
`herdr` and the managed `device-hoody` alias, but `ssh device-hoody`
fails `Permission denied (publickey)` (verified 2026-12-07): the
computer's single `ssh_public_key` slot holds the Mac's devices key and
key duplication/ProxyJump end-to-end auth are prohibited. Herdr machine
profiles are SSH-only, so a native remote Herdr session from WSL cannot
be established without violating those constraints — it is not claimed.
The required Mac-independent path is the existing agent entry:
`agent hoody dispatch|status|result|cancel` over Kit HTTPS (verified
from `device-wsl` 2026-12-07: dispatch → job `a17529ce…`, status
`completed`, result `PONG2`, running-job cancel → `{"canceled":true}`),
or `agent hoody`/`hoody-node` commands inside any Herdr pane on WSL.

## Reboot persistence (2026-12-05 measured)

A `computers restart` returned the computer to `running` within ~2 min;
`/home/user/persist-marker.txt` survived with identical contents, strict
SSH host-key checking passed unchanged against the pinned key (no host-key
rotation on reboot).

## Incident notes

- 2026-12-05: `HOODY_CLI_TOKEN` value was transiently printed to a session
  transcript (secret hygiene violation; exposure limited to the session
  transcript — rotated regardless).
  Resolved 2026-12-06: old scoped tokens deleted, new scoped token
  `dotfiles-cli-mac-3` (`hdy_…`, vault/event access only, no expiry)
  stored in Infisical `/hoody/HOODY_CLI_TOKEN` and verified; the exposed
  value is invalid.
- 2026-12-06: `HOODY_PROXY_JWT_SECRET` was returned in plaintext by
  `proxy permissions get` and landed in a session transcript. Resolved:
  secret rotated in Infisical `/hoody` and in the `owner-jwt` group
  (permission doc `file:v11`); verified old-secret JWT → `403`,
  new-secret JWT → `200` from the node after edge propagation (~2 min).
  Note: `permissions get -o json` prints group secrets — pipe through
  `jq 'del(..|.secret?)'` when the value is not needed.
