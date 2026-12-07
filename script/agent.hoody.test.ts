import {expect, test} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const AGENT = join(import.meta.dir, 'agent.ts');
const JOB = '11111111-2222-3333-4444-555555555555';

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
  echo "proj-1 computer-abc123"; exit 0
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
  writeFileSync(join(dir, 'job-get.json'), '{"job":{"status":"running","outcome":"running"}}');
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
    const d = s.run(['dispatch', '--cwd', '/home/user/repo', '--via', 'kit', '--prompt', 'say PONG']);
    expect(d.status).toBe(0);
    expect(d.stdout).toContain(JOB);
    const record = JSON.parse(readFileSync(join(s.state, 'hoody', `${JOB}.json`), 'utf8'));
    expect(record.host).toBe('hoody');
    expect(record.cwd).toBe('/home/user/repo');
    expect(record.via).toBe('kit');
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv).toContain('agent dispatch --cwd /home/user/repo --via kit');
    expect(argv).toContain('--prompt say PONG');
    expect(argv).toContain('-o json');

    const st = s.run(['status', JOB]);
    expect(st.status).toBe(0);
    expect(st.stdout).toContain('running');
    const rs = s.run(['result', JOB]);
    expect(rs.stdout).toContain('PONG');
    const ls = s.run(['list']);
    expect(ls.stdout).toContain(JOB);
    expect(ls.stdout).toContain('/home/user/repo');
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
    s.run(['dispatch', '--cwd', '/home/user', '--prompt', 'x']);
    // Default stub job-get reports outcome running -> cancel proceeds.
    const c = s.run(['cancel', JOB]);
    expect(c.status).toBe(0);
    expect(c.stdout).toContain('canceled');
    // Finished outcome -> refused before delete.
    writeFileSync(join(s.dir, 'job-get.json'), '{"job":{"status":"ok","outcome":"completed"}}');
    const c2 = s.run(['cancel', JOB]);
    expect(c2.status).not.toBe(0);
    expect(c2.stderr).toContain('already finished');
    const argv = readFileSync(join(s.dir, 'argv.log'), 'utf8');
    expect(argv.match(/jobs delete/g)?.length).toBe(1);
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
