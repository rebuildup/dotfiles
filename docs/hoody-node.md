# Hoody cloud dev node

Runbook for the Hoody Free Computer used as an independent persistent Linux
dev node (dotfiles #303). Free-tier facts verified 2026-12-05 against the
live platform; CLI/SSH/agent paths verified end to end, proxy lockdown,
credentialed Kit path, and post-restart checks verified 2026-12-06.

Environment identifiers (project id, computer id, SSH hostname, server
name) are **not** committed. They live only in the Infisical `/devices`
record `DEVICE_HOODY`; `config/devnodes/hoody/device.example.json` is the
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

## CLI install (official channel)

```bash
# Any machine (macOS, Linux, WSL): npm global of the official package
mise exec node@26 -- npm install -g hoody-sdk@latest   # provides `hoody`
```

`mise use -g npm:hoody-sdk` fails the default npm supply-chain policy
(<1000 weekly downloads); the plain `npm install -g` under mise's node is
the working official path. Verified: hoody-sdk 1.0.4 on macOS arm64 and
WSL2 (node 26.14.0).

## Authentication

- Humans: `hoody login` (first-party session, config under `~/.hoody/`).
- Automation: `HOODY_TOKEN=<scoped hdy_ token>` env only; tokens are
  created with least scope (no financial, no token-issuance rights).
- On headless hosts the Hoody token itself is fetched from Infisical
  (`/hoody/HOODY_CLI_TOKEN`) and injected per process — never stored in
  plaintext on the node.

## SSH access (canonical: `script/devices`)

The node is registered as a standard dotfiles device (`DEVICE_HOODY` in
Infisical `/devices`, id `hoody`; schema:
`config/devnodes/hoody/device.example.json`, republish with
`script/hoody-node device register`), so `bun script/devices.ts sync` on
any client generates `device-hoody` / `rex-hoody` aliases with strict
host-key checking against `~/.ssh/devices_known_hosts`. The computer's single
`ssh_public_key` slot holds the devices shared key
(`~/.ssh/id_ed25519_devices.pub`, fingerprint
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

```bash
hoody computers proxy permissions set -c "$COMPUTER_ID" \
  --project "$PROJECT_ID" --if-match 'file:v<N>' \
  --groups @groups.json --permissions @permissions.json \
  --default deny --enable-proxy
```

`--groups`/`--permissions` accept a whole map as one JSON document via
`@file.json`. The desired state is checked in under
`config/devnodes/hoody/` (`groups.json` — JWT secret intentionally a
`{"$env": ...}` placeholder resolved at apply time — and
`permissions.json`); `script/hoody-node permissions check` diffs live vs.
repo (group secrets compared without disclosure) and `permissions apply`
converges idempotently: no API write when already converged, ETag-guarded
(`--if-match`), fails closed on conflict. Auth: first-party `hoody login`
session — scoped `hdy_` tokens get `INSUFFICIENT_PERMISSIONS` by design;
run under `infisical run --path /hoody` so `HOODY_PROXY_JWT_SECRET` is
injected into the apply process only.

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
| Operator CLI (`hoody`) | Official `hoody-sdk` npm package under mise node (`mise exec node@26 -- npm i -g hoody-sdk`), verified on macOS arm64 and WSL2. Deliberately not in pc-setup `mise.global.toml`: single-node tool, installed on demand per this runbook. The node's own `/usr/bin/hoody` is the platform-injected CLI (1.0.3), not ours to manage. |
| Node bootstrap | Existing dotfiles path: clone repo to `~/.dotfiles`, run `script/bootstrap` (links `home/` into `$HOME`, Infisical wrappers). Verified live: `/home/user/.gitconfig -> .dotfiles/home/.gitconfig`, `.config/*` links applied. |
| Device identity / SSH aliases | `script/devices.ts` + Infisical `/devices` (`DEVICE_HOODY`); `hoody-node device register` publishes schema-shaped records. |
| Proxy desired state | `config/devnodes/hoody/` + `hoody-node permissions check|apply` (ETag-guarded, converged-no-write, fail-closed). |
| Kit credential | `hoody-node token` / `exec` — HS256 JWT minted locally, secret via `HOODY_PROXY_JWT_SECRET` env only. |
| Agent dispatch safety | `hoody-node agent preflight|dispatch` — writable-workspace gate over SSH or Kit terminal. |
| Resource guard | `hoody-node resources` + the limits table above; enforcement is the preflight gate, limits are operational guidance (no cgroup-level guard exists on the free slice). |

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

## Post-restart re-verification (2026-12-06)

After `hoody computers restart` (~90 s to `running`): permission document
unchanged (`file:v11`, `default: deny`), unauthenticated `files-1`/`agent-1`
→ `403` from the node, rotated `owner-jwt` credential → `200`, SSH host
key unchanged (strict check passed), `/etc/machine-id` unchanged, and the
agent's uncommitted diff in `~/github-delivery-work` persisted.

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
  `user` account. Nothing was exposed (`/hoody/secrets` denied), but
  agent workspaces must be user-writable before dispatch.

## WSL / Windows SSH path (verified 2026-12-06)

The computer accepts exactly one `ssh_public_key`; the Mac's devices key
currently holds the slot, so WSL cannot SSH directly — its own devices key
(`wsl-ubuntu-basic`) is rejected `publickey` (verified live). Key swap is
rejected: it breaks the Mac and violates the no-key-copying rule.

**Working path — authenticated bastion, no key copying:** the devices
mesh already cross-authorizes each device's `id_ed25519_devices` on the
other devices, so from WSL:

```bash
ssh device-mac ssh device-hoody        # interactive
ssh device-mac ssh device-hoody <cmd>  # one-shot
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

- `hoody-sdk@1.0.4` via `mise exec node@26 -- npm i -g hoody-sdk`;
  `infisical` 0.45.19 via pc-setup `mise.global.toml`.
- `hoody-node agent preflight /home/user/github-delivery-work --via kit`
  → writable (kit terminal 2); `/root` → REFUSED (kit exit 1).
- `hoody-node exec -- hoody files stat -c <id> /etc/hostname` → `200`
  JSON stat over the `files-1` Kit URL with the minted `owner-jwt`.
- Secrets fetched per-process from Infisical `/hoody`
  (`HOODY_PROXY_JWT_SECRET`, `HOODY_CLI_TOKEN`) and `/devices`
  (`DEVICE_HOODY`); nothing persisted on WSL.
- `permissions check|apply` still requires a first-party `hoody login`
  session (scoped `hdy_` tokens get `INSUFFICIENT_PERMISSIONS` on the
  management API) — that remains a Mac/operator-machine operation; the
  day-to-day Kit/agent path does not need it.

## Reboot persistence (2026-12-05 measured)

A `computers restart` returned the computer to `running` within ~2 min;
`/home/user/persist-marker.txt` survived with identical contents, strict
SSH host-key checking passed unchanged against the pinned key (no host-key
rotation on reboot).

## Incident notes

- 2026-12-05: `HOODY_CLI_TOKEN` value was transiently printed to a session
  transcript (secret hygiene violation, no third-party exposure).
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
