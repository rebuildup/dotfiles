# Hoody cloud dev node

Runbook for the Hoody Free Computer used as an independent persistent Linux
dev node (dotfiles #303). Free-tier facts verified 2026-12-05 against the
live platform; CLI/SSH paths verified end to end.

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

## SSH alias (device-local, strict host key checking)

`~/.local/state/dotfiles/devnodes/hoody/ssh_config`:

```
Host devnode-hoody
  HostName {projectId}-{computerId}-ssh.{serverName}.computers.hoody.com
  User root
  IdentityFile ~/.ssh/id_ed25519_hoody
  IdentitiesOnly yes
  UserKnownHostsFile /Users/rebui/.local/state/dotfiles/devnodes/hoody/known_hosts
  GlobalKnownHostsFile none
  StrictHostKeyChecking yes
  ForwardAgent no
  ClearAllForwardings yes
```

Pin the host key once with `ssh-keyscan -t ed25519` before first connect.

## Proxy lockdown (default deny)

The proxy permission document replaces the whole project/computer rule set;
`If-Match` comes from a prior GET. Without it, anyone holding a Kit URL can
reach every service (verified: unauthenticated `terminal-0` exec returned
`200` with root-adjacent sudo-capable `user` shell).

```bash
hoody computers proxy permissions set -c "$COMPUTER_ID" \
  --if-match 'file:v<N>' \
  --groups '{"owner": {"type": "hoody-identity"}}' \
  --permissions '{"owner": {…per-program grants…}}' \
  --default deny
```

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

## Reboot persistence (2026-12-05 measured)

A `computers restart` returned the computer to `running` within ~2 min;
`/home/user/persist-marker.txt` survived with identical contents, strict
SSH host-key checking passed unchanged against the pinned key (no host-key
rotation on reboot).

## Incident notes

- 2026-12-05: `HOODY_CLI_TOKEN` value was transiently printed to a session
  transcript (secret hygiene violation, no third-party exposure). Rotation
  of the scoped token is required and tracked with the #303 acceptance.
