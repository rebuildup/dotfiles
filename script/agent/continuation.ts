import type { TaskAttempt } from "./task.ts";

// #433. Pure preflight only. Neither a wire decoder nor a dispatch permit.
// Construct LocalEvidence exclusively from local state and the trusted
// verifier, never from queue fields. Recheck under the generation lease
// and durably reserve the request before any future delivery side effect.
export interface Continuation {
  requestId: string;
  signer: string;
  repository: string;
  issue: number;
  decision: string;
  taskId: string;
  attemptId: string;
  generation: number;
  action: "continue";
  expiresAtMs: number;
}

export interface LocalEvidence {
  // Verifier must authenticate the complete immutable request, including ID.
  verifiedRequest: Readonly<Continuation> | null;
  grant: Pick<Continuation, "signer" | "repository" | "issue" | "decision" | "taskId" | "action"> | null;
  current: Pick<TaskAttempt, "id" | "taskId" | "generation" | "status"> | null;
  liveWorker: "same-idle" | "busy" | "other" | "unknown";
  waitReason: "supervisor" | "approval" | "unknown";
  journal: "fresh" | "pending" | "seen" | "unknown";
  nowMs: number;
}

export function checkContinuation(local: LocalEvidence) {
  const { verifiedRequest: r, grant, current, nowMs } = local;
  if (!r || !grant) return "unauthorized";
  if (![r.requestId, r.signer, r.repository, r.decision, r.taskId, r.attemptId]
      .every(s => typeof s === "string" && s.trim().length > 0) ||
      !Number.isSafeInteger(r.issue) || r.issue < 1 ||
      !Number.isSafeInteger(r.generation) || r.generation < 0) return "invalid";
  if (r.action !== "continue" || grant.action !== r.action ||
      r.signer !== grant.signer || r.repository !== grant.repository ||
      r.issue !== grant.issue || r.taskId !== grant.taskId ||
      r.decision !== grant.decision) return "outside-grant";
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !Number.isSafeInteger(r.expiresAtMs) || nowMs >= r.expiresAtMs) return "expired";
  if (!current || current.taskId !== r.taskId || current.id !== r.attemptId ||
      current.generation !== r.generation) return "superseded";
  if (current.status !== "blocked" || local.liveWorker !== "same-idle" ||
      local.waitReason !== "supervisor") return "not-waiting";
  if (local.journal !== "fresh") return "replay-or-conflict";
  return "eligible-for-reservation";
}
