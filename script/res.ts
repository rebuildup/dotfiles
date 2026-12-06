#!/usr/bin/env bun
// res (Device Resource Utility) device convergence.
//
// Devices opt in simply by having `res` on PATH (installed via the
// machine-global mise baseline, rebuildup/pc-setup). For those devices this
// script converges, idempotently:
//   1. `res setup` when doctor reports missing config/scheduler registration
//   2. `[[inventory.roots]]` / `[[ssh.hosts]]` entries in res config.toml,
//      merged without touching per-device identity or user additions
//   3. agent plugin installs for detected runtimes (claude/codex/opencode/pi)
//
// res config is per-device and never shipped through home/; this script only
// merges candidate entries into the live config. Device-specific extras belong
// in the machine-local overlay ~/.config/dotfiles/res/observe.local.toml
// (same block format, never committed).

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve, sep } from 'node:path';

export type DesiredEntry =
  | { kind: 'inventory.roots'; path: string; label?: string }
  | { kind: 'ssh.hosts'; host: string; probe_command?: string };

// Canonical inventory candidates, all ~ relative so they apply on every OS.
// Entries are filtered by existence at sync time and nested paths inside an
// already-selected root are dropped (res would otherwise count them twice).
const INVENTORY_CANDIDATES: { path: string; label?: string }[] = [
  // development checkouts
  { path: '~/src', label: 'src' },
  { path: '~/Desktop', label: 'desktop' },
  { path: '~/work', label: 'work' },
  { path: '~/repos', label: 'repos' },
  { path: '~/dev', label: 'dev' },
  { path: '~/projects', label: 'projects' },
  { path: '~/code', label: 'code' },
  { path: '~/git', label: 'git' },
  // toolchains and package caches
  { path: '~/.cargo', label: 'cargo' },
  { path: '~/.rustup', label: 'rustup' },
  { path: '~/.local/share/mise', label: 'mise' },
  { path: '~/.bun', label: 'bun' },
  { path: '~/.npm', label: 'npm-cache' },
  { path: '~/.cache', label: 'cache' },
  { path: '~/.deno', label: 'deno' },
  { path: '~/.nvm', label: 'nvm' },
  { path: '~/.pyenv', label: 'pyenv' },
  { path: '~/.local/share/pnpm', label: 'pnpm-store' },
  { path: '~/Library/Caches', label: 'library-caches' },
  // Windows AppData heavy subtrees. The whole ~/AppData bucket was dropped:
  // a recursive scan of it (browser profiles, Packages, all app caches)
  // cannot finish inside the inventory deadline on real devices, so the
  // collector published nothing usable. Enumerate the dev-relevant heavy
  // children instead; notable files (vhdx/img) under wsl stay visible.
  { path: '~/AppData/Local/wsl', label: 'wsl-disks' },
  { path: '~/AppData/Local/mise', label: 'mise-appdata' },
  { path: '~/AppData/Local/Packages', label: 'store-packages' },
  { path: '~/AppData/Local/Microsoft', label: 'ms-local' },
  { path: '~/AppData/Roaming/Code', label: 'vscode' },
  { path: '~/AppData/Roaming/devin', label: 'devin-appdata' },
  // agent/tool data dirs outside the classic cache locations
  { path: '~/.codex', label: 'codex' },
  { path: '~/.claude', label: 'claude' },
  { path: '~/.config', label: 'config' },
  // virtual disks / VM estates
  { path: '~/VirtualBox VMs', label: 'virtualbox' },
  { path: '~/Documents/Virtual Machines.localized', label: 'vmware' },
  { path: '~/Parallels', label: 'parallels' },
  { path: '~/.vagrant.d', label: 'vagrant' },
  { path: '~/.lima', label: 'lima' },
  { path: '~/.colima', label: 'colima' },
];

// `echo ok` exits 0 under cmd/PowerShell/sh alike, unlike `true` which only
// exists on POSIX remotes. Fleet aliases come from the dotfiles devices sync
// (~/.ssh/devices.conf, Infisical /devices); rex-* aliases point at the same
// endpoints and are deliberately excluded to avoid double probing.
const SSH_PROBE_COMMAND = 'echo ok';

const RUNTIMES: { bin: string; argv: string[][] }[] = [
  { bin: 'claude', argv: [
    ['plugin', 'marketplace', 'add', 'rebuildup/res'],
    ['plugin', 'install', 'res@rebuildup'],
  ]},
  { bin: 'codex', argv: [
    ['plugin', 'marketplace', 'add', 'rebuildup/res'],
    ['plugin', 'add', 'res@rebuildup'],
  ]},
  { bin: 'opencode', argv: [
    ['plugin', 'add', 'github:rebuildup/res#main::path:plugins/opencode'],
  ]},
  { bin: 'pi', argv: [
    ['install', 'git:github.com/rebuildup/res'],
  ]},
];

function expandPath(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2));
  return p;
}

function toResPath(p: string, home: string): string {
  const expanded = resolve(expandPath(p, home));
  const homeResolved = resolve(home);
  const relative = expanded.startsWith(homeResolved + sep)
    ? expanded.slice(homeResolved.length + 1)
    : null;
  const display = relative !== null ? `~/${relative.split(sep).join('/')}` : expanded.split(sep).join('/');
  return display;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function selectInventoryRoots(
  home: string,
  candidates: { path: string; label?: string }[] = INVENTORY_CANDIDATES,
  exists: (p: string) => boolean = (p) => isDirectory(p),
): { path: string; label?: string }[] {
  const kept: { path: string; label?: string; resolved: string }[] = [];
  const sorted = [...candidates].sort(
    (a, b) => a.path.split(/[\\/]/).length - b.path.split(/[\\/]/).length,
  );
  for (const c of sorted) {
    const expanded = resolve(expandPath(c.path, home));
    if (!exists(expanded)) continue;
    const nested = kept.some((k) => expanded === k.resolved || expanded.startsWith(k.resolved + sep));
    if (nested) continue;
    kept.push({ path: c.path, label: c.label, resolved: expanded });
  }
  return kept.map(({ path, label }) => ({ path, label }));
}

export function deviceHostsFromSshConfig(
  devicesConf: string,
  rexPrefix = 'rex-',
): string[] {
  const hosts = new Set<string>();
  for (const line of devicesConf.split(/\r?\n/)) {
    const m = line.match(/^\s*Host\s+(.+)$/);
    if (!m) continue;
    for (const alias of m[1].trim().split(/\s+/)) {
      if (alias.startsWith('device-') && !alias.startsWith(rexPrefix)) hosts.add(alias);
    }
  }
  return [...hosts].sort();
}

function tomlString(s: string): string {
  return `"${s.replaceAll('\\', '/').replaceAll('"', '\\"')}"`;
}

// Extracts keys already present in the config so merge never duplicates.
// `path` only appears under [[inventory.roots]] and `host` only under
// [[ssh.hosts]] in the res config schema, so a scoped scan is sufficient.
export function existingKeys(configText: string, section: 'inventory.roots' | 'ssh.hosts'): Set<string> {
  const keys = new Set<string>();
  const header = `[[${section}]]`;
  let inSection = false;
  for (const line of configText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[[')) {
      inSection = trimmed === header;
      continue;
    }
    if (!inSection) continue;
    const m = trimmed.match(/^(path|host)\s*=\s*"([^"]+)"/);
    if (m) keys.add(m[2]);
  }
  return keys;
}

function normalizeForCompare(p: string, home: string): string {
  const resolved = resolve(expandPath(p, home)).replaceAll('\\', '/');
  return platform() === 'win32' ? resolved.toLowerCase() : resolved;
}

export function mergeConfig(
  configText: string,
  desired: DesiredEntry[],
  home: string,
): { text: string; added: DesiredEntry[] } {
  const existingRoots = existingKeys(configText, 'inventory.roots');
  const existingHosts = existingKeys(configText, 'ssh.hosts');
  const existingRootNorm = new Set([...existingRoots].map((p) => normalizeForCompare(p, home)));
  const added: DesiredEntry[] = [];
  const blocks: string[] = [];

  for (const d of desired) {
    if (d.kind === 'inventory.roots') {
      const norm = normalizeForCompare(d.path, home);
      if (existingRootNorm.has(norm) || existingRoots.has(d.path)) continue;
      const label = d.label ? `\nlabel = ${tomlString(d.label)}` : '';
      blocks.push(`[[inventory.roots]]\npath = ${tomlString(toResPath(d.path, home))}${label}`);
      added.push(d);
    } else {
      if (existingHosts.has(d.host)) continue;
      const probe = d.probe_command ? `\nprobe_command = ${tomlString(d.probe_command)}` : '';
      blocks.push(`[[ssh.hosts]]\nhost = ${tomlString(d.host)}${probe}`);
      added.push(d);
    }
  }

  if (blocks.length === 0) return { text: configText, added };
  const sep = configText.endsWith('\n') || configText === '' ? '' : '\n';
  return { text: `${configText}${sep}\n${blocks.join('\n\n')}\n`, added };
}

// Parses the machine-local overlay fragment (same [[...]] block format).
export function parseOverlay(fragment: string): DesiredEntry[] {
  const entries: DesiredEntry[] = [];
  let kind: 'inventory.roots' | 'ssh.hosts' | null = null;
  let path = '';
  let label = '';
  let host = '';
  let probe = '';
  const flush = () => {
    if (kind === 'inventory.roots' && path) entries.push({ kind, path, label: label || undefined });
    if (kind === 'ssh.hosts' && host) entries.push({ kind, host, probe_command: probe || undefined });
    path = label = host = probe = '';
    kind = null;
  };
  for (const line of fragment.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('[[')) {
      flush();
      if (t === '[[inventory.roots]]') kind = 'inventory.roots';
      else if (t === '[[ssh.hosts]]') kind = 'ssh.hosts';
      continue;
    }
    const m = t.match(/^(path|label|host|probe_command)\s*=\s*"([^"]*)"/);
    if (!m || !kind) continue;
    if (m[1] === 'path') path = m[2];
    else if (m[1] === 'label') label = m[2];
    else if (m[1] === 'host') host = m[2];
    else if (m[1] === 'probe_command') probe = m[2];
  }
  flush();
  return entries;
}

// Device operating margins (pc-setup ADR-0035) expressed as res thresholds.
// The thresholds must reach the device's margin: a warning has to arrive when
// the margin is touched, not far below it. A value is never set below the
// margin, and the margin itself is never relaxed to make a check pass.
//
// Values are kept as literal TOML text so the rendered config matches the
// canonical table exactly.
export type ThresholdSections = {
  disk: Record<string, string>;
  memory: Record<string, string>;
};

const DEVICE_THRESHOLDS: Record<string, ThresholdSections> = {
  win32: {
    disk: { warn_free_gib: '20.0', crit_free_gib: '10.0' },
    memory: { warn_available_mib: '4096', crit_available_mib: '2048' },
  },
  darwin: {
    disk: { warn_free_gib: '30.0', crit_free_gib: '15.0' },
    memory: {
      warn_available_mib: '4096',
      warn_available_pct: '20.0',
      crit_available_mib: '2048',
      crit_available_pct: '10.0',
    },
  },
  linux: {
    disk: {
      warn_free_gib: '100.0',
      warn_free_pct: '51.0',
      crit_free_gib: '40.0',
      crit_free_pct: '25.0',
    },
    memory: { warn_available_mib: '6144', crit_available_mib: '3072' },
  },
};

// Thresholds for the running device. Linux hosts are treated as the WSL
// device, which is the only Linux device in this environment.
export function thresholdsForDevice(os: string = platform()): ThresholdSections | null {
  return DEVICE_THRESHOLDS[os] ?? null;
}

// Sets the managed threshold keys in the res config. Keys the device table
// does not mention are left untouched, as are unrelated sections.
export function mergeThresholds(
  configText: string,
  sections: ThresholdSections,
): { text: string; changed: boolean } {
  const managed: Record<string, Record<string, string>> = {
    disk: sections.disk ?? {},
    memory: sections.memory ?? {},
  };
  const lines = configText.split(/\r?\n/);
  const out: string[] = [];
  let changed = false;
  let current: string | null = null;
  // Managed keys already written in the current section, so missing ones can
  // be appended when the section exists but is incomplete.
  const written: Record<string, Set<string>> = { disk: new Set(), memory: new Set() };

  for (const line of lines) {
    const trimmed = line.trim();
    const section = trimmed.match(/^\[thresholds\.(\w+)\]$/);
    if (section) {
      current = managed[section[1]] ? section[1] : null;
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('[')) {
      current = null;
      out.push(line);
      continue;
    }
    const kv = trimmed.match(/^([a-z_]+)\s*=\s*(.+)$/);
    if (current && kv && kv[1] in managed[current]) {
      written[current].add(kv[1]);
      const desired = `${kv[1]} = ${managed[current][kv[1]]}`;
      if (desired !== trimmed) {
        changed = true;
        out.push(desired);
        continue;
      }
    }
    out.push(line);
  }

  // Every managed section must carry all of its keys: an existing section
  // that lacks one would silently keep a value the device margin does not
  // express.
  for (const key of ['disk', 'memory'] as const) {
    const entries = Object.entries(managed[key]);
    if (entries.length === 0) continue;
    if (!written[key].size && !out.some((l) => l.trim() === `[thresholds.${key}]`)) {
      out.push('', `[thresholds.${key}]`);
      for (const [k, v] of entries) out.push(`${k} = ${v}`);
      changed = true;
      continue;
    }
    const missing = entries.filter(([k]) => !written[key].has(k));
    if (missing.length === 0) continue;
    const at = out.lastIndexOf(`[thresholds.${key}]`);
    if (at < 0) continue;
    const insertAt = out.findIndex((l, i) => i > at && l.trim().startsWith('['));
    const at2 = insertAt < 0 ? out.length : insertAt;
    out.splice(at2, 0, ...missing.map(([k, v]) => `${k} = ${v}`));
    changed = true;
  }

  return { text: out.join('\n'), changed };
}

function which(bin: string): boolean {
  const cmd = platform() === 'win32' ? 'where' : 'which';
  const p = Bun.spawnSync([cmd, bin], { stdout: 'pipe', stderr: 'pipe' });
  return p.exitCode === 0;
}

function run(argv: string[]): { code: number; out: string } {
  const p = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode ?? 1, out: `${p.stdout.toString()}${p.stderr.toString()}`.trim() };
}

export function doctorProblems(jsonText: string): string[] {
  try {
    const doc = JSON.parse(jsonText);
    const checks = doc?.data?.checks;
    if (!Array.isArray(checks)) return [];
    return checks.filter((c: { status?: string }) => c.status !== 'ok').map((c: { name?: string }) => c.name ?? '?');
  } catch {
    return [];
  }
}

function resConfigPath(home: string, env: Record<string, string | undefined>): string {
  if (platform() === 'win32') {
    return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'res', 'config.toml');
  }
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'res', 'config.toml');
}

export function sync(home: string = homedir(), log: (msg: string) => void = console.log): void {
  if (!which('res')) {
    log('res: not on PATH; skipping (device opt-in via pc-setup mise baseline)');
    return;
  }

  // 1. setup: idempotent; only needed when doctor reports missing pieces.
  const doctor = run(['res', 'doctor', '--json']);
  if (doctor.code !== 0) {
    log(`res: doctor failed (${doctor.out.split('\n')[0] ?? 'unknown'}); attempting res setup`);
  }
  const problems = doctorProblems(doctor.out);
  const needsSetup = problems.some((p) => ['config', 'scheduler', 'db_usable'].includes(p));
  if (needsSetup || !existsSync(resConfigPath(home, process.env))) {
    const r = run(['res', 'setup']);
    log(`res: setup -> exit ${r.code}${r.code === 0 ? '' : ` (${r.out.split('\n')[0]})`}`);
  }

  const configPath = resConfigPath(home, process.env);
  if (!existsSync(configPath)) {
    log(`res: config not found at ${configPath}; skipping observation merge`);
    return;
  }

  // 2. observation config merge
  let devicesConf = '';
  try {
    devicesConf = readFileSync(join(home, '.ssh', 'devices.conf'), 'utf8');
  } catch {
    // devices sync has not run on this device; ssh.hosts stay empty unless the
    // machine-local overlay provides them.
  }
  const desired: DesiredEntry[] = [
    ...selectInventoryRoots(home).map((r) => ({ kind: 'inventory.roots' as const, path: r.path, label: r.label })),
    ...deviceHostsFromSshConfig(devicesConf)
      .map((host) => ({ kind: 'ssh.hosts' as const, host, probe_command: SSH_PROBE_COMMAND })),
  ];

  const overlayPath = join(home, '.config', 'dotfiles', 'res', 'observe.local.toml');
  if (existsSync(overlayPath)) {
    desired.push(...parseOverlay(readFileSync(overlayPath, 'utf8')));
  }

  let configText = readFileSync(configPath, 'utf8');
  if (desired.length > 0) {
    const merged = mergeConfig(configText, desired, home);
    configText = merged.text;
    if (merged.added.length > 0) {
      writeFileSync(configPath, configText);
      log(`res: config merged +${merged.added.length} entr${merged.added.length === 1 ? 'y' : 'ies'} (${configPath})`);
    } else {
      log('res: observation config already converged');
    }
  }

  // 3. device margin thresholds (pc-setup ADR-0035). The thresholds are the
  // device's own contract, so they are converged as values rather than
  // appended as entries.
  const thresholds = thresholdsForDevice();
  if (thresholds) {
    const merged = mergeThresholds(configText, thresholds);
    if (merged.changed) {
      writeFileSync(configPath, merged.text);
      log(`res: thresholds converged to the device margin (${configPath})`);
    } else {
      log('res: device margin thresholds already converged');
    }
  }

  // 3. agent plugin installs (per-runtime, fail-open)
  for (const rt of RUNTIMES) {
    if (!which(rt.bin)) continue;
    for (const args of rt.argv) {
      const r = run([rt.bin, ...args]);
      const first = r.out.split('\n')[0] ?? '';
      log(`res: ${rt.bin} ${args.join(' ')} -> exit ${r.code}${r.code === 0 ? '' : ` (${first.slice(0, 120)})`}`);
    }
  }
}

if (import.meta.main) {
  try {
    sync();
  } catch (e) {
    // Convergence must never break bootstrap; report and exit 0.
    console.log(`res: sync skipped (${e instanceof Error ? e.message : e})`);
  }
}
