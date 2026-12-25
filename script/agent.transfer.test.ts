#!/usr/bin/env bun
/**
 * Tests for cross-harness portable session transfer (dotfiles#291 /
 * hoxay-plugins#503): `agent-router task transfer <task-id> --harness <key>`.
 *
 * Each case spawns the real `script/agent.ts` CLI as a subprocess with a
 * private AGENT_STATE_DIR and stubbed boundaries — the sessions CLI
 * (AGENT_SESSIONS_CLI), the handoff CLI (AGENT_HANDOFF_CLI), and the
 * herdr binary (HERDR_CLI). Subprocess env isolation keeps fixtures out
 * of the developer's real agent state and herdr session (CodeRabbit
 * #292); no live herdr, no real plugin state.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..");
const AGENT_CLI = join(REPO, "script", "agent.ts");
const SES_ID = "ses_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "task-transfer-test-1";

let dir = "";
let saved: Record<string, string | undefined> = {};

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

function taskFixture(sessionId: string | undefined, paneId: string | null = "w-src:p9") {
  return {
    descriptor: {
      id: TASK_ID,
      route: "omp.mistral",
      model: "zai-glm-5-3-flash",
      prompt: "do the thing",
      class: "simple",
    },
    history: [],
    currentAttempt: {
      id: "attempt-t1",
      taskId: TASK_ID,
      route: { harness: "omp", provider: "mistral" },
      model: "zai-glm-5-3-flash",
      attemptNumber: 1,
      startedAt: new Date().toISOString(),
      status: "failed",
      runtime: "herdr",
      ...(paneId !== null ? { herdrPaneId: paneId } : {}),
      herdrWorkspaceId: "w-src",
      generation: 1,
      ...(sessionId !== undefined ? { sessionId } : {}),
    },
  };
}

function writeTaskState(stateDir: string, fixture: unknown): void {
  const tasksDir = join(stateDir, "tasks");
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(join(tasksDir, `${TASK_ID}.json`), JSON.stringify(fixture, null, 2));
}

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runTransfer(
  stateDir: string,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
  harness = "claude",
): RunResult {
  const proc = Bun.spawnSync(
    [process.execPath, AGENT_CLI, "task", "transfer", TASK_ID, "--harness", harness, ...args],
    {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
      env: { ...process.env, AGENT_STATE_DIR: stateDir, ...extraEnv },
    },
  );
  return {
    exitCode: proc.exitCode ?? -1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function stubAll(opts: { portableRefs?: unknown[]; promptText?: string | null } = {}) {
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
          get) echo '{"result":{"agent":{"name":"x","kind":"claude","pane_id":"p","status":"idle","interactive_ready":true}}}';;
          prompt) echo '{"result":{}}';;
          wait) echo '{"result":{"agent":{"agent_status":"done"}}}';;
          read) echo '{"result":{"output":"tail output"}}';;
        esac;;
    esac`);
}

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

describe("agent-router task transfer (#291)", () => {
  it("delivers materialized portable context to a fresh target-harness worker", () => {
    stubAll();
    const stateDir = join(dir, "state");
    writeTaskState(stateDir, taskFixture(SES_ID));
    const result = runTransfer(stateDir, ["--prompt", "continue please", "--cwd", "/tmp"]);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out.delivery).toBe("delivered");
    expect(out.sessionId).toBe(SES_ID);
    expect(out.handoffId).toBe("ho-new");
    expect(out.kind).toBe("claude");
    expect(out.workerName).toMatch(new RegExp(`^continue-${TASK_ID.slice(0, 8)}-claude-`));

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

  it("forwards harness isolation env onto the new surface when pinned", () => {
    stubAll();
    const stateDir = join(dir, "state");
    writeTaskState(stateDir, taskFixture(SES_ID));
    const result = runTransfer(stateDir, [], {
      CODEX_HOME: "/tmp/iso-codex",
      PI_CONFIG_DIR: "/tmp/iso-pi",
    });
    expect(result.exitCode).toBe(0);
    const ws = calls("herdr.log").find((c) => c.startsWith("workspace create"));
    expect(ws).toContain("--env CODEX_HOME=/tmp/iso-codex");
    expect(ws).toContain("--env PI_CONFIG_DIR=/tmp/iso-pi");
  });

  it("settles failed and reports honestly when the prompt is blocked", () => {
    stubAll();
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
    const stateDir = join(dir, "state");
    writeTaskState(stateDir, taskFixture(SES_ID));
    const result = runTransfer(stateDir);
    expect(result.exitCode).not.toBe(0);
    expect(calls("handoff.log").some((c) => c.includes("--outcome failed"))).toBe(true);
  });

  it("fails closed without portable refs, session, or source pane", () => {
    stubAll({ portableRefs: [] });
    const stateDir = join(dir, "state");
    writeTaskState(stateDir, taskFixture(SES_ID));
    let result = runTransfer(stateDir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("no portable context refs");

    stubAll();
    writeTaskState(stateDir, taskFixture(undefined));
    result = runTransfer(stateDir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("no logical session");

    writeTaskState(stateDir, taskFixture(SES_ID, null));
    result = runTransfer(stateDir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("no recorded source pane");
  });

  it("rejects harnesses without a herdr agent kind", () => {
    stubAll();
    const stateDir = join(dir, "state");
    writeTaskState(stateDir, taskFixture(SES_ID));
    const result = runTransfer(stateDir, [], {}, "agy");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("no herdr agent kind");
  });
});
