import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { checkContinuation, type LocalEvidence } from "./continuation.ts";

type Snapshot = Omit<LocalEvidence, "journal">;
const header = "continuation-v1\n";

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Only for initial provisioning of a private local state directory. Never
// call on a failed read. A lost journal requires explicit reconciliation.
export function initializeReservations(path: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, header);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Internal storage primitive. Caller holds both task and journal locks.
// A reservation permanently consumes the generation even after a crash.
// It is NOT authorization to dispatch. Never store commands or credentials.
export function reserveLocked(path: string, observe: () => Snapshot) {
  const fd = openSync(path, "r+");
  try {
    const bytes = readFileSync(fd);
    const raw = bytes.toString("utf8");
    if (!raw.startsWith(header) || !raw.endsWith("\n")) return "journal-invalid";
    const lines = raw.slice(header.length, -1);
    const entries = raw === header ? [] : lines.split("\n");
    if (entries.some(line => !/^[a-f0-9]{64} [a-f0-9]{64}$/.test(line))) return "journal-invalid";
    const evidence = observe();
    const verdict = checkContinuation({ ...evidence, journal: "fresh" });
    if (verdict !== "eligible-for-reservation") return verdict;
    const r = evidence.verifiedRequest!;
    const id = fingerprint([r.requestId]);
    const slot = fingerprint([r.taskId, r.generation]);
    if (entries.some(line => line.startsWith(id + " ") || line.endsWith(" " + slot))) {
      return "replay-or-conflict";
    }
    writeFileSync(fd, id + " " + slot + "\n");
    fsyncSync(fd);
    return "reserved";
  } finally {
    closeSync(fd);
  }
}
