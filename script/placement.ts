#!/usr/bin/env bun
// `place` — execution placement for the device fleet.
//
// The decision follows the canonical order (aude-skills
// organization/execution-placement.md): hard requirements, then observed
// capacity on each candidate, then an explicit alternative / wait / blocked.
//
// This tool observes and reports. It never takes over another session's node,
// never probes the fleet without a decision to make, and never mutates a
// remote host beyond running the caller's own command.
//
// The margin of a device is its own operating contract (pc-setup ADR-0035),
// expressed as the res disk threshold of that device. The margin is therefore
// read from each device's own res config — the same file `script/res.ts`
// converges the ADR-0035 thresholds into — so the margin used here and the
// margin res warns about are the same number on every device.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export const GIB = 1024 * 1024 * 1024;

/**
 * How to read a device's res config, by the platform that device reports.
 *
 * The keys are the platform names res itself reports (`windows`, `macos`,
 * `linux`, and `wsl` for a WSL guest). The Windows device runs a Windows
 * shell, so its config is read with `cmd /c type`; the POSIX devices read it
 * with `cat`. The path mirrors the one res itself resolves (`%APPDATA%` on
 * Windows, `$XDG_CONFIG_HOME` or `~/.config` elsewhere).
 */
const REMOTE_CONFIG_READ: Record<string, string> = {
  windows: 'cmd /c type "%APPDATA%\\res\\config.toml"',
  macos: 'cat "${XDG_CONFIG_HOME:-$HOME/.config}/res/config.toml"',
  linux: 'cat "${XDG_CONFIG_HOME:-$HOME/.config}/res/config.toml"',
  wsl: 'cat "${XDG_CONFIG_HOME:-$HOME/.config}/res/config.toml"',
};

export type DeviceState = {
  /** 'local' or the fleet alias. */
  host: string;
  freeBytes: number;
  /** Operating margin in bytes; 0 when the margin is unknown. */
  marginBytes: number;
  reachable: boolean;
  note?: string;
};

export type PlacementDecision = {
  /** 'local' | 'remote' | 'blocked' */
  choice: 'local' | 'remote' | 'blocked';
  host?: string;
  reason: string;
  /** Bytes of headroom above the margin after the job. */
  headroomBytes?: number;
};

export function parseVolumeFreeBytes(statusJson: string): number | null {
  try {
    const doc = JSON.parse(statusJson);
    const free = doc?.data?.capacity?.volume_free_bytes;
    return typeof free === 'number' ? free : null;
  } catch {
    return null;
  }
}

/** The platform a device reports, used to pick how its config is read. */
export function parsePlatform(statusJson: string): string | null {
  try {
    const doc = JSON.parse(statusJson);
    const os = doc?.environment?.platform;
    return typeof os === 'string' ? os : null;
  } catch {
    return null;
  }
}

/**
 * Reads the disk margin from a res config.
 *
 * The active assignment wins: a commented-out line is not a value, and a
 * config that carries both a commented default and an active override must
 * report the override. The last active assignment is the effective one.
 */
export function parseMarginGib(configText: string): number | null {
  const disk = /\[thresholds\.disk\]([\s\S]*?)(\n\[|$)/.exec(configText);
  if (!disk) return null;
  let value: number | null = null;
  for (const line of disk[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const m = /^warn_free_gib\s*=\s*([0-9.]+)\s*$/.exec(trimmed);
    if (!m) continue;
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed)) value = parsed;
  }
  return value;
}

/**
 * Chooses where a job runs.
 *
 * Local first where equivalent: the local device is chosen whenever the job
 * still leaves the local device above its own margin. Otherwise the remote
 * with the largest remaining headroom is chosen. When no device can hold the
 * job, the outcome is an explicit block.
 */
export function decidePlacement(
  devices: DeviceState[],
  needBytes: number,
): PlacementDecision {
  const usable = devices.filter((d) => d.reachable && d.marginBytes > 0);
  if (usable.length === 0) {
    return {
      choice: 'blocked',
      reason: 'no candidate device reported a usable capacity',
    };
  }
  const local = usable.find((d) => d.host === 'local');
  if (local) {
    const headroom = local.freeBytes - needBytes - local.marginBytes;
    if (headroom >= 0) {
      return {
        choice: 'local',
        host: 'local',
        reason: `local device keeps ${fmt(headroom)} above its margin`,
        headroomBytes: headroom,
      };
    }
  }
  const remotes = usable
    .filter((d) => d.host !== 'local')
    .map((d) => ({ device: d, headroom: d.freeBytes - needBytes - d.marginBytes }))
    .filter((r) => r.headroom >= 0)
    .sort((a, b) => b.headroom - a.headroom);
  if (remotes.length > 0) {
    const best = remotes[0];
    return {
      choice: 'remote',
      host: best.device.host,
      reason: `local device would cross its margin; ${best.device.host} keeps ${fmt(best.headroom)} above its margin`,
      headroomBytes: best.headroom,
    };
  }
  const best = usable
    .filter((d) => d.host !== 'local')
    .map((d) => ({ device: d, headroom: d.freeBytes - needBytes - d.marginBytes }))
    .sort((a, b) => b.headroom - a.headroom)[0];
  return {
    choice: 'blocked',
    reason: best
      ? `no device keeps the job above its margin (best: ${best.device.host}, ${fmt(best.headroom)} short)`
      : 'no device has capacity for the job',
  };
}

export function fmt(bytes: number): string {
  const gib = bytes / GIB;
  return `${gib >= 0 ? '' : '-'}${Math.abs(gib).toFixed(1)} GiB`;
}

function run(argv: string[], opts: { timeout?: number } = {}): { code: number; out: string } {
  const p = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8',
    timeout: opts.timeout ?? 20_000,
  });
  return { code: p.status ?? 1, out: `${p.stdout ?? ''}${p.stderr ?? ''}` };
}

function resConfigPath(home: string): string {
  if (platform() === 'win32') {
    return join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'res', 'config.toml');
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(home, '.config'), 'res', 'config.toml');
}

export function localMarginBytes(home: string): number {
  const path = resConfigPath(home);
  if (!existsSync(path)) return 0;
  const gib = parseMarginGib(readFileSync(path, 'utf8'));
  return gib ? gib * GIB : 0;
}

export function localDevice(home: string): DeviceState {
  const margin = localMarginBytes(home);
  const status = run(['res', 'status', '--json'], { timeout: 30_000 });
  const free = parseVolumeFreeBytes(status.out);
  if (free === null) {
    return {
      host: 'local',
      freeBytes: 0,
      marginBytes: margin,
      reachable: false,
      note: 'res status --json returned no capacity',
    };
  }
  return { host: 'local', freeBytes: free, marginBytes: margin, reachable: true };
}

export function fleetAliases(home: string): string[] {
  const conf = join(home, '.ssh', 'devices.conf');
  if (!existsSync(conf)) return [];
  const hosts: string[] = [];
  for (const line of readFileSync(conf, 'utf8').split(/\r?\n/)) {
    const m = /^\s*Host\s+(.+)$/.exec(line);
    if (!m) continue;
    for (const alias of m[1].trim().split(/\s+/)) {
      if (alias.startsWith('device-') && !alias.startsWith('rex-') && !hosts.includes(alias)) {
        hosts.push(alias);
      }
    }
  }
  return hosts.sort();
}

/**
 * Reads a remote device's own operating margin from its res config.
 *
 * The margin is the device's own contract, so it is read from the device
 * rather than assumed from its role: a device whose config states a margin
 * different from the canonical table must be judged by that margin. A device
 * whose margin cannot be read is excluded from the decision (margin 0).
 */
export function probeRemoteMargin(host: string, os: string | null): number {
  const read = os ? REMOTE_CONFIG_READ[os] : undefined;
  if (!read) return 0;
  const p = spawnSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, read],
    { encoding: 'utf8', timeout: 25_000 },
  );
  if (p.error) return 0;
  const gib = parseMarginGib(`${p.stdout ?? ''}`);
  return gib ? gib * GIB : 0;
}

/** Probes one remote device. Read-only and bounded. */
export function probeRemote(host: string): DeviceState {
  // A non-interactive ssh session does not load the login profile, so the
  // res binary may be missing from PATH. Try the shell-profile PATH first and
  // fall back to the plain command for hosts that resolve res directly.
  const attempts = [
    'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"; res status --json',
    'res status --json',
  ];
  let last = '';
  for (const command of attempts) {
    const p = spawnSync(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, command],
      { encoding: 'utf8', timeout: 25_000 },
    );
    if (p.error) {
      return { host, freeBytes: 0, marginBytes: 0, reachable: false, note: p.error.message };
    }
    const out = `${p.stdout ?? ''}`;
    const free = parseVolumeFreeBytes(out);
    if (free === null) {
      last = `ssh exit ${p.status}`;
      continue;
    }
    const marginBytes = probeRemoteMargin(host, parsePlatform(out));
    return { host, freeBytes: free, marginBytes, reachable: true };
  }
  return { host, freeBytes: 0, marginBytes: 0, reachable: false, note: last || 'no capacity in status' };
}

/** Estimates how much disk a build in `repo` is going to produce. */
export function estimateNeedBytes(repo: string): number {
  const target = join(repo, 'target');
  if (!existsSync(target)) return 0;
  const p = run(['du', '-sk', target], { timeout: 60_000 });
  const kib = Number(p.out.trim().split(/\s+/)[0]);
  return Number.isFinite(kib) ? kib * 1024 : 0;
}

function usage(): string {
  return [
    'usage: place <command> [options]',
    '',
    '  status                     local device capacity against its own margin',
    '  decide [--need-gib N] [--repo PATH]',
    '                             decide where a heavy job should run; probes the',
    '                             fleet on demand and prints the command to use',
    '  collect HOST REMOTE_PATH LOCAL_DEST',
    '                             bring a build artifact back from a device',
    '',
    'exit codes: 0 run locally, 10 run on another device, 20 blocked',
  ].join('\n');
}

export function main(argv: string[], home: string = homedir()): number {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(usage());
    return command ? 0 : 2;
  }

  if (command === 'status') {
    const local = localDevice(home);
    if (!local.reachable) {
      console.log(`place: local capacity unknown (${local.note ?? 'res status failed'})`);
      return 20;
    }
    const headroom = local.freeBytes - local.marginBytes;
    console.log(
      `place: local free=${fmt(local.freeBytes)} margin=${fmt(local.marginBytes)} headroom=${fmt(headroom)}`,
    );
    console.log(
      headroom >= 0
        ? 'place: local device is above its margin'
        : 'place: local device is below its margin; use `place decide` for a heavy job',
    );
    return headroom >= 0 ? 0 : 10;
  }

  if (command === 'decide') {
    let needGib = 0;
    let repo = process.cwd();
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--need-gib') needGib = Number(rest[++i]);
      else if (rest[i] === '--repo') repo = rest[++i];
    }
    const need = needGib > 0 ? needGib * GIB : estimateNeedBytes(repo);
    const devices: DeviceState[] = [localDevice(home)];
    for (const alias of fleetAliases(home)) devices.push(probeRemote(alias));
    const decision = decidePlacement(devices, need);
    console.log(`place: job needs about ${fmt(need)} of build output`);
    for (const d of devices) {
      const state = d.reachable
        ? `free=${fmt(d.freeBytes)} margin=${fmt(d.marginBytes)}`
        : `unreachable (${d.note ?? 'unknown'})`;
      console.log(`place:   ${d.host}: ${state}`);
    }
    console.log(`place: ${decision.choice}: ${decision.reason}`);
    if (decision.choice === 'remote' && decision.host) {
      console.log(
        `place: run it with: ssh ${decision.host} 'cd ${repo} && <command>'`,
      );
      console.log(
        `place: bring the artifact back with: place collect ${decision.host} <remote-artifact-path> <local-dest>`,
      );
      return 10;
    }
    if (decision.choice === 'blocked') return 20;
    return 0;
  }

  if (command === 'collect') {
    const [host, remotePath, localDest] = rest;
    if (!host || !remotePath || !localDest) {
      console.log('place: collect needs HOST REMOTE_PATH LOCAL_DEST');
      return 2;
    }
    const hasRsync = spawnSync('rsync', ['--version'], { encoding: 'utf8' }).status === 0;
    const p = hasRsync
      ? spawnSync(
          'rsync',
          ['-az', '--info=stats2', `${host}:${remotePath}`, localDest],
          { encoding: 'utf8', timeout: 600_000 },
        )
      : spawnSync(
          'scp',
          ['-r', '-o', 'BatchMode=yes', `${host}:${remotePath}`, localDest],
          { encoding: 'utf8', timeout: 600_000 },
        );
    const out = `${p.stdout ?? ''}${p.stderr ?? ''}`.trim();
    if (out) console.log(out);
    if (p.status !== 0) {
      console.log(`place: collect failed (${p.error?.message ?? `exit ${p.status}`})`);
      return 1;
    }
    console.log(`place: collected ${remotePath} from ${host} into ${localDest}`);
    return 0;
  }

  console.log(usage());
  return 2;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.log(`place: skipped (${e instanceof Error ? e.message : e})`);
    process.exit(0);
  }
}
