/**
 * Agent Router ↔ rebuildup.handoff bridge (dotfiles#281 / hoxay-plugins#494).
 *
 * Cross-harness context transfer composition: when a logical session has
 * no natively resumable binding, the router materializes portable context
 * through the handoff plugin — `create` a record carrying the session's
 * portable refs, `execute --dry-run` for the prompt text, deliver through
 * its OWN managed worker, then `settle --outcome delivered`. The plugin
 * never launches anything on this path; the router stays the executor.
 *
 * Same discipline as sessions.ts: the CLI is resolved explicitly
 * (`AGENT_HANDOFF_CLI`) or from PATH, every call is best-effort, and any
 * failure returns null/false so the caller keeps its fail-closed policy.
 */

import { resolvePluginBin } from "./plugin-cli.ts";
import { which } from "./util.ts";
import type { PortableContextRef } from "./sessions.ts";

/**
 * Resolve the handoff CLI: `AGENT_HANDOFF_CLI` (explicit path) first, then
 * `handoff` on PATH, then the `rebuildup.handoff` plugin's
 * `plugin_root/bin/handoff` via `herdr plugin list --json` (dotfiles#293).
 * Returns null when the plugin is not installed.
 */
export function resolveHandoffCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env["AGENT_HANDOFF_CLI"];
  if (explicit !== undefined && explicit !== "") {
    return which(explicit, env["PATH"]);
  }
  return (
    which("handoff", env["PATH"]) ??
    resolvePluginBin({ pluginId: "rebuildup.handoff", binName: "handoff" }, env)
  );
}

/** Run the handoff CLI; null on ANY failure (missing binary, non-zero exit, non-JSON). */
function runHandoff(cli: string, args: string[]): Record<string, unknown> | null {
  try {
    const proc = Bun.spawnSync([cli, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15000,
    });
    if (proc.exitCode !== 0) return null;
    const parsed: unknown = JSON.parse(proc.stdout.toString());
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function handoffIdOf(payload: Record<string, unknown> | null): string | null {
  const handoff = payload?.["handoff"];
  if (typeof handoff !== "object" || handoff === null || Array.isArray(handoff)) return null;
  const id = (handoff as Record<string, unknown>)["id"];
  return typeof id === "string" && id !== "" ? id : null;
}

export interface PortableHandoffRequest {
  /** Source pane id — `handoff create` requires a live snapshot pane. */
  paneId: string;
  /** Logical session id (`ses_…`) recorded as a `logical_session` payload ref. */
  sessionId: string;
  /** Opaque provider/route hint (`harness.provider`), never validated. */
  providerHint: string;
  /** Portable context refs from `sessions continue-plan`. */
  portableRefs: PortableContextRef[];
  /** Optional bounded note for the record excerpt. */
  note?: string;
}

/**
 * Create a `portable_context` handoff record for cross-harness transfer.
 * `handoff_record` refs map to `--handoff`, `conversation_session` refs to
 * `--conversation`; unknown kinds are skipped (the session ref itself is
 * always carried via `--session-id`). Returns the record id, or null.
 */
export function createPortableHandoff(req: PortableHandoffRequest): string | null {
  const cli = resolveHandoffCli();
  if (cli === null) return null;
  const args = [
    "create", req.paneId,
    "--session-id", req.sessionId,
    "--strategy", "portable_context",
    "--provider", req.providerHint,
    ...(req.note !== undefined ? ["--note", req.note] : []),
  ];
  for (const ref of req.portableRefs) {
    if (ref.kind === "handoff_record") args.push("--handoff", ref.value);
    else if (ref.kind === "conversation_session") args.push("--conversation", ref.value);
  }
  return handoffIdOf(runHandoff(cli, args));
}

/**
 * Materialize the handoff prompt WITHOUT delivering (`execute --dry-run`).
 * Returns the prompt text, or null on any failure — the caller must not
 * fabricate context.
 */
export function portableHandoffPromptText(handoffId: string): string | null {
  const cli = resolveHandoffCli();
  if (cli === null) return null;
  const payload = runHandoff(cli, ["execute", handoffId, "--dry-run"]);
  if (payload === null || payload["dry_run"] !== true) return null;
  const text = payload["prompt_text"];
  return typeof text === "string" && text !== "" ? text : null;
}

/**
 * Settle an externally-delivered handoff (`settle --outcome …`). Called
 * AFTER the router's own worker accepted the prompt — the plugin records
 * `execution.delivery:"external"` and never launches anything itself.
 * Best-effort: returns false on any failure.
 */
export function settlePortableHandoff(
  handoffId: string,
  outcome: "delivered" | "failed",
  note?: string,
): boolean {
  const cli = resolveHandoffCli();
  if (cli === null) return false;
  const payload = runHandoff(cli, [
    "settle", handoffId,
    "--outcome", outcome,
    ...(note !== undefined ? ["--note", note] : []),
  ]);
  return payload !== null;
}
