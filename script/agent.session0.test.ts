#!/usr/bin/env bun
/**
 * Session-0 boundary gate tests (pc-setup#520 / dotfiles#357 / pc-setup#529).
 *
 * Covers the fail-closed deployment state machine added per PR #358
 * review: a deployed boundary must NEVER silently return to the legacy
 * session-1 route. The matrix under test:
 *
 *   policy absent                    -> legacy (never deployed)
 *   policy {"state":"armed"}         -> relocate iff armed.json valid,
 *                                      refuse when missing/malformed
 *   policy {"state":"halted"}        -> refuse (safe stop)
 *   policy malformed/unknown state   -> refuse (fail closed)
 *
 * All file paths are injected into temp dirs, so these run on any
 * platform — no real ProgramData state is touched.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT_BOUNDARY_REFUSED,
  gateSession0Exec,
  loadBoundaryState,
  loadSession0Armed,
  type Session0Armed,
} from "./agent/session0";

const VALID_ARMED: Session0Armed = {
  version: 1,
  sshConfigPath: "C:\\ProgramData\\pc-setup\\exec-identity\\ssh_config",
  sshAlias: "agent-exec",
  expectedSid: "S-1-5-21-100-200-300-1001",
  remoteEntry: "C:\\repo\\script\\agent-remote.ts",
  bunPath: "C:\\ProgramData\\pc-setup\\exec-identity\\bun.exe",
};

function tmpdirWith(files: Record<string, string>): {
  dir: string;
  policy: string;
  armed: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "session0-gate-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return {
    dir,
    policy: join(dir, "boundary.json"),
    armed: join(dir, "armed.json"),
  };
}

describe("loadBoundaryState", () => {
  test("absent policy file -> legacy (never deployed)", () => {
    const { policy, dir } = tmpdirWith({});
    try {
      expect(loadBoundaryState(policy, () => false)).toBe("legacy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('state "armed" -> armed', () => {
    const { policy, dir } = tmpdirWith({
      "boundary.json": JSON.stringify({ version: 1, state: "armed" }),
    });
    try {
      expect(loadBoundaryState(policy, () => false)).toBe("armed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('state "halted" -> halted (safe stop)', () => {
    const { policy, dir } = tmpdirWith({
      "boundary.json": JSON.stringify({ version: 1, state: "halted" }),
    });
    try {
      expect(loadBoundaryState(policy, () => false)).toBe("halted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unreadable policy path (non-ENOENT) -> halted (fail closed)", () => {
    // A directory where the file should be makes readFileSync throw
    // EISDIR/EPERM/EACCES depending on platform — any non-ENOENT read
    // error on a present policy path must not reopen the legacy route.
    const dir = mkdtempSync(join(tmpdir(), "boundary-"));
    try {
      expect(loadBoundaryState(dir, () => false)).toBe("halted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("malformed JSON -> halted (fail closed, never legacy)", () => {
    const { policy, dir } = tmpdirWith({ "boundary.json": "{not json" });
    try {
      expect(loadBoundaryState(policy, () => false)).toBe("halted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unknown/missing state field -> halted (fail closed)", () => {
    for (const content of [
      JSON.stringify({ version: 1 }),
      JSON.stringify({ state: "disabled" }),
      JSON.stringify(null),
      '"armed"',
    ]) {
      const { policy, dir } = tmpdirWith({ "boundary.json": content });
      try {
        expect(loadBoundaryState(policy, () => false)).toBe("halted");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("absent policy + deployment marker -> halted (pc-setup#550)", () => {
    // boundary.json deleted AFTER -Activate: the registry marker proves
    // the boundary was deployed, so the missing policy file is a fault
    // and must fail closed — never silently reopen the legacy route.
    const { policy, dir } = tmpdirWith({});
    try {
      expect(loadBoundaryState(policy, () => true)).toBe("halted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deployment probe is not consulted when policy file exists", () => {
    // An existing boundary.json is authoritative on its own; the
    // registry probe must not run (or affect the result) for present
    // files — including the malformed -> halted path.
    const exploding = () => {
      throw new Error("probe must not be consulted");
    };
    const { policy, dir } = tmpdirWith({
      "boundary.json": JSON.stringify({ version: 1, state: "armed" }),
    });
    try {
      expect(loadBoundaryState(policy, exploding)).toBe("armed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const { policy: bad, dir: dir2 } = tmpdirWith({
      "boundary.json": "{not json",
    });
    try {
      expect(loadBoundaryState(bad, exploding)).toBe("halted");
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe("loadSession0Armed", () => {
  test("valid admission file parses", () => {
    const { armed, dir } = tmpdirWith({
      "armed.json": JSON.stringify(VALID_ARMED),
    });
    try {
      expect(loadSession0Armed(armed)).toEqual(VALID_ARMED);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("absent file -> null", () => {
    const { armed, dir } = tmpdirWith({});
    try {
      expect(loadSession0Armed(armed)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("malformed JSON -> null", () => {
    const { armed, dir } = tmpdirWith({ "armed.json": "{oops" });
    try {
      expect(loadSession0Armed(armed)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bad SID / missing fields -> null", () => {
    for (const bad of [
      { ...VALID_ARMED, expectedSid: "not-a-sid" },
      { ...VALID_ARMED, expectedSid: "S-1-5-21-x" },
      { ...VALID_ARMED, sshAlias: 42 },
      { sshConfigPath: "x" },
    ]) {
      const { armed, dir } = tmpdirWith({
        "armed.json": JSON.stringify(bad),
      });
      try {
        expect(loadSession0Armed(armed)).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe("gateSession0Exec", () => {
  const armedPath = "C:\\ProgramData\\pc-setup\\exec-identity\\armed.json";

  test("legacy -> legacy regardless of armed file", () => {
    expect(gateSession0Exec("legacy", VALID_ARMED, armedPath)).toEqual({
      action: "legacy",
    });
    expect(gateSession0Exec("legacy", null, armedPath)).toEqual({
      action: "legacy",
    });
  });

  test("halted -> refuse regardless of armed file (no legacy fallback)", () => {
    for (const armed of [VALID_ARMED, null]) {
      const gate = gateSession0Exec("halted", armed, armedPath);
      expect(gate.action).toBe("refuse");
      if (gate.action === "refuse") {
        expect(gate.reason).toContain("HALTED");
      }
    }
  });

  test("armed + valid admission -> relocate", () => {
    const gate = gateSession0Exec("armed", VALID_ARMED, armedPath);
    expect(gate.action).toBe("relocate");
    if (gate.action === "relocate") {
      expect(gate.armed.sshAlias).toBe("agent-exec");
    }
  });

  test("armed + missing/corrupt admission -> refuse (deployed but broken)", () => {
    const gate = gateSession0Exec("armed", null, armedPath);
    expect(gate.action).toBe("refuse");
    if (gate.action === "refuse") {
      expect(gate.reason).toContain("admission file");
    }
  });
});

describe("refusal contract", () => {
  test("EXIT_BOUNDARY_REFUSED is a nonzero, distinct code", () => {
    expect(EXIT_BOUNDARY_REFUSED).not.toBe(0);
    expect(EXIT_BOUNDARY_REFUSED).toBe(42);
  });
});
