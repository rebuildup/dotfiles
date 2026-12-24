import {expect, test} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {createHmac} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const SCRIPT = join(import.meta.dir, 'hoody-node');
const SENTINEL = 'S3NT1NEL-jwt-secret-0123456789abcdef';
const PERMS = {
  'owner-jwt': {
    terminal: [1, 2], files: true, browser: true, display: 1,
    exec: true, logs: true, http: '3000-8100', agent: true,
  },
};
const JWT_GROUP = {
  type: 'jwt', algorithm: 'HS256',
  sources: ['header:Authorization'], secret: SENTINEL, id: 'grp_server_owned',
};

// Remote agent home, mirroring script/hoody-node's WORKSPACE_ROOT default
// (/home/$AGENT_USER with AGENT_USER=user).
const AGENT_USER = 'user';
const AGENT_HOME = `/home/${AGENT_USER}`;

function liveDoc(groups: Record<string, unknown> = {'owner-jwt': JWT_GROUP}, permissions: unknown = PERMS) {
  return {
    etag: 'file:v7', file_version: 7, schema_version: 1,
    default: 'deny', enable_proxy: true, groups, permissions,
  };
}

function setup(live: unknown, post?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'hoody-node-test-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'live-doc.json'), JSON.stringify(live));
  if (post !== undefined) writeFileSync(join(dir, 'post-doc.json'), JSON.stringify(post));
  writeFileSync(join(bin, 'hoody'), `#!/usr/bin/env bash
set -u
echo "hoody $*" >> "$STUB_DIR/argv.log"
if [[ "$*" == *"permissions get"* ]]; then
  [[ "\${STUB_GET_FAIL:-}" == 1 ]] && { echo "S3NT1NEL-leak-marker" >&2; exit 1; }
  [[ "\${STUB_GET_STDERR_LEAK:-}" == 1 ]] && echo "S3NT1NEL-leak-marker" >&2
  cat "$STUB_DIR/live-doc.json"; exit 0
fi
if [[ "$*" == *"permissions set"* ]]; then
  echo "set" >> "$STUB_DIR/set-calls.log"
  [[ "\${STUB_SET_STDOUT_LEAK:-}" == 1 ]] && echo "S3NT1NEL-leak-marker"
  [[ "\${STUB_SET_STDERR_LEAK:-}" == 1 ]] && echo "S3NT1NEL-leak-marker" >&2
  prev=""
  for a in "$@"; do
    if [[ "$prev" == "--groups" && "$a" == @* ]]; then cp "\${a#@}" "$STUB_DIR/captured-groups.json"; fi
    if [[ "$prev" == "--permissions" && "$a" == @* ]]; then cp "\${a#@}" "$STUB_DIR/captured-permissions.json"; fi
    prev="$a"
  done
  [[ -f "$STUB_DIR/post-doc.json" ]] && cp "$STUB_DIR/post-doc.json" "$STUB_DIR/live-doc.json"
  exit "\${SET_EXIT:-0}"
fi
if [[ "$*" == *"terminal commands run"* ]]; then
  cmd=""
  prev=""
  for a in "$@"; do
    if [[ "$prev" == "--command" ]]; then cmd="$a"; fi
    prev="$a"
  done
  if [[ "$cmd" == *realpath* ]]; then
    if [[ -n "\${KIT_RWS:-}" ]]; then
      rws="\$KIT_RWS"; rroot="\${KIT_RROOT:-${AGENT_HOME}}"
    else
      paths="$(printf '%s' "$cmd" | grep -o "'[^']*'" | tr -d "'")"
      rws="$(printf '%s\n' "$paths" | sed -n '1p')"
      rroot="$(printf '%s\n' "$paths" | sed -n '2p')"
    fi
    jq -n --argjson rc "\${KIT_REALPATH_RC:-0}" \
      --arg out "$rws"$'\n'"$rroot"$'\n' '{exit_code: $rc, stdout: $out}'
  elif [[ "$cmd" == *chown* ]]; then
    echo "{\\"exit_code\\": \${CHOWN_RC:-0}}"
  else
    echo "{\\"exit_code\\": \${KIT_RC:-0}}"
  fi
  exit 0
fi
exit 0
`);
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env bash
echo "ssh $*" >> "$STUB_DIR/argv.log"
if [[ "$*" == *"cat /etc/systemd/system/herdr.service 2>/dev/null"* ]]; then
  printf '%s' "\${STUB_UNIT:-}"
  exit 0
fi
if [[ "$*" == *"cat > /etc/systemd/system/herdr.service.new"* ]]; then
  cat > "$STUB_DIR/installed-unit"
  exit 0
fi
if [[ "$*" == *"is-enabled"* && "$*" == *"is-active"* ]]; then
  printf '%s\n%s\n' "\${STUB_ENABLED:-enabled}" "\${STUB_ACTIVE:-active}"
  exit 0
fi
if [[ "$*" == *"systemctl cat hoody-herdr.service"* ]]; then
  [[ -n "\${STUB_LEGACY:-}" ]] && exit 0
  exit 1
fi
if [[ "$*" == *is-active* ]]; then
  echo "\${STUB_ACTIVE:-active}"
  exit 0
fi
if [[ "$*" == *realpath* ]]; then
  if [[ -n "\${SSH_RWS:-}" ]]; then
    printf '%s\n%s\n' "$SSH_RWS" "\${SSH_RROOT:-${AGENT_HOME}}"
  else
    printf '%s' "$*" | grep -o "'[^']*'" | tr -d "'" | head -2
  fi
fi
exit "\${SSH_EXIT:-0}"
`);
  writeFileSync(join(bin, 'env'), `#!/usr/bin/env bash
echo "env $*" >> "$STUB_DIR/argv.log"
exec /usr/bin/env "$@"
`);
  writeFileSync(join(bin, 'infisical'), `#!/usr/bin/env bash
echo "infisical $*" >> "$STUB_DIR/argv.log"
printf '%s\\n' "$STUB_DEVICE_JSON"
`);
  chmodSync(join(bin, 'hoody'), 0o755);
  chmodSync(join(bin, 'ssh'), 0o755);
  chmodSync(join(bin, 'env'), 0o755);
  chmodSync(join(bin, 'infisical'), 0o755);
  return {dir, cleanup: () => rmSync(dir, {recursive: true, force: true})};
}

function run(args: string[], env: Record<string, string | null> = {}, stubDir: string) {
  const merged: Record<string, string> = {
    ...process.env as Record<string, string>,
    PATH: `${join(stubDir, 'bin')}:${process.env.PATH}`,
    STUB_DIR: stubDir,
    TMPDIR: stubDir,
    HOODY_PROXY_JWT_SECRET: SENTINEL,
    HOODY_NODE_PROJECT_ID: 'a'.repeat(24),
    HOODY_NODE_COMPUTER_ID: 'b'.repeat(24),
    ...Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== null)),
  } as Record<string, string>;
  for (const [k, v] of Object.entries(env)) {
    if (v === null) delete merged[k];
  }
  return spawnSync('bash', [SCRIPT, ...args], {encoding: 'utf8', env: merged});
}

test('check passes on converged doc and fails on drift without disclosing secrets', () => {
  const s = setup(liveDoc());
  try {
    const ok = run(['permissions', 'check'], {}, s.dir);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('converged');

    const drift = setup(liveDoc({
      'owner-jwt': JWT_GROUP,
      'owner-ip': {type: 'ip', range: '203.0.113.9/32'},
    }));
    try {
      const bad = run(['permissions', 'check'], {}, drift.dir);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain('owner-ip');
      expect(bad.stderr + bad.stdout).not.toContain(SENTINEL);
    } finally { drift.cleanup(); }

    const badSecret = setup(liveDoc({
      'owner-jwt': {...JWT_GROUP, secret: 'wrong-secret-value-0000000000000000'},
    }));
    try {
      const r = run(['permissions', 'check'], {}, badSecret.dir);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('owner-jwt');
      expect(r.stderr + r.stdout).not.toContain('wrong-secret-value');
    } finally { badSecret.cleanup(); }
  } finally { s.cleanup(); }
});

test('apply writes exactly once on drift and never when converged', () => {
  const converged = liveDoc();
  const s = setup(converged, converged);
  try {
    const r = run(['permissions', 'apply'], {}, s.dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('no write');
    expect(existsSync(join(s.dir, 'set-calls.log'))).toBe(false);
  } finally { s.cleanup(); }

  const driftedDoc = {etag: 'file:v6', file_version: 6, default: 'allow', enable_proxy: true, groups: {}, permissions: {}};
  const s2 = setup(driftedDoc, liveDoc());
  try {
    const r = run(['permissions', 'apply'], {}, s2.dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('applied and verified');
    const setCalls = readFileSync(join(s2.dir, 'set-calls.log'), 'utf8').trim().split('\n');
    expect(setCalls.length).toBe(1);
    const argvLog = readFileSync(join(s2.dir, 'argv.log'), 'utf8');
    expect(argvLog).not.toContain(SENTINEL);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
    const captured = readFileSync(join(s2.dir, 'captured-groups.json'), 'utf8');
    expect(captured).toContain(SENTINEL);
    const leftovers = readdirSync(s2.dir).filter(f => f.startsWith('hoody-groups.'));
    expect(leftovers).toEqual([]);
  } finally { s2.cleanup(); }
});

test('apply fails closed on set failure and on ip-type desired groups', () => {
  const driftedDoc = {etag: 'file:v6', file_version: 6, default: 'allow', enable_proxy: true, groups: {}, permissions: {}};
  const s = setup(driftedDoc, liveDoc());
  const ipDir = mkdtempSync(join(tmpdir(), 'hoody-node-ip-'));
  try {
    const r = run(['permissions', 'apply'], {SET_EXIT: '1'}, s.dir);
    expect(r.status).not.toBe(0);
    expect(readdirSync(s.dir).filter(f => f.startsWith('hoody-groups.'))).toEqual([]);

    mkdirSync(join(ipDir, 'cfg'));
    writeFileSync(join(ipDir, 'cfg', 'groups.json'), JSON.stringify({
      'owner-ip': {type: 'ip', range: '203.0.113.9/32'},
      'owner-jwt': {type: 'jwt', algorithm: 'HS256', sources: ['header:Authorization'], secret: {'$env': 'HOODY_PROXY_JWT_SECRET'}},
    }));
    writeFileSync(join(ipDir, 'cfg', 'permissions.json'), JSON.stringify(PERMS));
    const r2 = run(['permissions', 'apply'], {HOODY_NODE_DIR: join(ipDir, 'cfg')}, s.dir);
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain('ip-type');
  } finally {
    s.cleanup();
    rmSync(ipDir, {recursive: true, force: true});
  }
});

test('token mints a verifiable HS256 JWT without echoing the secret', () => {
  const s = setup(liveDoc());
  try {
    const r = run(['token', '60'], {}, s.dir);
    expect(r.status).toBe(0);
    const [h, p, sig] = r.stdout.trim().split('.');
    expect(h && p && sig).toBeTruthy();
    const expected = createHmac('sha256', SENTINEL).update(`${h}.${p}`).digest('base64url');
    expect(sig).toBe(expected);
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(payload.exp - payload.iat).toBe(60);
    expect(r.stdout).not.toContain(SENTINEL);
    expect(r.stderr).not.toContain(SENTINEL);
  } finally { s.cleanup(); }
});

test('agent preflight refuses unwritable workspaces and accepts writable ones', () => {
  const s = setup(liveDoc());
  try {
    const ok = run(['agent', 'preflight', AGENT_HOME + '/work'], {SSH_EXIT: '0'}, s.dir);
    expect(ok.status).toBe(0);
    const bad = run(['agent', 'preflight', '/root'], {SSH_EXIT: '1'}, s.dir);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('REFUSING');
    const rel = run(['agent', 'preflight', 'rel/path'], {}, s.dir);
    expect(rel.status).toBe(1);
  } finally { s.cleanup(); }
});

test('resolve_ids derives project/computer ids from the device record host', () => {
  const s = setup(liveDoc());
  try {
    const device = JSON.stringify({
      id: 'hoody',
      host: `${'a'.repeat(24)}-${'b'.repeat(24)}-ssh.test.computers.hoody.com`,
    });
    const r = run(['permissions', 'check'], {
      HOODY_NODE_DEVICE_JSON: device,
      HOODY_NODE_PROJECT_ID: null,
      HOODY_NODE_COMPUTER_ID: null,
    }, s.dir);
    expect(r.status).toBe(0);
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain(`-c ${'b'.repeat(24)}`);
  } finally { s.cleanup(); }
});

test('ids prints the resolved project/computer pair for agent hoody', () => {
  const s = setup(liveDoc());
  try {
    const device = JSON.stringify({
      id: 'hoody',
      host: `${'a'.repeat(24)}-${'b'.repeat(24)}-ssh.test.computers.hoody.com`,
    });
    const r = run(['ids'], {
      HOODY_NODE_DEVICE_JSON: device,
      HOODY_NODE_PROJECT_ID: null,
      HOODY_NODE_COMPUTER_ID: null,
    }, s.dir);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`${'a'.repeat(24)} ${'b'.repeat(24)}`);
  } finally { s.cleanup(); }
});

test('secret-bearing hoody output never reaches script stdout/stderr', () => {
  const driftedDoc = {etag: 'file:v6', file_version: 6, default: 'allow', enable_proxy: true, groups: {}, permissions: {}};
  const s = setup(driftedDoc, liveDoc());
  try {
    // GET leaks on stderr (success path) — must be captured, not forwarded.
    const checkLeak = run(['permissions', 'check'], {STUB_GET_STDERR_LEAK: '1'}, s.dir);
    expect(checkLeak.stderr + checkLeak.stdout).not.toContain('S3NT1NEL');

    // SET leaks on both streams — apply must suppress them entirely.
    const setLeak = run(['permissions', 'apply'], {
      STUB_SET_STDOUT_LEAK: '1', STUB_SET_STDERR_LEAK: '1',
    }, s.dir);
    expect(setLeak.status).toBe(0);
    expect(setLeak.stdout + setLeak.stderr).not.toContain('S3NT1NEL');

    // GET hard-fails with a secret-bearing stderr — sanitized failure only.
    const getFail = run(['permissions', 'check'], {STUB_GET_FAIL: '1'}, s.dir);
    expect(getFail.status).not.toBe(0);
    expect(getFail.stderr).toContain('raw output suppressed');
    expect(getFail.stderr + getFail.stdout).not.toContain('S3NT1NEL');

    // SET fails with secret-bearing streams — same boundary.
    const s2 = setup(driftedDoc, liveDoc());
    try {
      const setFail = run(['permissions', 'apply'], {
        STUB_SET_STDOUT_LEAK: '1', STUB_SET_STDERR_LEAK: '1', SET_EXIT: '1',
      }, s2.dir);
      expect(setFail.status).not.toBe(0);
      expect(setFail.stderr).toContain('raw output suppressed');
      expect(setFail.stderr + setFail.stdout).not.toContain('S3NT1NEL');
    } finally { s2.cleanup(); }

    // HOODY_NODE_DEBUG=1 must NOT reopen the raw-output path: captured
    // stderr stays suppressed on both get and set failures.
    const dbgGet = run(['permissions', 'check'], {
      STUB_GET_FAIL: '1', HOODY_NODE_DEBUG: '1',
    }, s.dir);
    expect(dbgGet.status).not.toBe(0);
    expect(dbgGet.stderr + dbgGet.stdout).not.toContain('S3NT1NEL');
    const s3 = setup(driftedDoc, liveDoc());
    try {
      const dbgSet = run(['permissions', 'apply'], {
        STUB_SET_STDOUT_LEAK: '1', STUB_SET_STDERR_LEAK: '1', SET_EXIT: '1',
        HOODY_NODE_DEBUG: '1',
      }, s3.dir);
      expect(dbgSet.status).not.toBe(0);
      expect(dbgSet.stderr + dbgSet.stdout).not.toContain('S3NT1NEL');
    } finally { s3.cleanup(); }
  } finally { s.cleanup(); }
});

test('kit exec passes credentials via environment only, never argv', () => {
  const s = setup(liveDoc());
  try {
    const r = run(['agent', 'preflight', AGENT_HOME + '/work', '--via', 'kit'], {}, s.dir);
    expect(r.status).toBe(0);
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    // No `env VAR=secret cmd` style invocation may appear in any argv.
    expect(argv).not.toContain('HOODY_KIT_TOKEN=');
    expect(argv).not.toContain('HOODY_KIT_AUTH=');
    expect(argv).not.toContain('S3NT1NEL');
    expect(argv).toContain('terminal commands run');
  } finally { s.cleanup(); }
});

test('kit --fix honors the remote chown exit_code', () => {
  const s = setup(liveDoc());
  try {
    const r = run(['agent', 'preflight', AGENT_HOME + '/work', '--fix', '--via', 'kit'],
      {CHOWN_RC: '1', KIT_RC: '0'}, s.dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('failed to chown');
  } finally { s.cleanup(); }
});

test('agent preflight is bounded to the agent workspace root', () => {
  const s = setup(liveDoc());
  try {
    const outside = run(['agent', 'preflight', '/tmp/elsewhere'], {SSH_EXIT: '0'}, s.dir);
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain('must be under');
    const lookalike = run(['agent', 'preflight', AGENT_HOME + '-evil/x'], {SSH_EXIT: '0'}, s.dir);
    expect(lookalike.status).toBe(1);
    const custom = run(['agent', 'preflight', '/srv/ws'], {
      SSH_EXIT: '0', HOODY_NODE_WORKSPACE_ROOT: '/srv',
    }, s.dir);
    expect(custom.status).toBe(0);
  } finally { s.cleanup(); }
});

test('agent dispatch rejects passthrough target overrides before dispatching', () => {
  const s = setup(liveDoc());
  try {
    for (const override of ['--cwd', '--cwd=/root', '-c', '-cOTHER', '-c=xyz', '--config-dir=/tmp/x']) {
      const r = run(['agent', 'dispatch', '--cwd', AGENT_HOME + '/work', '--via', 'kit',
        '--', '--prompt', 'task', override, '/root'], {}, s.dir);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('refusing passthrough');
    }
    const argvPath = join(s.dir, 'argv.log');
    if (existsSync(argvPath)) {
      expect(readFileSync(argvPath, 'utf8')).not.toContain('headless start');
    }
    // A clean passthrough still dispatches with the checked cwd first.
    const ok = run(['agent', 'dispatch', '--cwd', AGENT_HOME + '/work', '--via', 'kit',
      '--', '--prompt', 'task', '-o', 'json'], {}, s.dir);
    expect(ok.status).toBe(0);
    const argv = readFileSync(argvPath, 'utf8');
    expect(argv).toContain('agent headless start');
    expect(argv.indexOf('--cwd ' + AGENT_HOME + '/work')).toBeLessThan(argv.indexOf('--prompt'));
  } finally { s.cleanup(); }
});

test('preflight canonicalizes remote paths and refuses escapes', () => {
  const s = setup(liveDoc());
  try {
    // Lexically under the root but resolves outside via `..` or a symlink.
    const dotdot = run(['agent', 'preflight', AGENT_HOME + '/../../etc', '--via', 'ssh'],
      {SSH_EXIT: '0', SSH_RWS: '/etc', SSH_RROOT: AGENT_HOME}, s.dir);
    expect(dotdot.status).toBe(1);
    expect(dotdot.stderr).toContain('escapes root');
    const link = run(['agent', 'preflight', AGENT_HOME + '/link', '--via', 'kit'],
      {KIT_RWS: '/etc', KIT_RROOT: AGENT_HOME}, s.dir);
    expect(link.status).toBe(1);
    expect(link.stderr).toContain('escapes root');
    // Resolution output that is not exactly two lines fails closed.
    const extra = run(['agent', 'preflight', AGENT_HOME + '/work', '--via', 'kit'],
      {KIT_RWS: AGENT_HOME + '/work\n/injected', KIT_RROOT: AGENT_HOME}, s.dir);
    expect(extra.status).toBe(1);
    expect(extra.stderr).toContain('exactly two paths');
    // Control characters in the workspace arg are rejected up front.
    const ctl = run(['agent', 'preflight', AGENT_HOME + '/x\ny', '--via', 'kit'], {}, s.dir);
    expect(ctl.status).toBe(1);
    expect(ctl.stderr).toContain('control characters');
    // Resolved path still inside the root passes; --fix chowns the
    // canonical path, not the raw input.
    const ok = run(['agent', 'preflight', AGENT_HOME + '/./work', '--fix', '--via', 'kit'],
      {KIT_RWS: AGENT_HOME + '/work', KIT_RROOT: AGENT_HOME, CHOWN_RC: '0'}, s.dir);
    expect(ok.status).toBe(0);
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain(`chown -R 'user':'user' '${AGENT_HOME}/work'`);
  } finally { s.cleanup(); }
});

test('dispatch uses the resolved workspace path, not the raw --cwd', () => {
  const s = setup(liveDoc());
  try {
    const r = run(['agent', 'dispatch', '--cwd', AGENT_HOME + '/./work', '--via', 'kit',
      '--', '--prompt', 'task', '-o', 'json'],
      {KIT_RWS: AGENT_HOME + '/work', KIT_RROOT: AGENT_HOME}, s.dir);
    expect(r.status).toBe(0);
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('--cwd ' + AGENT_HOME + '/work');
    expect(argv).not.toContain('--cwd ' + AGENT_HOME + '/./work');
  } finally { s.cleanup(); }
});

test('token ttl is bounded to a short finite range', () => {
  const s = setup(liveDoc());
  try {
    for (const bad of ['0', '3601', '99999', 'abc']) {
      const r = run(['token', bad], {}, s.dir);
      expect(r.status).not.toBe(0);
    }
    const ok = run(['token', '3600'], {}, s.dir);
    expect(ok.status).toBe(0);
  } finally { s.cleanup(); }
});

test('ssh target follows HOODY_NODE_DEVICE', () => {
  const s = setup(liveDoc());
  try {
    const r = run(['agent', 'preflight', AGENT_HOME + '/work'], {
      SSH_EXIT: '0', HOODY_NODE_DEVICE: 'hoody-backup',
    }, s.dir);
    expect(r.status).toBe(0);
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('ssh device-hoody-backup');
  } finally { s.cleanup(); }
});

test('device secret name maps hyphens to underscores like devices.ts', () => {
  const s = setup(liveDoc());
  try {
    const device = JSON.stringify({
      id: 'hoody-backup',
      host: `${'a'.repeat(24)}-${'b'.repeat(24)}-ssh.test.computers.hoody.com`,
    });
    const r = run(['agent', 'preflight', AGENT_HOME + '/work', '--via', 'kit'], {
      HOODY_NODE_DEVICE: 'hoody-backup',
      HOODY_NODE_DEVICE_JSON: null,
      HOODY_NODE_PROJECT_ID: null,
      HOODY_NODE_COMPUTER_ID: null,
      STUB_DEVICE_JSON: device,
    }, s.dir);
    expect(r.status).toBe(0);
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('DEVICE_HOODY_BACKUP');
    expect(argv).toContain('terminal commands run');
  } finally { s.cleanup(); }
});

test('service install converges the herdr unit idempotently', () => {
  const s = setup(liveDoc());
  try {
    const cfg = join(s.dir, 'cfg');
    mkdirSync(cfg);
    const unit = '[Unit]\nDescription=test unit\n';
    writeFileSync(join(cfg, 'herdr.service'), unit);

    // Drift -> install path writes the checked-in unit and restarts.
    let r = run(['service', 'install'], {HOODY_NODE_DIR: cfg, STUB_UNIT: 'old-unit'}, s.dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('installed');
    expect(readFileSync(join(s.dir, 'installed-unit'), 'utf8')).toBe(unit);
    let argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('daemon-reload');
    expect(argv).toContain('restart herdr.service');

    // Converged -> unchanged, no rewrite, no restart.
    writeFileSync(join(s.dir, 'argv.log'), '');
    r = run(['service', 'install'], {HOODY_NODE_DIR: cfg, STUB_UNIT: unit}, s.dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('unchanged');
    argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).not.toContain('cat >');
    expect(argv).not.toContain('restart');

    // Inactive but converged -> started without rewriting the unit.
    writeFileSync(join(s.dir, 'argv.log'), '');
    r = run(['service', 'install'], {HOODY_NODE_DIR: cfg, STUB_UNIT: unit, STUB_ACTIVE: 'inactive'}, s.dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('started');
    argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).not.toContain('cat >');
    expect(argv).toContain('start herdr.service');

    // Legacy pre-rename unit present -> converged away, never left running.
    writeFileSync(join(s.dir, 'argv.log'), '');
    r = run(['service', 'install'], {HOODY_NODE_DIR: cfg, STUB_UNIT: unit, STUB_LEGACY: '1'}, s.dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('legacy hoody-herdr.service removed');
    argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('disable --now hoody-herdr.service');
    expect(argv).toContain('rm -f /etc/systemd/system/hoody-herdr.service');
  } finally { s.cleanup(); }
});

test('herdr.service ExecStart resolves under the User= home, never the manager home', () => {
  const unitPath = join(import.meta.dir, '..', 'config', 'hoody', 'herdr.service');
  const unit = readFileSync(unitPath, 'utf8');

  // systemd expands no variables in the executable position and %h is the
  // service manager's home, so the unit must exec a literal absolute
  // wrapper that resolves the service user's $HOME (set by systemd from
  // the User= passwd entry) at runtime.
  const service = unit.split('[Service]')[1] ?? '';
  const execLine = service.split('\n').find((l) => l.startsWith('ExecStart='));
  expect(execLine).toBeDefined();
  const execCmd = execLine!.slice('ExecStart='.length).trim();
  const exe = execCmd.split(/\s+/)[0]!;
  expect(exe).toMatch(/^\/[A-Za-z0-9_./-]+$/);
  expect(exe).not.toMatch(/[$%~]/);
  const body = unit.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
  expect(body).not.toMatch(/%h|\/home\/|\/root|Environment=HOME/);

  const payload = execCmd.match(/-c '([^']+)'/)?.[1];
  expect(payload).toBeDefined();
  expect(payload).toContain('"$HOME"/.local/bin/herdr');
  expect(payload).toContain('--session hoody server');

  // Fixture: a stub herdr under a fake HOME proves the payload execs
  // <HOME>/.local/bin/herdr with the intended argv, and fails closed
  // when HOME does not contain the binary (no fallback to another home).
  const home = mkdtempSync(join(tmpdir(), 'hoody-svc-home-'));
  const binDir = join(home, '.local', 'bin');
  mkdirSync(binDir, {recursive: true});
  const stub = join(binDir, 'herdr');
  writeFileSync(stub, '#!/bin/sh\necho "HERDR_STUB:$0:$*"\n');
  chmodSync(stub, 0o755);
  const ok = spawnSync('/bin/sh', ['-c', payload!], {env: {...process.env, HOME: home}});
  expect(ok.status).toBe(0);
  expect(ok.stdout.toString()).toContain(`HERDR_STUB:${stub}:--session hoody server`);
  const missing = spawnSync('/bin/sh', ['-c', payload!], {
    env: {...process.env, HOME: join(home, 'absent')},
  });
  expect(missing.status).not.toBe(0);

  // Real syntax check where systemd is available (Linux nodes/CI); the
  // authoritative run was verified on the hoody node (systemd 257).
  const probe = spawnSync('systemd-analyze', ['--version'], {stdio: 'ignore'});
  if (probe.status === 0) {
    const tmp = join(mkdtempSync(join(tmpdir(), 'hoody-svc-unit-')), 'herdr.service');
    writeFileSync(tmp, unit);
    const verify = spawnSync('systemd-analyze', ['verify', tmp], {encoding: 'utf8'});
    expect(verify.status).toBe(0);
  }
});
