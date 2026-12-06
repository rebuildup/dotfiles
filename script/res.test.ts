import { describe, expect, test } from 'bun:test';
import { platform } from 'node:os';
import { join, resolve } from 'node:path';
import {
  deviceHostsFromSshConfig,
  doctorProblems,
  existingKeys,
  mergeConfig,
  mergeThresholds,
  parseOverlay,
  selectInventoryRoots,
  thresholdsForDevice,
} from './res.ts';

const HOME = platform() === 'win32' ? 'C:\\home\\tester' : '/home/tester';
const homePath = (...segs: string[]) => resolve(join(HOME, ...segs));

describe('selectInventoryRoots', () => {
  test('keeps only existing directories and drops nested duplicates', () => {
    const existing = new Set([
      homePath('src'),
      homePath('AppData'),
      homePath('AppData', 'Local', 'mise'),
    ]);
    const roots = selectInventoryRoots(HOME, [
      { path: '~/src', label: 'src' },
      { path: '~/Desktop', label: 'desktop' },
      { path: '~/AppData', label: 'appdata' },
      { path: '~/AppData/Local/mise', label: 'mise' },
    ], (p) => existing.has(p));
    expect(roots.map((r) => r.path)).toEqual(['~/src', '~/AppData']);
  });

  test('returns empty when nothing exists', () => {
    expect(selectInventoryRoots(HOME, [{ path: '~/nope' }], () => false)).toEqual([]);
  });

  test('canonical candidates never select the whole AppData bucket', () => {
    const roots = selectInventoryRoots(HOME, undefined, () => true);
    expect(roots.map((r) => r.path)).not.toContain('~/AppData');
    expect(roots.map((r) => r.path)).toContain('~/AppData/Local/wsl');
  });
});

describe('deviceHostsFromSshConfig', () => {
  test('collects device-* aliases and excludes rex-* duplicates', () => {
    const conf = [
      'Host device-mac',
      '  HostName 100.83.203.34',
      'Host rex-mac',
      '  HostName 100.83.203.34',
      'Host device-windows device-wsl',
      'Host *',
    ].join('\n');
    expect(deviceHostsFromSshConfig(conf)).toEqual(['device-mac', 'device-windows', 'device-wsl']);
  });
});

describe('mergeConfig', () => {
  const base = [
    'schema_version = 1',
    '',
    '[identity]',
    'device_id = "abc"',
    '',
    '[[inventory.roots]]',
    'path = "~/Desktop"',
    'label = "desktop"',
    '',
    '[[ssh.hosts]]',
    'host = "wsl-ubuntu"',
    'probe_command = "true"',
    '',
  ].join('\n');

  test('appends missing entries and preserves existing content', () => {
    const { text, added } = mergeConfig(base, [
      { kind: 'inventory.roots', path: '~/src', label: 'src' },
      { kind: 'inventory.roots', path: '~/Desktop', label: 'desktop' },
      { kind: 'ssh.hosts', host: 'device-mac', probe_command: 'echo ok' },
      { kind: 'ssh.hosts', host: 'wsl-ubuntu' },
    ], HOME);
    expect(added).toHaveLength(2);
    expect(text).toContain('device_id = "abc"');
    expect(text).toContain('path = "~/Desktop"');
    expect(text).toContain('[[inventory.roots]]\npath = "~/src"\nlabel = "src"');
    expect(text).toContain('[[ssh.hosts]]\nhost = "device-mac"\nprobe_command = "echo ok"');
    // existing wsl-ubuntu host not duplicated
    expect(text.match(/host = "wsl-ubuntu"/g)).toHaveLength(1);
  });

  test('is idempotent on second merge', () => {
    const once = mergeConfig(base, [
      { kind: 'inventory.roots', path: '~/src' },
      { kind: 'ssh.hosts', host: 'device-mac' },
    ], HOME);
    const twice = mergeConfig(once.text, [
      { kind: 'inventory.roots', path: '~/src' },
      { kind: 'ssh.hosts', host: 'device-mac' },
    ], HOME);
    expect(twice.added).toHaveLength(0);
    expect(twice.text).toBe(once.text);
  });

  test('matches existing roots written as absolute paths', () => {
    const abs = homePath('src');
    const cfg = `schema_version = 1\n\n[[inventory.roots]]\npath = "${abs}"\n`;
    const { added } = mergeConfig(cfg, [{ kind: 'inventory.roots', path: '~/src' }], HOME);
    expect(added).toHaveLength(0);
  });
});

describe('parseOverlay', () => {
  test('parses inventory and ssh blocks', () => {
    const frag = [
      '[[inventory.roots]]',
      'path = "D:/extra/projects"',
      'label = "extra"',
      '',
      '[[ssh.hosts]]',
      'host = "xserver"',
      'probe_command = "hostname"',
    ].join('\n');
    expect(parseOverlay(frag)).toEqual([
      { kind: 'inventory.roots', path: 'D:/extra/projects', label: 'extra' },
      { kind: 'ssh.hosts', host: 'xserver', probe_command: 'hostname' },
    ]);
  });
});

describe('device margin thresholds', () => {
  test('exposes a margin contract for every managed device', () => {
    for (const os of ['win32', 'darwin', 'linux']) {
      const t = thresholdsForDevice(os);
      expect(t).not.toBeNull();
      expect(t!.disk.warn_free_gib).toBeDefined();
      expect(t!.memory.warn_available_mib).toBeDefined();
    }
    expect(thresholdsForDevice('freebsd')).toBeNull();
  });

  test('sets the managed keys and preserves the rest of the config', () => {
    const base = [
      '[thresholds.disk]',
      'warn_free_gib = 20.0',
      'warn_free_pct = 10.0',
      '',
      '[thresholds.memory]',
      'warn_available_mib = 2048',
      '',
      '[notification]',
      'min_check_interval_minutes = 15',
      '',
    ].join('\n');
    const { text, changed } = mergeThresholds(base, thresholdsForDevice('darwin')!);
    expect(changed).toBe(true);
    expect(text).toContain('warn_free_gib = 30.0');
    expect(text).toContain('warn_free_pct = 10.0');
    expect(text).toContain('warn_available_mib = 4096');
    expect(text).toContain('warn_available_pct = 20.0');
    expect(text).toContain('min_check_interval_minutes = 15');
  });

  test('is idempotent and creates a missing section', () => {
    const base = '[thresholds.disk]\nwarn_free_gib = 20.0\n';
    const once = mergeThresholds(base, thresholdsForDevice('darwin')!);
    expect(once.changed).toBe(true);
    expect(once.text).toContain('[thresholds.memory]');
    const twice = mergeThresholds(once.text, thresholdsForDevice('darwin')!);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });

  test('never lowers a threshold below the device margin', () => {
    const win = thresholdsForDevice('win32')!;
    const mac = thresholdsForDevice('darwin')!;
    expect(Number(win.disk.warn_free_gib)).toBe(20);
    expect(Number(mac.disk.warn_free_gib)).toBe(30);
    expect(Number(win.memory.warn_available_mib)).toBe(4096);
    expect(Number(mac.memory.warn_available_mib)).toBe(4096);
  });
});

describe('doctorProblems', () => {
  test('reports non-ok checks', () => {
    const json = JSON.stringify({ data: { checks: [
      { name: 'cli_version', status: 'ok' },
      { name: 'scheduler', status: 'missing' },
    ] } });
    expect(doctorProblems(json)).toEqual(['scheduler']);
  });

  test('tolerates malformed output', () => {
    expect(doctorProblems('not json')).toEqual([]);
  });
});

describe('existingKeys', () => {
  test('scopes keys to their section', () => {
    const cfg = [
      '[[inventory.roots]]',
      'path = "~/a"',
      '[[ssh.hosts]]',
      'host = "h1"',
      '[[collection.system]]',
      'enabled = true',
    ].join('\n');
    expect([...existingKeys(cfg, 'inventory.roots')]).toEqual(['~/a']);
    expect([...existingKeys(cfg, 'ssh.hosts')]).toEqual(['h1']);
  });
});
