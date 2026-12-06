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
if [[ "$*" == *"permissions get"* ]]; then cat "$STUB_DIR/live-doc.json"; exit 0; fi
if [[ "$*" == *"permissions set"* ]]; then
  echo "set" >> "$STUB_DIR/set-calls.log"
  prev=""
  for a in "$@"; do
    if [[ "$prev" == "--groups" && "$a" == @* ]]; then cp "\${a#@}" "$STUB_DIR/captured-groups.json"; fi
    if [[ "$prev" == "--permissions" && "$a" == @* ]]; then cp "\${a#@}" "$STUB_DIR/captured-permissions.json"; fi
    prev="$a"
  done
  [[ -f "$STUB_DIR/post-doc.json" ]] && cp "$STUB_DIR/post-doc.json" "$STUB_DIR/live-doc.json"
  exit "\${SET_EXIT:-0}"
fi
exit 0
`);
  writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env bash
echo "ssh $*" >> "$STUB_DIR/argv.log"
exit "\${SSH_EXIT:-0}"
`);
  chmodSync(join(bin, 'hoody'), 0o755);
  chmodSync(join(bin, 'ssh'), 0o755);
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
    const ok = run(['agent', 'preflight', '/home/user/work'], {SSH_EXIT: '0'}, s.dir);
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
