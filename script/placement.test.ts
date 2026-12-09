import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decidePlacement,
  estimateNeedBytes,
  parseMarginGib,
  parsePlatform,
  parseVolumeFreeBytes,
  type DeviceState,
  GIB,
} from './placement.ts';

const device = (
  host: string,
  freeGib: number,
  marginGib: number,
  reachable = true,
): DeviceState => ({
  host,
  freeBytes: freeGib * GIB,
  marginBytes: marginGib * GIB,
  reachable,
});

describe('parseVolumeFreeBytes', () => {
  test('reads the capacity of a res status document', () => {
    const json = JSON.stringify({ data: { capacity: { volume_free_bytes: 42 * GIB } } });
    expect(parseVolumeFreeBytes(json)).toBe(42 * GIB);
  });

  test('returns null for a document without capacity', () => {
    expect(parseVolumeFreeBytes('{}')).toBeNull();
    expect(parseVolumeFreeBytes('not json')).toBeNull();
  });
});

describe('parseMarginGib', () => {
  test('reads the disk margin from a res config', () => {
    const config = [
      '[thresholds.disk]',
      'warn_free_gib = 30.0',
      'warn_free_pct = 10.0',
      '',
      '[thresholds.memory]',
      'warn_available_mib = 4096',
    ].join('\n');
    expect(parseMarginGib(config)).toBe(30);
  });

  test('returns null when the config has no disk threshold', () => {
    expect(parseMarginGib('[thresholds.memory]\nwarn_available_mib = 4096\n')).toBeNull();
  });

  test('ignores a commented-out threshold and reads the active one', () => {
    const config = [
      '[thresholds.disk]',
      '# warn_free_gib = 5',
      'warn_free_gib = 30',
    ].join('\n');
    expect(parseMarginGib(config)).toBe(30);
  });

  test('returns null when the disk threshold is only commented out', () => {
    expect(parseMarginGib('[thresholds.disk]\n# warn_free_gib = 5\n')).toBeNull();
  });

  test('reads an assignment that carries a trailing comment', () => {
    const config = ['[thresholds.disk]', 'warn_free_gib = 30.0 # operating margin'].join('\n');
    expect(parseMarginGib(config)).toBe(30);
  });
});

describe('parsePlatform', () => {
  test('reads the platform a device reports', () => {
    const json = JSON.stringify({ "environment": { platform: 'macos' } });
    expect(parsePlatform(json)).toBe('macos');
  });

  test('returns null for a document without a platform', () => {
    expect(parsePlatform('{}')).toBeNull();
    expect(parsePlatform('not json')).toBeNull();
  });
});

describe('decidePlacement', () => {
  test('keeps the job local when the local device stays above its margin', () => {
    const decision = decidePlacement([device('local', 40, 30), device('device-wsl', 150, 100)], 5 * GIB);
    expect(decision.choice).toBe('local');
    expect(decision.headroomBytes).toBe(5 * GIB);
  });

  test('moves the job when the local device would cross its margin', () => {
    const decision = decidePlacement(
      [device('local', 32, 30), device('device-wsl', 150, 100), device('device-windows', 50, 20)],
      10 * GIB,
    );
    expect(decision.choice).toBe('remote');
    expect(decision.host).toBe('device-wsl');
  });

  test('counts the job own consumption against the margin', () => {
    // 40 free, 30 margin: a 5 GiB job fits, a 20 GiB job does not.
    expect(decidePlacement([device('local', 40, 30)], 5 * GIB).choice).toBe('local');
    expect(decidePlacement([device('local', 40, 30)], 20 * GIB).choice).toBe('blocked');
  });

  test('blocks when no device can hold the job', () => {
    const decision = decidePlacement([device('local', 35, 30), device('device-wsl', 105, 100)], 20 * GIB);
    expect(decision.choice).toBe('blocked');
    expect(decision.reason).toContain('margin');
  });

  test('ignores unreachable and unknown-margin devices', () => {
    const decision = decidePlacement(
      [device('local', 10, 30), device('device-wsl', 150, 100, false), device('device-mac', 40, 0)],
      5 * GIB,
    );
    expect(decision.choice).toBe('blocked');
  });

  test('judges a remote by the margin the remote itself states', () => {
    // The remote's own config states 160 GiB, not the canonical 100 GiB:
    // a 10 GiB job must not qualify there, however much headroom the
    // canonical table would suggest.
    const decision = decidePlacement(
      [device('local', 10, 30), device('device-wsl', 150, 160)],
      10 * GIB,
    );
    expect(decision.choice).toBe('blocked');
  });
});

describe('estimateNeedBytes', () => {
  test('reports a repo without build output as no need', () => {
    const repo = mkdtempSync(join(tmpdir(), 'place-empty-'));
    expect(estimateNeedBytes(repo)).toBe(0);
    rmSync(repo, { recursive: true, force: true });
  });

  test('reports a failed measurement as unknown rather than zero', () => {
    const repo = mkdtempSync(join(tmpdir(), 'place-unmeasured-'));
    mkdirSync(join(repo, 'target'));
    // Zero would let the decision approve a job that does not fit.
    expect(estimateNeedBytes(repo, () => ({ code: 1, out: 'du: cannot access' }))).toBeNull();
    expect(estimateNeedBytes(repo, () => ({ code: 0, out: 'not-a-number' }))).toBeNull();
    rmSync(repo, { recursive: true, force: true });
  });

  test('measures a target directory when the measurement succeeds', () => {
    const repo = mkdtempSync(join(tmpdir(), 'place-measured-'));
    mkdirSync(join(repo, 'target'));
    expect(estimateNeedBytes(repo, () => ({ code: 0, out: '2048\t./target' }))).toBe(2048 * 1024);
    rmSync(repo, { recursive: true, force: true });
  });
});
