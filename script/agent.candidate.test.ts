import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillGraphCandidate } from "./agent/exec";

function stateWith(versions: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "sg-candidate-"));
  for (const version of versions) {
    const dir = join(root, "pc-setup", "skill-graph-candidate", version);
    mkdirSync(dir, { recursive: true });
    const binary = join(dir, "skill-graph");
    writeFileSync(binary, "#!/bin/sh\necho skill-graph\n");
    chmodSync(binary, 0o755);
  }
  return root;
}

describe("skillGraphCandidate", () => {
  test("finds the newest installed candidate", () => {
    const root = stateWith(["1.0.0", "1.0.1"]);
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = root;
    try {
      const found = skillGraphCandidate();
      expect(found).toBe(join(root, "pc-setup", "skill-graph-candidate", "1.0.1", "skill-graph"));
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });

  test("returns nothing when no candidate is installed", () => {
    const root = stateWith([]);
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = root;
    try {
      expect(skillGraphCandidate()).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });
});
