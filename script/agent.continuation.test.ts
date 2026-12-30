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

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { throws } from "node:assert";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeReservations, reserveLocked } from "./agent/continuation-journal.ts";

function scratch(fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "reservation-"));
  try { fn(join(dir, "journal")); } finally { rmSync(dir, { recursive: true }); }
}

test("reservation: missing, reinitialization and torn tails fail closed", () => scratch(path => {
  throws(() => reserveLocked(path, () => local));
  initializeReservations(path);
  throws(() => initializeReservations(path));
  appendFileSync(path, "partial");
  strictEqual(reserveLocked(path, () => local), "journal-invalid");
}));

test("reservation: recheck under lock before write", () => scratch(path => {
  initializeReservations(path);
  const before = readFileSync(path, "utf8");
  strictEqual(reserveLocked(path, () => ({ ...local, waitReason: "approval" })), "not-waiting");
  throws(() => reserveLocked(path, () => { throw Error("lost lease"); }));
  strictEqual(readFileSync(path, "utf8"), before);
}));

test("reservation: restart, renamed retry and reused ID across generations", () => scratch(path => {
  initializeReservations(path);
  const attempt = (requestId: string, generation: number) => reserveLocked(path, () => ({
    ...local, verifiedRequest: { ...request, requestId, generation },
    current: { ...local.current!, generation },
  }));
  strictEqual(attempt("req", 3), "reserved");
  const saved = readFileSync(path, "utf8");
  strictEqual(attempt("req", 3), "replay-or-conflict");
  strictEqual(attempt("other", 3), "replay-or-conflict");
  strictEqual(attempt("req", 4), "replay-or-conflict");
  strictEqual(readFileSync(path, "utf8"), saved);
  strictEqual(attempt("new", 4), "reserved");
  strictEqual(attempt("req", 5), "replay-or-conflict");
  strictEqual(readFileSync(path, "utf8").includes("req"), false);
}));
