import {expect, test} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const AGENT = join(import.meta.dir, 'agent.ts');
const JOB = '11111111-2222-3333-4444-555555555555';
// Remote workspace path on the hoody node (POSIX home layout).
const AGENT_USER = 'user';
const AGENT_HOME = `/home/${AGENT_USER}`;
const REPO = AGENT_HOME + '/repo';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hoody-test-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const state = join(dir, 'state');
  const stub = join(bin, 'hoody-node');
  writeFileSync(stub, `#!/usr/bin/env bash
set -u
echo "hoody-node $*" >> "$STUB_DIR/argv.log"
if [[ "$1" == ids ]]; then
  [[ -n "\${STUB_IDS_FAIL:-}" ]] && { echo "no device record" >&2; exit 1; }
  echo "proj-1 \${STUB_COMPUTER_ID:-computer-abc123}"; exit 0
fi
if [[ "$*" == *"agent dispatch"* ]]; then
  [[ -n "\${STUB_DISPATCH_FAIL:-}" ]] && { echo "preflight refused" >&2; exit 3; }
  echo '{"job_id":"${JOB}"}'; exit 0
fi
if [[ "$*" == *"jobs get"* ]]; then
  cat "\${STUB_DIR:-/nonexistent}/job-get.json" 2>/dev/null || echo '{"job":{"status":"running","outcome":"running"}}'
  exit 0
fi
if [[ "$*" == *"result get"* ]]; then
  echo '{"status":"succeeded","result":"PONG"}'; exit 0
fi
if [[ "$*" == *"jobs delete"* ]]; then
  echo '{"canceled":true}'; exit 0
fi
if [[ "$*" == *"whoami"* ]]; then
  [[ -n "\${STUB_WHOAMI_ERR:-}" ]] && { echo "$STUB_WHOAMI_ERR" >&2; exit 1; }
  echo '{"user":"owner"}'; exit 0
fi
exit 0
`);
  chmodSync(stub, 0o755);
  // cmdCheck probes `which hoody` / `which infisical` before the stubbed
  // hoody-node; CI runners lack both, so provide inert PATH stubs.
  for (const tool of ['hoody', 'infisical']) {
    const p = join(bin, tool);
    writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(p, 0o755);
  }
  writeFileSync(join(dir, 'job-get.json'), '{"job_id":"' + JOB + '","status":"running"}');
  const env = {
    ...process.env,
    AGENT_HOODY_NODE: stub,
    AGENT_STATE_DIR: state,
    AGENT_HOODY_NO_WRAP: '1',
    STUB_DIR: dir,
    PATH: `${bin}:${process.env.PATH}`,
  };
  const run = (args: string[]) => spawnSync(process.execPath, [AGENT, 'hoody', ...args], {env, encoding: 'utf8'});
  return {dir, state, run, cleanup: () => rmSync(dir, {recursive: true, force: true})};
}

test('hoody dispatch records the job id and binds later operations', () => {
  const s = setup();
  try {
    const d = s.run(['dispatch', '--cwd', REPO, '--via', 'kit', '--prompt', 'say PONG']);
    expect(d.status).toBe(0);
    expect(d.stdout).toContain(JOB);
    const record = JSON.parse(readFileSync(join(s.state, 'hoody', `${JOB}.json`), 'utf8'));
    expect(record.host).toBe('hoody');
    expect(record.cwd).toBe(REPO);
    expect(record.via).toBe('kit');
    expect(record.version).toBe(2);
    expect(record.model).toBe('hoody-ai/hoody-free');
    expect(record.computerId).toBe('computer-abc123');
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('agent dispatch --cwd ' + REPO + ' --via kit');
    expect(argv).toContain('--prompt say PONG');
    expect(argv).toContain('--model hoody-ai/hoody-free');
    expect(argv).toContain('-o json');

    const st = s.run(['status', JOB]);
    expect(st.status).toBe(0);
    expect(st.stdout).toContain('running');
    const rs = s.run(['result', JOB]);
    expect(rs.stdout).toContain('PONG');
    const ls = s.run(['list']);
    expect(ls.stdout).toContain(JOB);
    expect(ls.stdout).toContain(REPO);
  } finally { s.cleanup(); }
});

test('hoody job ops fail closed on unknown or corrupt records', () => {
  const s = setup();
  try {
    for (const op of ['status', 'result', 'cancel']) {
      const r = s.run([op, '99999999-8888-7777-6666-555555555555']);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('no local record');
    }
    mkdirSync(join(s.state, 'hoody'), {recursive: true});
    writeFileSync(join(s.state, 'hoody', `${JOB}.json`), '{"host":"other"}');
    const r = s.run(['status', JOB]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('corrupt');
  } finally { s.cleanup(); }
});

test('hoody cancel refuses finished jobs and allows running ones', () => {
  const s = setup();
  try {
    s.run(['dispatch', '--cwd', AGENT_HOME, '--prompt', 'x']);
    // Default stub job-get reports status running -> cancel proceeds.
    const c = s.run(['cancel', JOB]);
    expect(c.status).toBe(0);
    expect(c.stdout).toContain('canceled');
    // Finished status -> refused before delete.
    writeFileSync(join(s.dir, 'job-get.json'), '{"job_id":"' + JOB + '","status":"succeeded"}');
    const c2 = s.run(['cancel', JOB]);
    expect(c2.status).not.toBe(0);
    expect(c2.stderr).toContain('not');
    expect(c2.stderr).toContain('cancellable');
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv.match(/jobs delete/g)?.length).toBe(1);
  } finally { s.cleanup(); }
});

test('hoody cancel fails closed on unknown or unparseable job state', () => {
  const s = setup();
  try {
    s.run(['dispatch', '--cwd', AGENT_HOME, '--prompt', 'x']);
    for (const body of ['not-json', '{"status":"mystery"}', '{"job":{"status":"running"}}', '{}']) {
      writeFileSync(join(s.dir, 'job-get.json'), body);
      writeFileSync(join(s.dir, 'argv.log'), '');
      const r = s.run(['cancel', JOB]);
      expect(r.status).not.toBe(0);
      const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
      expect(argv).not.toContain('jobs delete');
    }
  } finally { s.cleanup(); }
});

test('hoody job ops refuse records bound to a different computer', () => {
  const s = setup();
  try {
    s.run(['dispatch', '--cwd', AGENT_HOME, '--prompt', 'x']);
    // Registry now resolves to another computer -> all remote ops refused.
    const env = {STUB_COMPUTER_ID: 'computer-zzz999'};
    for (const op of ['status', 'result', 'cancel']) {
      const r = spawnSync(process.execPath, [AGENT, 'hoody', op, JOB], {
        env: {...process.env, AGENT_HOODY_NODE: join(s.dir, 'bin', 'hoody-node'),
          AGENT_STATE_DIR: s.state, AGENT_HOODY_NO_WRAP: '1', STUB_DIR: s.dir,
          PATH: `${join(s.dir, 'bin')}:${process.env.PATH}`, ...env},
        encoding: 'utf8',
      });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('different computer');
    }
    // A pre-binding record (no computerId) is refused the same way.
    const legacy = JSON.parse(readFileSync(join(s.state, 'hoody', `${JOB}.json`), 'utf8'));
    delete legacy.computerId;
    writeFileSync(join(s.state, 'hoody', `${JOB}.json`), JSON.stringify(legacy));
    const r = s.run(['status', JOB]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('no computer binding');
  } finally { s.cleanup(); }
});

test('hoody dispatch validates args and passthrough rebinds', () => {
  const s = setup();
  try {
    expect(s.run(['dispatch', '--prompt', 'x']).status).not.toBe(0); // no --cwd
    expect(s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--workflow', 'w']).status).not.toBe(0);
    expect(s.run(['dispatch', '--cwd', '/w']).status).not.toBe(0); // no prompt/workflow
    expect(s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--via', 'ssh', '--', '--cwd', '/etc']).status).not.toBe(0);
    expect(s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--', '--stream']).status).not.toBe(0);
    expect(s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--', '-cEVIL']).status).not.toBe(0);
    expect(s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--', '-o', 'yaml']).status).not.toBe(0);
    // Model/workflow/billing switches are refused before launch.
    for (const args of [
      ['--model', 'anthropic/claude-opus-4'],
      ['--model=hoody-ai/hoody-free'],
      ['--workflow', 'ci-triage'],
    ]) {
      const r = s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', ...args]);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('refused');
    }
    for (const t of ['--model', '--model=x', '--workflow', '--workflow=x', '--inputs', '--agent-realm']) {
      const r = s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--', t, 'v']);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('rebind');
    }
    const bad = s.run(['dispatch', '--cwd', '/w', '--prompt', 'x', '--via', 'carrier-pigeon']);
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('--via');
  } finally { s.cleanup(); }
});

test('hoody check classifies host states without wrapping', () => {
  const s = setup();
  try {
    const ok = s.run(['check', '--json']);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).state).toBe('ready');
    // Auth failure from the probe -> unauthenticated.
    const dir2 = s.dir;
    writeFileSync(join(dir2, 'argv.log'), '');
    const checkEnv = (extra: Record<string, string>) => ({
      ...process.env,
      AGENT_HOODY_NODE: join(dir2, 'bin', 'hoody-node'),
      AGENT_STATE_DIR: s.state,
      AGENT_HOODY_NO_WRAP: '1',
      STUB_DIR: dir2,
      PATH: `${join(dir2, 'bin')}:${process.env.PATH}`,
      ...extra,
    });
    const auth = spawnSync(process.execPath, [AGENT, 'hoody', 'check', '--json'], {
      env: checkEnv({STUB_WHOAMI_ERR: 'Error [401] unauthorized: invalid token'}),
      encoding: 'utf8',
    });
    expect(auth.status).not.toBe(0);
    expect(JSON.parse(auth.stdout).state).toBe('unauthenticated');
    // Computer id resolution failure -> unauthenticated.
    const noIds = spawnSync(process.execPath, [AGENT, 'hoody', 'check', '--json'], {
      env: checkEnv({STUB_IDS_FAIL: '1'}),
      encoding: 'utf8',
    });
    expect(JSON.parse(noIds.stdout).state).toBe('unauthenticated');
    // Missing hoody-node -> not-installed.
    const missing = spawnSync(process.execPath, [AGENT, 'hoody', 'check', '--json'], {
      env: {...checkEnv({}), AGENT_HOODY_NODE: join(dir2, 'bin', 'nope')},
      encoding: 'utf8',
    });
    expect(JSON.parse(missing.stdout).state).toBe('not-installed');
  } finally { s.cleanup(); }
});

test('hoody check self-wraps secrets and falls back when infisical cannot run', () => {
  const s = setup();
  try {
    const base = join(s.dir, 'bin');
    // Working infisical stub: exec the post-`--` payload with the secret set.
    const wrapBin = join(s.dir, 'bin-wrap');
    mkdirSync(wrapBin);
    writeFileSync(join(wrapBin, 'infisical'), `#!/usr/bin/env bash
while [[ $# -gt 0 ]]; do [[ "$1" == -- ]] && { shift; break; }; shift; done
HOODY_PROXY_JWT_SECRET=dummy exec "$@"
`);
    writeFileSync(join(wrapBin, 'hoody'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(wrapBin, 'infisical'), 0o755);
    chmodSync(join(wrapBin, 'hoody'), 0o755);
    const wrapEnv: Record<string, string> = {
      ...process.env as Record<string, string>,
      AGENT_HOODY_NODE: join(base, 'hoody-node'),
      AGENT_STATE_DIR: s.state,
      STUB_DIR: s.dir,
      PATH: `${wrapBin}:${base}:${process.env.PATH}`,
    };
    delete wrapEnv['AGENT_HOODY_NO_WRAP'];
    delete wrapEnv['HOODY_PROXY_JWT_SECRET'];
    const ok = spawnSync(process.execPath, [AGENT, 'hoody', 'check', '--json'], {env: wrapEnv, encoding: 'utf8'});
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).state).toBe('ready');
    // Plain `check` must render the wrapped child's state in human form —
    // the child is always asked for --json internally.
    const okHuman = spawnSync(process.execPath, [AGENT, 'hoody', 'check'], {env: wrapEnv, encoding: 'utf8'});
    expect(okHuman.status).toBe(0);
    expect(okHuman.stdout).toMatch(/^hoody: ready — /);
    expect(okHuman.stdout).not.toContain('"state"');

    // infisical present but not authenticated -> wrap yields no agent
    // output; the classifier still reports a state (here: unauthenticated
    // because id resolution needs the device record).
    const failBin = join(s.dir, 'bin-fail');
    mkdirSync(failBin);
    writeFileSync(join(failBin, 'infisical'), '#!/usr/bin/env bash\necho "infisical: not logged in" >&2\nexit 1\n');
    writeFileSync(join(failBin, 'hoody'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(failBin, 'infisical'), 0o755);
    chmodSync(join(failBin, 'hoody'), 0o755);
    const fb = spawnSync(process.execPath, [AGENT, 'hoody', 'check', '--json'], {
      env: {...wrapEnv, PATH: `${failBin}:${base}:${process.env.PATH}`, STUB_IDS_FAIL: '1'},
      encoding: 'utf8',
    });
    expect(fb.status).not.toBe(0);
    expect(JSON.parse(fb.stdout).state).toBe('unauthenticated');
    expect(fb.stderr).toContain('not logged in');
    // Plain-check fallback renders human form too.
    const fbHuman = spawnSync(process.execPath, [AGENT, 'hoody', 'check'], {
      env: {...wrapEnv, PATH: `${failBin}:${base}:${process.env.PATH}`, STUB_IDS_FAIL: '1'},
      encoding: 'utf8',
    });
    expect(fbHuman.status).not.toBe(0);
    expect(fbHuman.stdout).toMatch(/^hoody: unauthenticated — /);

    // Auth failure through a working wrap stays fail-closed in both formats.
    const authJson = spawnSync(process.execPath, [AGENT, 'hoody', 'check', '--json'], {
      env: {...wrapEnv, STUB_WHOAMI_ERR: 'Error [401] unauthorized: invalid token'},
      encoding: 'utf8',
    });
    expect(authJson.status).not.toBe(0);
    expect(JSON.parse(authJson.stdout).state).toBe('unauthenticated');
    const authHuman = spawnSync(process.execPath, [AGENT, 'hoody', 'check'], {
      env: {...wrapEnv, STUB_WHOAMI_ERR: 'Error [401] unauthorized: invalid token'},
      encoding: 'utf8',
    });
    expect(authHuman.status).not.toBe(0);
    expect(authHuman.stdout).toMatch(/^hoody: unauthenticated — /);
  } finally { s.cleanup(); }
});
