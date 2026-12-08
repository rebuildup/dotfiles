#!/usr/bin/env bun
/**
 * Tests for the Agent Router ↔ rebuildup.handoff bridge (dotfiles#281,
 * hoxay-plugins#494). Uses a stub `handoff` CLI — no real plugin state,
 * no Herdr contact.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPortableHandoff,
  portableHandoffPromptText,
  resolveHandoffCli,
  settlePortableHandoff,
} from "./agent/handoff.ts";

const SES_ID = "ses_01ARZ3NDEKTSV4RRFFQ69G5FAV";

let dir: string;
let stubPath: string;
let logPath: string;
let savedCli: string | undefined;
let savedPath: string | undefined;
let savedHerdr: string | undefined;

function stubCli(body: string): void {
  writeFileSync(stubPath, `#!/usr/bin/env bash\necho "$@" >> ${JSON.stringify(logPath)}\n${body}\n`);
  chmodSync(stubPath, 0o755);
}

const baseReq = {
  paneId: "w1:p1",
  sessionId: SES_ID,
  providerHint: "omp.zen",
  portableRefs: [
    { kind: "handoff_record", value: "ho-1" },
    { kind: "conversation_session", value: "claude:s1" },
    { kind: "external", value: "ignored" },
  ],
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "handoff-bridge-"));
  stubPath = join(dir, "handoff-stub");
  logPath = join(dir, "calls.log");
  savedCli = process.env.AGENT_HANDOFF_CLI;
  savedPath = process.env.PATH;
  savedHerdr = process.env.HERDR_CLI;
  process.env.AGENT_HANDOFF_CLI = stubPath;
  // The plugin_root fallback must stay inert unless a test opts in via
  // HERDR_CLI — an inherited value could resolve a real plugin install.
  delete process.env.HERDR_CLI;
});

afterEach(() => {
  if (savedCli === undefined) delete process.env.AGENT_HANDOFF_CLI;
  else process.env.AGENT_HANDOFF_CLI = savedCli;
  if (savedPath !== undefined) process.env.PATH = savedPath;
  if (savedHerdr === undefined) delete process.env.HERDR_CLI;
  else process.env.HERDR_CLI = savedHerdr;
  rmSync(dir, { recursive: true, force: true });
});

function calls(): string[] {
  try {
    return readFileSync(logPath, "utf-8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

describe("resolveHandoffCli", () => {
  it("prefers AGENT_HANDOFF_CLI, falls back to PATH, null when absent", () => {
    stubCli(`echo '{}'`);
    expect(resolveHandoffCli()).toBe(stubPath);
    delete process.env.AGENT_HANDOFF_CLI;
    process.env.PATH = dir;
    expect(resolveHandoffCli()).toBeNull();
  });
});

describe("createPortableHandoff", () => {
  it("maps portable refs to handoff payload flags and returns the record id", () => {
    stubCli(`echo '{"contract":"herdr-plugins.handoff/v1","command":"create","handoff":{"id":"ho-abc"}}'`);
    const id = createPortableHandoff(baseReq);
    expect(id).toBe("ho-abc");
    const call = calls()[0] ?? "";
    expect(call).toContain(`create w1:p1`);
    expect(call).toContain(`--session-id ${SES_ID}`);
    expect(call).toContain("--strategy portable_context");
    expect(call).toContain("--provider omp.zen");
    expect(call).toContain("--handoff ho-1");
    expect(call).toContain("--conversation claude:s1");
    expect(call).not.toContain("ignored");
  });

  it("returns null when the CLI is missing or create fails", () => {
    process.env.AGENT_HANDOFF_CLI = join(dir, "missing");
    expect(createPortableHandoff(baseReq)).toBeNull();
    stubCli("exit 1");
    expect(createPortableHandoff(baseReq)).toBeNull();
    stubCli(`echo '{"handoff":{}}'`);
    expect(createPortableHandoff(baseReq)).toBeNull();
  });
});

describe("portableHandoffPromptText", () => {
  it("returns prompt_text only from a dry-run payload", () => {
    stubCli(`echo '{"dry_run":true,"prompt_text":"CTX\\n\\nDo the thing"}'`);
    expect(portableHandoffPromptText("ho-1")).toBe("CTX\n\nDo the thing");
    expect(calls()[0]).toBe("execute ho-1 --dry-run");

    stubCli(`echo '{"dry_run":false,"prompt_text":"x"}'`);
    expect(portableHandoffPromptText("ho-1")).toBeNull();
    stubCli(`echo '{"dry_run":true}'`);
    expect(portableHandoffPromptText("ho-1")).toBeNull();
    stubCli("exit 1");
    expect(portableHandoffPromptText("ho-1")).toBeNull();
  });
});

describe("settlePortableHandoff", () => {
  it("settles with outcome and optional note; false on failure", () => {
    stubCli(`echo '{"outcome":"delivered","handoff":{"id":"ho-1"}}'`);
    expect(settlePortableHandoff("ho-1", "delivered")).toBe(true);
    expect(calls()[0]).toBe("settle ho-1 --outcome delivered");

    stubCli(`echo '{}'`);
    expect(settlePortableHandoff("ho-1", "failed", "boom")).toBe(true);
    expect(calls()[1]).toBe("settle ho-1 --outcome failed --note boom");

    stubCli("exit 1");
    expect(settlePortableHandoff("ho-1", "delivered")).toBe(false);
  });
});
