import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, hashRulesDir, readAdoptionState, resolveConfigDir } from "./guard-sync.ts";

const cleanups: string[] = [];

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "guard-sync-test-"));
  cleanups.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

describe("resolveConfigDir", () => {
  test("GUARD_CONFIG_DIR wins over XDG and HOME", () => {
    const dir = tmp();
    expect(
      resolveConfigDir({
        GUARD_CONFIG_DIR: dir,
        XDG_CONFIG_HOME: "/xdg",
        HOME: "/home/u",
      } as NodeJS.ProcessEnv),
    ).toBe(dir);
  });

  test("XDG_CONFIG_HOME is used before the OS default", () => {
    expect(
      resolveConfigDir({
        XDG_CONFIG_HOME: "/xdg",
        HOME: "/home/u",
      } as NodeJS.ProcessEnv),
    ).toBe(join("/xdg", "guard"));
  });
});

describe("hashRulesDir", () => {
  test("hash is stable and counts only .json rule files", () => {
    const dir = tmp();
    mkdirSync(join(dir, "code"), { recursive: true });
    writeFileSync(join(dir, "code", "a.json"), '{"schema_version":1}');
    writeFileSync(join(dir, "README.md"), "not a rule");
    const first = hashRulesDir(dir);
    const second = hashRulesDir(dir);
    expect(first.sha256).toBe(second.sha256);
    expect(first.ruleFileCount).toBe(1);
  });

  test("content changes change the hash", () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.json"), '{"schema_version":1}');
    const before = hashRulesDir(dir).sha256;
    writeFileSync(join(dir, "a.json"), '{"schema_version":1,"x":1}');
    expect(hashRulesDir(dir).sha256).not.toBe(before);
  });
});

describe("readAdoptionState", () => {
  test("missing state file defaults to pending", () => {
    const dir = tmp();
    expect(readAdoptionState(dir).adoption).toBe("pending");
  });

  test("managed state round-trips", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ schema_version: 1, adoption: "managed", reason: null, updated_at: "t" }),
    );
    expect(readAdoptionState(dir).adoption).toBe("managed");
  });

  test("invalid state file falls back to pending", () => {
    const dir = tmp();
    writeFileSync(join(dir, "state.json"), "not json");
    expect(readAdoptionState(dir).adoption).toBe("pending");
  });
});

describe("check", () => {
  function fakeGuardBin(): string {
    const bin = tmp();
    writeFileSync(join(bin, "guard"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return bin;
  }

  function checkEnv(configDir: string, pathDir: string): NodeJS.ProcessEnv {
    return {
      GUARD_CONFIG_DIR: configDir,
      PATH: `${pathDir}:/usr/bin:/bin`,
    } as NodeJS.ProcessEnv;
  }

  test("recorded pending adoption skips instead of failing", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        schema_version: 1,
        adoption: "pending",
        reason: "upstream rules catalog is not published yet",
        updated_at: "t",
      }),
    );
    expect(check(checkEnv(dir, fakeGuardBin()))).toBe(0);
  });

  test("missing state file with guard on PATH still fails", () => {
    const dir = tmp();
    expect(check(checkEnv(dir, fakeGuardBin()))).toBe(1);
  });

  test("managed adoption missing artifacts fails", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ schema_version: 1, adoption: "managed", reason: null, updated_at: "t" }),
    );
    expect(check(checkEnv(dir, fakeGuardBin()))).toBe(1);
  });
});
