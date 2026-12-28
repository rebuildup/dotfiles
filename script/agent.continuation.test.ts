import { test } from "bun:test";
import { strictEqual } from "node:assert";
import { checkContinuation, type LocalEvidence } from "./agent/continuation.ts";

const grant = {
  signer: "test", repository: "example/test", issue: 1, decision: "rev2",
  taskId: "task", action: "continue",
} as const;
const request = Object.freeze({
  ...grant, requestId: "req", attemptId: "a", generation: 3, expiresAtMs: 100,
});
const local: LocalEvidence = {
  verifiedRequest: request, grant,
  current: { id: "a", taskId: "task", generation: 3, status: "blocked" },
  liveWorker: "same-idle", waitReason: "supervisor", journal: "fresh", nowMs: 99,
};

test("continuation: matching evidence only qualifies for reservation", () => {
  strictEqual(checkContinuation(local), "eligible-for-reservation");
});

const cases: [Partial<LocalEvidence>, string][] = [
  [{ verifiedRequest: null }, "unauthorized"],
  [{ grant: null }, "unauthorized"],
  [{ nowMs: 100 }, "expired"],
  [{ nowMs: NaN }, "expired"],
  [{ current: null }, "superseded"],
  [{ verifiedRequest: { ...request, requestId: " " } }, "invalid"],
  [{ verifiedRequest: { ...request, generation: 2 } }, "superseded"],
  [{ verifiedRequest: { ...request, attemptId: "b" } }, "superseded"],
  [{ waitReason: "approval" }, "not-waiting"],
  [{ waitReason: "unknown" }, "not-waiting"],
];
for (const patch of [{ signer: "other" }, { repository: "example/other" },
  { issue: 2 }, { decision: "rev1" }, { taskId: "other" }]) {
  cases.push([{ grant: { ...grant, ...patch } }, "outside-grant"]);
}
for (const status of ["running", "completed", "failed", "fallback"] as const) {
  cases.push([{ current: { ...local.current!, status } }, "not-waiting"]);
}
for (const liveWorker of ["busy", "other", "unknown"] as const) {
  cases.push([{ liveWorker }, "not-waiting"]);
}
for (const journal of ["pending", "seen", "unknown"] as const) {
  cases.push([{ journal }, "replay-or-conflict"]);
}
for (const [patch, reason] of cases) {
  test(`continuation: ${reason} for ${JSON.stringify(patch)}`, () => {
    strictEqual(checkContinuation({ ...local, ...patch }), reason);
  });
}
