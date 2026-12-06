# Hoody cloud dev node

Runbook for the Hoody Free Computer used as an independent persistent Linux
dev node (dotfiles #303). Free-tier facts verified 2026-12-05 against the
live platform; CLI/SSH/agent paths verified end to end, proxy lockdown and
post-restart checks verified 2026-12-06.

## Verified platform facts (2026-12-05)

| Item | Value |
|---|---|
| Server | `wind-pike-3a7-ca` (Beauharnois, Canada), free slice, shared |
| Computers on slice | 1 (`default`, id `2207406b5bb95c21e1318d1c`), Debian 13, x86_64 |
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
Infisical `/devices`, id `hoody`; canonical record:
`config/devnodes/hoody/device.json`, republish with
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
`config/devnodes/hoody/` (`groups.json` — JWT secret intentionally empty —
`permissions.json`); `script/hoody-node permissions check` diffs live vs.
repo and `permissions apply` re-applies it idempotently (auth: first-party
`hoody login` session — scoped `hdy_` tokens get `INSUFFICIENT_PERMISSIONS`
by design; run under `infisical run --path /hoody` for the JWT secret).
Live document (`file:v12`, 2026-12-06):

| Group | Type | Credential | Grants |
|---|---|---|---|
| `owner-ip` | `ip` | client IP `27.83.76.30/32` (home egress) | terminal [1,2], files, browser, display 1, exec, logs, agent, http 3000-8100 |
| `owner-id` | `hoody-identity` | signed identity claim, `audience=dotfiles-hoody-node`, `allow_types=[user]`, `users=[06688697780a479c385315ef]` | same |
| `owner-jwt` | `jwt` HS256 | `Authorization: Bearer <jwt>`, secret in Infisical `/hoody/HOODY_PROXY_JWT_SECRET` | same |

`agent: true` was added 2026-12-06 (file:v10): without it the Hoody Agent
Kit (`agent-1`, program name `agent`) is denied even for owner groups,
which blocked `hoody agent * -c <id>` control calls.

`default: "deny"`, `enable_proxy: true`. Project-level document stays
`default: allow` with no groups; the computer document overrides it.

### Verified probes (real API paths, not HTML shells)

| Source | Credential | `GET /api/v1/files/etc/hostname` on `files-1` |
|---|---|---|
| node (`10.10.0.46` internal egress) | none | `403` |
| node | valid HS256 JWT (`owner-jwt`) | `200` → `hoody-54lpcq` |
| node | signed identity claim (`X-Hoody-Identity-Claim`) | `403` |
| Mac (`27.83.76.30`) | none (`owner-ip`) | `200` |
| Mac | none, `owner-ip` temporarily pointed at TEST-NET | `403` (default deny confirmed) |

Proxy logs (`hoody proxy logs list`) show the denials as
`Access denied by default policy` / `ACCESS_DENIED` from the backend.
Proxy **aliases are covered by the same document**: an alias URL answered
`403` from the node and `200` from the owner IP without any alias-specific
config.

### `hoody-identity` group: configured but non-functional (2026-12-06)

The documented presentation is `X-Hoody-Identity-Claim:
<kid>.<payload_b64>.<signature_hex>` (docs: proxy permissions reference,
`sources` default `["header:X-Hoody-Identity-Claim"]`). Verified the claim
itself is well-formed: ED25519 signature validates against
`GET /api/v1/meta/public-key` (`kid=v1`), payload `aud`, `sub`, `type=user`,
`claim_type=identity` all match the group. Tried and all `403`:

- every `header:X-Hoody-Identity-<name>` source (7 names), on kit URL and on
  a proxy alias URL, from node and from an external IP with `owner-ip`
  neutralized;
- value formats: 3-part bundle, 2-part `payload_b64.signature_hex`,
  `Bearer ` prefix, JSON bundle, base64url(JSON bundle);
- minimal group (no `users`/`allow_types`/`sources`), URL-shaped audiences
  (kit hostname, alias hostname), 24 h claims (clock skew ruled out);
- control: an HS256 `jwt` group with the same grants returns `200` from the
  node, so header-based auth transport works.

The SDK (`hoody-sdk@1.0.4`) has no `hoody-identity` `ProxyAuth` variant
(only `jwt`/`password`/`token`/`computerClaim`/`ip`), and Hoody docs are
marked soft-launch. Conclusion: claim presentation does not match the
deployed edge — treat `owner-id` as inert until Hoody confirms the transport;
`owner-jwt` is the working portable credential. `owner-id` keeps
`users`/`allow_types` set so that when it starts matching, only this account
passes.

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

CLI path also ready: `hoody-sdk@1.0.4` installed on WSL via
`mise exec node@26 -- npm i -g hoody-sdk`; auth via Infisical
`/hoody/HOODY_CLI_TOKEN` injection per the Authentication section
(`infisical` CLI not yet installed on WSL — pc-setup scope).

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
