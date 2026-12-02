#!/usr/bin/env bun
/**
 * Tests for cross-harness portable session transfer (dotfiles#291 /
 * hoxay-plugins#503): `agent task transfer <task-id> --harness <key>`.
 *
 * Stubs the three external boundaries — the sessions CLI
 * (AGENT_SESSIONS_CLI), the handoff CLI (AGENT_HANDOFF_CLI), and the
 * herdr binary (HERDR_CLI) — plus real task-state files. No live herdr,
 * no real plugin state.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness } from "./agent/config.ts";

// task.ts binds TASK_STATE_DIR from agentStateDir() at module load, so the
// state root must be pinned BEFORE the modules are imported. Dynamic
// imports keep this file's fixtures out of the developer's real
// ~/.local/state/agent (CodeRabbit #292).
let saveTaskState: (typeof import("./agent/task.ts"))["saveTaskState"];
let transferTaskSession: (typeof import("./agent/transfer.ts"))["transferTaskSession"];
let stateRoot = "";
const savedAgentStateDir = process.env.AGENT_STATE_DIR;

const SES_ID = "ses_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "task-transfer-test-1";

let dir: string;
let saved: Record<string, string | undefined>;

const ENV_KEYS = [
  "AGENT_SESSIONS_CLI",
  "AGENT_HANDOFF_CLI",
  "HERDR_CLI",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
] as const;

function stub(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

function logFile(name: string): string {
  return join(dir, name);
}

function calls(name: string): string[] {
  try {
    return readFileSync(logFile(name), "utf-8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const harness = (key: string): Harness => ({
  key,
  label: key,
  command: key,
  adapter: key === "omp" ? "omp" : key === "opencode" ? "opencode" : "anthropic",
  env: {},
});

function taskState(sessionId: string | undefined) {
  return {
    descriptor: {
      id: TASK_ID,
      route: "omp.mistral",
      model: "zai-glm-5-3-flash",
      prompt: "do the thing",
      class: "simple" as const,
    },
    history: [],
    currentAttempt: {
      id: "attempt-t1",
      taskId: TASK_ID,
      route: { harness: "omp", provider: "mistral" },
      model: "zai-glm-5-3-flash",
      attemptNumber: 1,
      startedAt: new Date().toISOString(),
      status: "failed" as const,
      runtime: "herdr" as const,
      herdrPaneId: "w-src:p9",
      herdrWorkspaceId: "w-src",
      generation: 1,
      ...(sessionId !== undefined ? { sessionId } : {}),
    },
  };
}

beforeAll(async () => {
  stateRoot = mkdtempSync(join(tmpdir(), "transfer-state-"));
  process.env.AGENT_STATE_DIR = stateRoot;
  ({ saveTaskState } = await import("./agent/task.ts"));
  ({ transferTaskSession } = await import("./agent/transfer.ts"));
});

afterAll(() => {
  if (savedAgentStateDir === undefined) delete process.env.AGENT_STATE_DIR;
  else process.env.AGENT_STATE_DIR = savedAgentStateDir;
  rmSync(stateRoot, { recursive: true, force: true });
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "transfer-test-"));
  saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

function stubAll(opts: { portableRefs?: unknown[]; promptText?: string | null; agentSession?: boolean } = {}) {
  const portableRefs = opts.portableRefs ?? [{ kind: "handoff_record", value: "ho-src" }];
  process.env.AGENT_SESSIONS_CLI = stub("sessions-stub", `
    echo "$@" >> ${JSON.stringify(logFile("sessions.log"))}
    case "$1" in
      continue-plan) echo '{"ok":true,"resume":[],"portable_context_refs":${JSON.stringify(portableRefs)}}';;
      show) echo '{"ok":true,"session":{"id":"${SES_ID}","revision":3}}';;
      observe|bind) echo '{"ok":true}';;
      *) exit 1;;
    esac`);
  process.env.AGENT_HANDOFF_CLI = stub("handoff-stub", `
    echo "$@" >> ${JSON.stringify(logFile("handoff.log"))}
    case "$1" in
      create) echo '{"handoff":{"id":"ho-new"}}';;
      execute) echo '{"dry_run":true,"prompt_text":${JSON.stringify(opts.promptText === undefined ? "MATERIALIZED\\n\\nCTX" : opts.promptText ?? "")}}';;
      settle) echo '{"ok":true}';;
      *) exit 1;;
    esac`);
  process.env.HERDR_CLI = stub("herdr-stub", `
    echo "$@" >> ${JSON.stringify(logFile("herdr.log"))}
    case "$1" in
      --version) echo "herdr 0.0.0-test";;
      workspace) echo '{"result":{"workspace":{"workspace_id":"w-transfer"},"root_pane":{"pane_id":"w-transfer:p1","agent_status":"idle"},"tab":{"tab_id":"w-transfer:t1"}}}';;
      agent)
        case "$2" in
          start) echo '{"agent":{"name":"'"$3"'"}}';;
          get) echo '{"result":{"agent":{"name":"x","kind":"claude","pane_id":"p","status":"idle","interactive_ready":true${opts.agentSession ? ',"agent_session":{"kind":"id","value":"native-1"}' : ""}}}}';;
          prompt) echo '{"result":{}}';;
          wait) echo '{"result":{"agent":{"agent_status":"done"}}}';;
          read) echo '{"result":{"output":"tail output"}}';;
        esac;;
    esac`);
}

describe("transferTaskSession (#291)", () => {
  it("delivers materialized portable context to a fresh target-harness worker", async () => {
    stubAll();
    saveTaskState(TASK_ID, taskState(SES_ID));
    const result = await transferTaskSession(TASK_ID, harness("claude"), {
      harness: "claude",
      prompt: "continue please",
      cwd: "/tmp",
      observeMs: null,
    });
    expect(result.delivery).toBe("delivered");
    expect(result.sessionId).toBe(SES_ID);
    expect(result.handoffId).toBe("ho-new");
    expect(result.kind).toBe("claude");
    expect(result.workerName).toMatch(/^continue-task-tra-claude-/);

    // handoff: create with portable refs → dry-run materialize → settle delivered
    const h = calls("handoff.log");
    expect(h[0]).toContain("create w-src:p9");
    expect(h[0]).toContain(`--session-id ${SES_ID}`);
    expect(h[0]).toContain("--handoff ho-src");
    expect(h[1]).toBe("execute ho-new --dry-run");
    expect(h[2]).toContain("settle ho-new --outcome delivered");

    // herdr: new workspace + agent start --kind claude + prompt with materialized text
    const hr = calls("herdr.log");
    expect(hr.some((c) => c.startsWith("workspace create"))).toBe(true);
    const start = hr.find((c) => c.startsWith("agent start"));
    expect(start).toContain("--kind claude");
    expect(start).toContain("--pane w-transfer:p1");
    // The prompt arg embeds real newlines, so assert on the raw log.
    const herdrLog = readFileSync(logFile("herdr.log"), "utf-8");
    expect(herdrLog).toContain("MATERIALIZED");
    expect(herdrLog).toContain("continue please");

    // sessions: continue-plan + observe execution on the same logical session
    const s = calls("sessions.log");
    expect(s[0]).toBe(`continue-plan ${SES_ID}`);
    expect(s.some((c) => c.startsWith(`observe ${SES_ID}`))).toBe(true);
  });

  it("forwards harness isolation env onto the new surface when pinned", async () => {
    stubAll();
    process.env.CODEX_HOME = "/tmp/iso-codex";
    process.env.PI_CONFIG_DIR = "/tmp/iso-pi";
    saveTaskState(TASK_ID, taskState(SES_ID));
    await transferTaskSession(TASK_ID, harness("claude"), {
      harness: "claude", prompt: null, cwd: "/tmp", observeMs: null,
    });
    const ws = calls("herdr.log").find((c) => c.startsWith("workspace create"));
    expect(ws).toContain("--env CODEX_HOME=/tmp/iso-codex");
    expect(ws).toContain("--env PI_CONFIG_DIR=/tmp/iso-pi");
  });

  it("settles failed and reports honestly when the prompt is blocked", async () => {
    stubAll();
    // herdr prompt reports agent_blocked
    process.env.HERDR_CLI = stub("herdr-blocked", `
      echo "$@" >> ${JSON.stringify(logFile("herdr.log"))}
      case "$1" in
        --version) echo "herdr 0.0.0-test";;
        workspace) echo '{"result":{"workspace":{"workspace_id":"w"},"root_pane":{"pane_id":"w:p1","agent_status":"idle"},"tab":{"tab_id":"w:t1"}}}';;
        agent)
          case "$2" in
            start) echo '{"agent":{"name":"'"$3"'"}}';;
            get) echo '{"result":{"agent":{"name":"x","kind":"claude","pane_id":"p","status":"blocked","interactive_ready":true}}}';;
            prompt) echo '{"error":{"code":"agent_blocked","message":"blocked"}}' >&2; exit 1;;
          esac;;
      esac`);
    saveTaskState(TASK_ID, taskState(SES_ID));
    const result = await transferTaskSession(TASK_ID, harness("claude"), {
      harness: "claude", prompt: null, cwd: "/tmp", observeMs: null,
    });
    expect(result.delivery).toBe("failed");
    expect(calls("handoff.log").some((c) => c.includes("--outcome failed"))).toBe(true);
  });

  it("fails closed without portable refs, session, or source pane", async () => {
    stubAll({ portableRefs: [] });
    saveTaskState(TASK_ID, taskState(SES_ID));
    await expect(
      transferTaskSession(TASK_ID, harness("claude"), {
        harness: "claude", prompt: null, cwd: "/tmp", observeMs: null,
      }),
    ).rejects.toThrow(/no portable context refs/);

    stubAll();
    saveTaskState(TASK_ID, taskState(undefined));
    await expect(
      transferTaskSession(TASK_ID, harness("claude"), {
        harness: "claude", prompt: null, cwd: "/tmp", observeMs: null,
      }),
    ).rejects.toThrow(/no logical session/);

    saveTaskState(TASK_ID, {
      ...taskState(SES_ID),
      currentAttempt: { ...taskState(SES_ID).currentAttempt!, herdrPaneId: undefined },
    });
    await expect(
      transferTaskSession(TASK_ID, harness("claude"), {
        harness: "claude", prompt: null, cwd: "/tmp", observeMs: null,
      }),
    ).rejects.toThrow(/no recorded source pane/);
  });

  it("rejects harnesses without a herdr agent kind", async () => {
    stubAll();
    saveTaskState(TASK_ID, taskState(SES_ID));
    await expect(
      transferTaskSession(TASK_ID, harness("agy"), {
        harness: "agy", prompt: null, cwd: "/tmp", observeMs: null,
      }),
    ).rejects.toThrow(/no herdr agent kind/);
  });
});
