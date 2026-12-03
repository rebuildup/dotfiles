#!/usr/bin/env bun
/**
 * Tests for the Agent Router ↔ logical session bridge (dotfiles#275,
 * hoxay-plugins#476). Uses a stub `sessions` CLI — no real plugin state,
 * no Herdr/Rex contact.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adoptTaskSession,
  bindTaskNativeSession,
  continuePlanDetail,
  continuePlanSession,
  isLogicalSessionId,
  nativeResumeArgv,
  observeTaskExecution,
  resolveSessionsCli,
} from "./agent/sessions.ts";
import { ContractError } from "./agent/contract.ts";

const SES_ID = "ses_01ARZ3NDEKTSV4RRFFQ69G5FAV";

let dir: string;
let stubPath: string;
let logPath: string;
let savedCli: string | undefined;
let savedPath: string | undefined;
let savedHerdr: string | undefined;

function stubCli(body: string): void {
  // The log path is baked in: Bun.spawnSync children do not reliably see
  // env vars assigned after process start.
  writeFileSync(stubPath, `#!/usr/bin/env bash\necho "$@" >> ${JSON.stringify(logPath)}\n${body}\n`);
  chmodSync(stubPath, 0o755);
}

const OK_SESSION = `echo '{"ok":true,"session":{"id":"${SES_ID}","revision":7}}'`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sessions-bridge-"));
  stubPath = join(dir, "sessions-stub");
  logPath = join(dir, "calls.log");
  savedCli = process.env.AGENT_SESSIONS_CLI;
  savedPath = process.env.PATH;
  savedHerdr = process.env.HERDR_CLI;
  process.env.AGENT_SESSIONS_CLI = stubPath;
  // The plugin_root fallback must stay inert unless a test opts in via
  // HERDR_CLI — an inherited value could resolve a real plugin install.
  delete process.env.HERDR_CLI;
});

afterEach(() => {
  if (savedCli === undefined) delete process.env.AGENT_SESSIONS_CLI;
  else process.env.AGENT_SESSIONS_CLI = savedCli;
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

describe("isLogicalSessionId", () => {
  it("accepts ses_ + 26-char ULID, rejects everything else", () => {
    expect(isLogicalSessionId(SES_ID)).toBe(true);
    expect(isLogicalSessionId("ses_short")).toBe(false);
    expect(isLogicalSessionId("ses_01ARZ3NDEKTSV4RRFFQ69G5FAI")).toBe(false); // I not in ULID alphabet
    expect(isLogicalSessionId("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(false);
    expect(isLogicalSessionId("")).toBe(false);
  });
});

describe("resolveSessionsCli", () => {
  it("prefers AGENT_SESSIONS_CLI, falls back to PATH, null when absent", () => {
    stubCli(OK_SESSION);
    expect(resolveSessionsCli()).toBe(stubPath);
    delete process.env.AGENT_SESSIONS_CLI;
    process.env.PATH = dir;
    // no `sessions` binary in the isolated PATH
    expect(resolveSessionsCli()).toBeNull();
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
  });
});

describe("adoptTaskSession", () => {
  const ref = {
    taskId: "task-2026-01-01T00-00-00-000Z-abcd1234",
    attemptKey: "omp.openrouter##task-2026-01-01T00-00-00-000Z-abcd1234",
    runtime: "herdr",
    route: "omp.openrouter",
    cwd: "/tmp/work",
  };

  it("adopts with task/attempt external refs and route id", () => {
    stubCli(OK_SESSION);
    const id = adoptTaskSession(ref);
    expect(id).toBe(SES_ID);
    const [call] = calls();
    expect(call).toContain("adopt --from agent-router");
    expect(call).toContain(`--task ${ref.taskId}`);
    expect(call).toContain(`--attempt ${ref.attemptKey}`);
    expect(call).toContain("--runtime herdr");
    expect(call).toContain("--route omp.openrouter");
    expect(call).toContain("--cwd /tmp/work");
  });

  it("returns null when the CLI is absent (recording off, not an error)", () => {
    process.env.AGENT_SESSIONS_CLI = join(dir, "does-not-exist");
    process.env.PATH = dir;
    expect(adoptTaskSession(ref)).toBeNull();
    expect(observeTaskExecution({ ...ref, sessionId: SES_ID })).toBe(false);
  });

  it("returns null when the CLI fails", () => {
    stubCli("exit 1");
    expect(adoptTaskSession(ref)).toBeNull();
  });

  it("pins a session via --into and fails closed when it does not resolve", () => {
    stubCli(`${OK_SESSION}\n# show also hits this branch`);
    // show must return the session; adopt --into attaches refs to it.
    const pinned = adoptTaskSession({ ...ref, sessionId: SES_ID });
    expect(pinned).toBe(SES_ID);
    const logged = calls();
    expect(logged[0]).toBe(`show ${SES_ID}`);
    expect(logged[1]).toContain(`--into ${SES_ID}`);
    expect(logged[1]).toContain("--expected-revision 7");

    // Pinned session missing → ContractError, never a substitute session.
    stubCli("exit 1");
    expect(() => adoptTaskSession({ ...ref, sessionId: SES_ID })).toThrow(ContractError);
    // Malformed pin → ContractError before any CLI call.
    rmSync(logPath, { force: true });
    expect(() => adoptTaskSession({ ...ref, sessionId: "not-a-session" })).toThrow(ContractError);
    expect(calls()).toEqual([]);
  });

  it("fails closed when adopt --into fails or returns a different session", () => {
    // show resolves, but the adopt itself fails → ContractError (the old
    // code returned the pinned id anyway — the dotfiles#279 defect).
    stubCli(`if [ "$1" = "show" ]; then ${OK_SESSION}; else exit 1; fi`);
    expect(() => adoptTaskSession({ ...ref, sessionId: SES_ID })).toThrow(ContractError);

    // adopt reports ok but a DIFFERENT session id → ContractError.
    stubCli(`if [ "$1" = "show" ]; then ${OK_SESSION}; else echo '{"ok":true,"session":{"id":"ses_01ARZ3NDEKTSV4RRFFQ69G5FAJ","revision":8}}'; fi`);
    expect(() => adoptTaskSession({ ...ref, sessionId: SES_ID })).toThrow(ContractError);

    // adopt reports ok:false → ContractError.
    stubCli(`if [ "$1" = "show" ]; then ${OK_SESSION}; else echo '{"ok":false,"error":{"kind":"binding_conflict"}}'; fi`);
    expect(() => adoptTaskSession({ ...ref, sessionId: SES_ID })).toThrow(ContractError);
  });

  it("fails closed when a pinned sessionId cannot resolve the CLI at all (#295)", () => {
    // No AGENT_SESSIONS_CLI, no `sessions` on PATH, no herdr for the
    // plugin_root fallback — resolution returns null. Unpinned refs keep
    // the auxiliary "recording unavailable" contract; a PINNED session
    // must throw rather than silently dispatch without the binding.
    delete process.env.AGENT_SESSIONS_CLI;
    process.env.PATH = dir;
    expect(adoptTaskSession(ref)).toBeNull();
    expect(() => adoptTaskSession({ ...ref, sessionId: SES_ID })).toThrow(ContractError);
    // Malformed pin is still an identity error even with no CLI.
    expect(() => adoptTaskSession({ ...ref, sessionId: "not-a-session" })).toThrow(ContractError);
  });
});

describe("observeTaskExecution", () => {
  it("appends an execution with CAS revision and agent_router surface", () => {
    stubCli(`if [ "$1" = "show" ]; then ${OK_SESSION}; else echo '{"ok":true}'; fi`);
    const ok = observeTaskExecution({
      sessionId: SES_ID,
      taskId: "task-x",
      attemptKey: "omp.zen##task-x",
      runtime: "rex",
      route: "omp.zen",
      host: "mbp",
    });
    expect(ok).toBe(true);
    const [show, observe] = calls();
    expect(show).toBe(`show ${SES_ID}`);
    expect(observe).toContain(`observe ${SES_ID}`);
    expect(observe).toContain("--runtime rex");
    expect(observe).toContain("--host mbp");
    expect(observe).toContain("--surface agent_router");
    expect(observe).toContain("--external agent_router_attempt=omp.zen##task-x");
    expect(observe).toContain("--expected-revision 7");
  });
});

describe("native resume helpers (#279)", () => {
  const PLAN = `echo '{"ok":true,"session_id":"${SES_ID}","resume":[
    {"binding_id":"bnb_1","kind":"provider_session","session_namespace":"omp","session_ref":"/x/omp/sess-1.jsonl","resume_hint":{"strategy":"native_resume","argv_hint":null}},
    {"binding_id":"bnb_2","kind":"provider_session","session_namespace":"conversations:claude","session_ref":"abc","resume_hint":{"strategy":"native_resume","argv_hint":null}},
    {"binding_id":"bnb_3","kind":"native_run","session_namespace":"omp","session_ref":"run-9","resume_hint":{"strategy":"none"}}
  ]}'`;

  it("continuePlanSession parses only native_resume bindings", () => {
    stubCli(PLAN);
    const bindings = continuePlanSession(SES_ID);
    expect(bindings).toHaveLength(2);
    expect(bindings?.[0]?.sessionNamespace).toBe("omp");
    expect(bindings?.[0]?.sessionRef).toBe("/x/omp/sess-1.jsonl");
    expect(calls()[0]).toBe(`continue-plan ${SES_ID}`);
  });

  it("continuePlanSession returns null on CLI failure or bad payload", () => {
    stubCli("exit 1");
    expect(continuePlanSession(SES_ID)).toBeNull();
    stubCli(`echo '{"ok":true,"resume":"nope"}'`);
    expect(continuePlanSession(SES_ID)).toBeNull();
  });

  it("nativeResumeArgv maps only the omp namespace to --resume", () => {
    expect(nativeResumeArgv({ bindingId: "b", kind: "k", sessionNamespace: "omp", sessionRef: "sess-1" }))
      .toEqual(["--resume", "sess-1"]);
    expect(nativeResumeArgv({ bindingId: "b", kind: "k", sessionNamespace: "conversations:claude", sessionRef: "abc" }))
      .toBeNull();
    expect(nativeResumeArgv({ bindingId: "b", kind: "k", sessionNamespace: "herdr.agent_session:h p", sessionRef: "a:id:v" }))
      .toBeNull();
  });

  it("continuePlanDetail returns deduped portable context refs (#281)", () => {
    stubCli(`echo '{"ok":true,"resume":[
      {"binding_id":"b1","kind":"provider_session","session_namespace":"conversations:claude","session_ref":"abc","resume_hint":{"strategy":"native_resume"},
       "portable_context_refs":[{"kind":"handoff_record","value":"ho-1"},{"kind":"conversation_session","value":"claude:s1"}]},
      {"binding_id":"b2","kind":"provider_session","session_namespace":"omp","session_ref":"s2","resume_hint":{"strategy":"native_resume"},
       "portable_context_refs":[{"kind":"handoff_record","value":"ho-1"},{"kind":"external","value":"skip-me"}]}
    ]}'`);
    const plan = continuePlanDetail(SES_ID);
    expect(plan?.bindings).toHaveLength(2);
    expect(plan?.portableRefs).toEqual([
      { kind: "handoff_record", value: "ho-1" },
      { kind: "conversation_session", value: "claude:s1" },
    ]);
  });

  it("continuePlanDetail reads top-level portable_context_refs with empty resume (#285)", () => {
    stubCli(`echo '{"ok":true,"resume":[],"portable_context_refs":[{"kind":"handoff_record","value":"ho-top"},{"kind":"conversation_session","value":"claude:s9"},{"kind":"external","value":"skip"}]}'`);
    const plan = continuePlanDetail(SES_ID);
    expect(plan?.bindings).toHaveLength(0);
    expect(plan?.portableRefs).toEqual([
      { kind: "handoff_record", value: "ho-top" },
      { kind: "conversation_session", value: "claude:s9" },
    ]);
  });

  it("bindTaskNativeSession binds with CAS revision and observed source", () => {
    stubCli(`if [ "$1" = "show" ]; then ${OK_SESSION}; else echo '{"ok":true}'; fi`);
    expect(bindTaskNativeSession(SES_ID, "omp", "sess-1")).toBe(true);
    const [show, bind] = calls();
    expect(show).toBe(`show ${SES_ID}`);
    expect(bind).toContain(`bind ${SES_ID}`);
    expect(bind).toContain("--native omp=sess-1");
    expect(bind).toContain("--source observed");
    expect(bind).toContain("--expected-revision 7");

    stubCli("exit 1");
    expect(bindTaskNativeSession(SES_ID, "omp", "sess-1")).toBe(false);
    expect(bindTaskNativeSession("not-a-session", "omp", "x")).toBe(false);
  });
});
