/**
 * Cross-harness portable context transfer (dotfiles#291 /
 * hoxay-plugins#503): continue a task's logical session on a DIFFERENT
 * harness than the one its route dispatched.
 *
 * The Agent Router's task dispatch is omp-adapter-only, so a session
 * whose worker died cannot resume in-task onto claude/codex/opencode/
 * dsh/vibe. This command productizes the #500 RC flow: materialize the
 * session's portable context refs through the handoff plugin, start a
 * fresh herdr agent of the TARGET harness kind, deliver the materialized
 * prompt text as its first prompt, then settle the record. The plugin
 * never launches anything; the router stays the executor, and context
 * crosses harnesses as references — never transcript copies.
 *
 * Delivery honesty: `delivered` is settled only when herdr accepted the
 * prompt (no blocked/stalled/transport verdict). Provider quota or
 * billing failures happen INSIDE the turn afterwards — they are reported
 * through the worker's observed agent status and raw output tail, never
 * folded into the delivery verdict.
 */

import { randomUUID } from "node:crypto";
import { ContractError } from "./contract.ts";
import { createPortableHandoff, portableHandoffPromptText, settlePortableHandoff } from "./handoff.ts";
import { getAgent, type AgentKind } from "./herdr.ts";
import { runtimeAdapter, type WorkerHandle } from "./runtime.ts";
import { bindTaskNativeSession, continuePlanDetail, observeTaskExecution } from "./sessions.ts";
import type { TaskTransferOptions } from "./args.ts";
import { loadTaskState, type TaskAttempt } from "./task.ts";
import type { Harness } from "./config.ts";

const TRANSFERABLE_KINDS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "opencode",
  "omp",
  "dsh",
  "vibe",
]);

/** Harness config/auth root vars pinned by scripts/herdr-isolated.sh
 *  (hoxay-plugins#505). When present in the router's own environment
 *  (i.e. the whole herdr server runs under the isolated wrapper), they
 *  are forwarded onto the new surface explicitly so the target harness
 *  cannot resolve real profiles even if pane env were ever sanitized. */
const ISOLATION_ENV_VARS = [
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
] as const;

export interface TaskTransferResult {
  taskId: string;
  sessionId: string;
  handoffId: string;
  kind: AgentKind;
  workerName: string;
  agentName: string;
  surfaceId: string;
  paneId: string;
  delivery: "delivered" | "failed";
  /** Agent status observed after the optional wait; verbatim herdr state. */
  agentStatus?: string;
  /** Raw agent output tail when --observe was used; never parsed. */
  outputTail?: string;
}

function attemptRuntimeKind(attempt: TaskAttempt): "herdr" | "rex" {
  return attempt.runtime === "rex" ? "rex" : "herdr";
}

/**
 * Transfer `taskId`'s logical session onto `harness` via portable
 * context. Throws ContractError on every fail-closed prerequisite;
 * returns the delivery verdict otherwise.
 */
export async function transferTaskSession(
  taskId: string,
  target: Harness,
  opts: TaskTransferOptions,
): Promise<TaskTransferResult> {
  const state = loadTaskState(taskId);
  const attempt = state?.currentAttempt ?? state?.history.at(-1) ?? null;
  if (attempt === null) {
    throw new ContractError("state", `no attempt recorded for task '${taskId}'`);
  }
  if (attemptRuntimeKind(attempt) !== "herdr") {
    throw new ContractError(
      "state",
      `task '${taskId}' ran on runtime '${attempt.runtime ?? "herdr"}'; portable transfer requires a herdr attempt`,
    );
  }
  const sessionId = attempt.sessionId;
  if (sessionId === undefined) {
    throw new ContractError(
      "state",
      `task '${taskId}' has no logical session; portable transfer needs session context`,
    );
  }
  if (attempt.herdrPaneId === undefined) {
    throw new ContractError(
      "state",
      `task '${taskId}' attempt has no recorded source pane; handoff create requires a live pane snapshot`,
    );
  }
  if (!TRANSFERABLE_KINDS.has(target.key)) {
    throw new ContractError(
      "state",
      `harness '${target.key}' has no herdr agent kind; transferable harnesses: ${[...TRANSFERABLE_KINDS].sort().join(", ")}`,
    );
  }
  const kind = target.key as AgentKind;

  const plan = continuePlanDetail(sessionId);
  if (plan === null || plan.portableRefs.length === 0) {
    throw new ContractError(
      "state",
      `logical session '${sessionId}' has no portable context refs; nothing to transfer`,
    );
  }

  const handoffId = createPortableHandoff({
    paneId: attempt.herdrPaneId,
    sessionId,
    providerHint: target.key,
    portableRefs: plan.portableRefs,
    note: `Agent Router portable transfer of task ${taskId} to harness '${target.key}'`,
  });
  if (handoffId === null) {
    throw new ContractError(
      "state",
      "handoff record creation failed — the source pane must still be live for `handoff create`",
    );
  }

  const promptText = portableHandoffPromptText(handoffId);
  const userPrompt = opts.prompt?.trim();
  const fullPrompt =
    promptText === null
      ? null
      : userPrompt !== undefined && userPrompt !== ""
        ? `${promptText}\n\n${userPrompt}`
        : promptText;
  if (fullPrompt === null) {
    settlePortableHandoff(handoffId, "failed", "prompt materialization failed");
    throw new ContractError("state", "handoff prompt materialization failed");
  }

  const adapter = runtimeAdapter("herdr");
  const available = await adapter.checkAvailable();
  if (!available.available) {
    settlePortableHandoff(handoffId, "failed", "herdr runtime unavailable");
    throw new ContractError(
      "state",
      `herdr is not available (${available.error ?? "unknown"}); portable transfer requires herdr`,
    );
  }

  const cwd = opts.cwd ?? process.cwd();
  const isolationEnv: Record<string, string> = {};
  for (const key of ISOLATION_ENV_VARS) {
    const value = process.env[key];
    if (value !== undefined && value !== "") isolationEnv[key] = value;
  }

  const workerName = `continue-${taskId.slice(0, 8)}-${target.key}-${randomUUID().slice(0, 8)}`;
  let handle: WorkerHandle;
  try {
    const surface = await adapter.createSurface(cwd, `continue-${taskId.slice(0, 8)}`, isolationEnv);
    // A fresh surface's root pane is normally present; fall back to an
    // explicit split when herdr reports none.
    const paneId = surface.paneId !== ""
      ? surface.paneId
      : (await adapter.createPane(surface.surfaceId, { cwd, split: "right", noFocus: true, env: isolationEnv })).paneId;
    handle = await adapter.startWorker(surface, paneId, {
      workerName,
      kind,
      options: [],
      env: isolationEnv,
    });
  } catch (error) {
    settlePortableHandoff(handoffId, "failed", "target worker start failed");
    throw error;
  }

  const prompt = await adapter.promptWorker(handle, fullPrompt, {});
  const delivered = prompt.blocked !== true && prompt.stalled !== true;
  const failureNote = prompt.blocked === true
    ? "agent_blocked"
    : prompt.errorCode ?? "prompt_stalled";
  settlePortableHandoff(
    handoffId,
    delivered ? "delivered" : "failed",
    delivered ? undefined : `prompt not accepted (${failureNote})`,
  );

  // The transferred worker is a new execution on the SAME logical
  // session; its herdr-reported native session binds under the target
  // harness's own namespace (not omp-resumable — honest).
  observeTaskExecution({
    sessionId,
    taskId,
    attemptKey: `${attempt.id}:transfer:${target.key}`,
    runtime: "herdr",
    route: target.key,
    cwd,
    note: `portable context transfer of task ${taskId} to harness '${target.key}'`,
  });
  void recordTransferNativeSession(sessionId, handle.id);

  const result: TaskTransferResult = {
    taskId,
    sessionId,
    handoffId,
    kind,
    workerName: handle.id,
    agentName: handle.id,
    surfaceId: handle.surfaceId ?? "",
    paneId: handle.paneId ?? "",
    delivery: delivered ? "delivered" : "failed",
  };

  if (opts.observeMs !== undefined && opts.observeMs !== null && opts.observeMs > 0) {
    const waited = await adapter.waitWorker(handle, opts.observeMs);
    const agent = await getAgent(handle.id).catch(() => null);
    result.agentStatus = agent?.status ?? waited.reason;
    const read = await adapter.readWorker(handle, { lines: 60 }).catch(() => null);
    const tail = read?.output?.trim();
    if (tail) result.outputTail = tail.slice(-2000);
  }
  return result;
}

/** Best-effort native-session binding for the transferred worker. */
async function recordTransferNativeSession(sessionId: string, workerName: string): Promise<void> {
  try {
    const agent = await getAgent(workerName);
    const ref = agent?.agentSession;
    if (ref === undefined || ref.value === "") return;
    bindTaskNativeSession(sessionId, agent?.kind || "unknown", ref.value);
  } catch {
    // Auxiliary recording must never fail the transfer.
  }
}
