#!/usr/bin/env bun
/**
 * Agent Router ↔ logical session bridge (hoxay-plugins#476, dotfiles#275).
 *
 * The hoxay-plugins `sessions` CLI owns harness/provider/execution-independent
 * logical session identity (contract `herdr-plugins.session/v1`). This module
 * is the ONLY place the router talks to it: dispatch resolves (or pins) the
 * logical session for a task and records it on the attempt; fallback serving
 * attempts append their execution surface via `observe`.
 *
 * Mapping conventions (opaque to the sessions plugin):
 *   - `agent_router_task`    external ref = TaskDescriptor.id
 *   - `agent_router_attempt` external ref = task attemptKey
 *                            (`route#model#machine#taskId`, machine "" = local)
 *   - `--route`              = route id `harness.provider` verbatim
 *
 * The sessions CLI is optional infrastructure: when it cannot be resolved or
 * a call fails, session recording is skipped and dispatch proceeds. A pinned
 * `descriptor.sessionId` that does not resolve FAILS CLOSED — the router
 * never silently substitutes a different logical session.
 */

import { ContractError } from "./contract.ts";
import { resolvePluginBin } from "./plugin-cli.ts";
import { which } from "./util.ts";

/** Persisted logical session id shape (`ses_` + 26-char ULID). */
const SESSION_ID_RE = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;

export function isLogicalSessionId(value: string): boolean {
  return SESSION_ID_RE.test(value);
}

/**
 * Resolve the sessions CLI: `AGENT_SESSIONS_CLI` (explicit path) first, then
 * `sessions` on PATH, then the `rebuildup.sessions` plugin's
 * `plugin_root/bin/sessions` via `herdr plugin list --json` (dotfiles#293 —
 * normal `herdr plugin install` never touches PATH). Returns null when the
 * plugin is not installed — the caller treats that as "session recording
 * unavailable", not an error.
 */
export function resolveSessionsCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env["AGENT_SESSIONS_CLI"];
  if (explicit !== undefined && explicit !== "") {
    return which(explicit, env["PATH"]);
  }
  return (
    which("sessions", env["PATH"]) ??
    resolvePluginBin({ pluginId: "rebuildup.sessions", binName: "sessions" }, env)
  );
}

/**
 * Run the sessions CLI and return its JSON payload, or null on ANY failure
 * (missing binary, non-zero exit, non-JSON output). Session recording is
 * auxiliary state: it must never take down task dispatch.
 */
function runSessions(cli: string, args: string[]): Record<string, unknown> | null {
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

function sessionRecordOf(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  if (payload === null) return null;
  const session = payload["session"];
  if (typeof session !== "object" || session === null || Array.isArray(session)) return null;
  return session as Record<string, unknown>;
}

function sessionIdOf(payload: Record<string, unknown> | null): string | null {
  const id = sessionRecordOf(payload)?.["id"];
  return typeof id === "string" && isLogicalSessionId(id) ? id : null;
}

function sessionRevisionOf(payload: Record<string, unknown> | null): number | null {
  const rev = sessionRecordOf(payload)?.["revision"];
  return typeof rev === "number" && Number.isInteger(rev) ? rev : null;
}

export interface TaskSessionRef {
  /** TaskDescriptor.id — recorded as external ref `agent_router_task`. */
  taskId: string;
  /** taskAttemptKey(descriptor): `route#model#machine#taskId`. */
  attemptKey: string;
  /** Execution runtime recorded on the attempt ("herdr" | "rex"). */
  runtime: string;
  /** Route id `harness.provider`, passed opaquely as `--route`. */
  route: string;
  cwd?: string;
  /** Rex host label for remote execution; absent = local. */
  host?: string;
  /** Pinned logical session (TaskDescriptor.sessionId); absent = resolve. */
  sessionId?: string;
  note?: string;
}

/**
 * Resolve the logical session for a task dispatch. Idempotent: `adopt
 * --from agent-router` deduplicates on the task/attempt external refs, so
 * repeated dispatches and fallback attempts converge on one session.
 *
 * Returns the `ses_…` id, or null when session recording is unavailable.
 * Throws ContractError when a PINNED session id cannot be resolved —
 * continuing under a different session would break the operator's explicit
 * binding.
 */
export function adoptTaskSession(ref: TaskSessionRef): string | null {
  // Validate the pin before touching the CLI: an invalid id is an
  // identity error regardless of whether the plugin is installed.
  if (ref.sessionId !== undefined && !isLogicalSessionId(ref.sessionId)) {
    throw new ContractError("identity", `invalid logical session id '${ref.sessionId}'`);
  }
  const cli = resolveSessionsCli();
  if (cli === null) {
    // FAIL CLOSED (dotfiles#295): a pinned session must never be silently
    // dropped just because the CLI cannot be resolved — the operator's
    // explicit binding would be broken without any signal.
    if (ref.sessionId !== undefined) {
      throw new ContractError(
        "state",
        `pinned logical session '${ref.sessionId}' for task '${ref.taskId}' ` +
          "cannot be verified: sessions CLI is not resolvable",
      );
    }
    return null;
  }

  const args = [
    "adopt",
    "--from",
    "agent-router",
    "--task",
    ref.taskId,
    "--attempt",
    ref.attemptKey,
    "--runtime",
    ref.runtime,
    "--route",
    ref.route,
    ...(ref.cwd !== undefined ? ["--cwd", ref.cwd] : []),
    ...(ref.host !== undefined ? ["--host", ref.host] : []),
    ...(ref.note !== undefined ? ["--note", ref.note] : []),
  ];

  if (ref.sessionId !== undefined) {
    // Pinned session: attach the task/attempt refs to THAT session. `show`
    // failing means the pinned session does not exist (or the store is
    // unreadable) — fail closed rather than adopting a different session.
    const revision = sessionRevisionOf(runSessions(cli, ["show", ref.sessionId]));
    if (revision === null) {
      throw new ContractError(
        "state",
        `pinned logical session '${ref.sessionId}' for task '${ref.taskId}' is not resolvable`,
      );
    }
    const adopted = runSessions(cli, [
      ...args,
      "--into",
      ref.sessionId,
      "--expected-revision",
      String(revision),
    ]);
    // FAIL CLOSED (dotfiles#279 / hoxay-plugins#491): the pinned path must
    // never fall back to the pinned id on failure. `runSessions` returns
    // null on any CLI failure; `ok:false` or a session id that differs
    // from the pin means the contract could not attach the refs to THAT
    // session — substituting it would break the operator's explicit
    // binding, so every failure mode throws.
    const adoptedId = sessionIdOf(adopted);
    if (adopted === null || adopted["ok"] !== true || adoptedId !== ref.sessionId) {
      const kind = typeof adopted?.["error"] === "object" && adopted.error !== null
        ? (adopted.error as Record<string, unknown>)["kind"]
        : undefined;
      throw new ContractError(
        "state",
        `pinned logical session '${ref.sessionId}' for task '${ref.taskId}' ` +
          `could not be adopted into (${kind ?? "unavailable"})`,
      );
    }
    return ref.sessionId;
  }

  return sessionIdOf(runSessions(cli, args));
}

export interface TaskExecutionRef {
  sessionId: string;
  taskId: string;
  attemptKey: string;
  runtime: string;
  route: string;
  cwd?: string;
  host?: string;
  note?: string;
}

/**
 * Append an execution record (runtime surface) to an existing logical
 * session — used when a fallback candidate serves a task under a different
 * route/runtime than the dispatch-time `adopt` recorded. Best-effort:
 * returns false on any failure; the attempt's `sessionId` stays valid
 * because the session itself was already resolved.
 */
export function observeTaskExecution(ref: TaskExecutionRef): boolean {
  const cli = resolveSessionsCli();
  if (cli === null) return false;
  const revision = sessionRevisionOf(runSessions(cli, ["show", ref.sessionId]));
  if (revision === null) return false;
  const observed = runSessions(cli, [
    "observe",
    ref.sessionId,
    "--runtime",
    ref.runtime,
    "--route",
    ref.route,
    "--surface",
    "agent_router",
    "--surface-ref",
    `task=${ref.taskId}`,
    "--surface-ref",
    `attempt=${ref.attemptKey}`,
    "--external",
    `agent_router_attempt=${ref.attemptKey}`,
    ...(ref.cwd !== undefined ? ["--cwd", ref.cwd] : []),
    ...(ref.host !== undefined ? ["--host", ref.host] : []),
    ...(ref.note !== undefined ? ["--note", ref.note] : []),
    "--expected-revision",
    String(revision),
  ]);
  return observed !== null && observed["ok"] === true;
}

// ---------------------------------------------------------------------------
// Native resume (dotfiles#279 / hoxay-plugins#491)
// ---------------------------------------------------------------------------
//
// `continue-plan` returns `resume[]` NativeBindings; the caller owns argv
// construction. The Agent Router only ever launches `omp` workers, so the
// only resume spelling it may emit is omp's own `--resume <ref>` — every
// other namespace is reported as not resumable rather than guessed.

export interface NativeResumeBinding {
  bindingId: string;
  kind: string;
  sessionNamespace: string;
  sessionRef: string;
}

/**
 * A portable context reference a caller may hand to `handoff` for
 * cross-harness transfer (dotfiles#281). `kind` is the sessions external
 * ref kind — only `handoff_record`/`conversation_session` are portable;
 * `value` is passed opaquely to the handoff payload flag.
 */
export interface PortableContextRef {
  kind: string;
  value: string;
}

export interface ContinuePlan {
  bindings: NativeResumeBinding[];
  portableRefs: PortableContextRef[];
}

function collectPortableRefs(
  raw: unknown,
  seen: Set<string>,
  out: PortableContextRef[],
): void {
  if (!Array.isArray(raw)) return;
  for (const rawRef of raw) {
    if (typeof rawRef !== "object" || rawRef === null || Array.isArray(rawRef)) continue;
    const refEntry = rawRef as Record<string, unknown>;
    const refKind = refEntry["kind"];
    const refValue = refEntry["value"];
    if (refKind !== "handoff_record" && refKind !== "conversation_session") continue;
    if (typeof refValue !== "string" || refValue === "") continue;
    const dedupKey = `${refKind}\u0000${refValue}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ kind: refKind, value: refValue });
  }
}

/**
 * Read the full continue-plan for a logical session: native resume
 * bindings plus portable context refs. Returns null when the CLI is
 * absent or the call fails — resume planning is best-effort; the caller
 * keeps its own fail-closed policy.
 */
export function continuePlanDetail(sessionId: string): ContinuePlan | null {
  const cli = resolveSessionsCli();
  if (cli === null) return null;
  const plan = runSessions(cli, ["continue-plan", sessionId]);
  if (plan === null || plan["ok"] !== true) return null;
  const bindings: NativeResumeBinding[] = [];
  const portableRefs: PortableContextRef[] = [];
  const seenPortable = new Set<string>();
  const resume = plan["resume"];
  if (!Array.isArray(resume)) return null;
  for (const raw of resume) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const hint = entry["resume_hint"];
    const strategy = typeof hint === "object" && hint !== null
      ? (hint as Record<string, unknown>)["strategy"]
      : undefined;
    if (strategy !== "native_resume") continue;
    const bindingId = entry["binding_id"];
    const kind = entry["kind"];
    const ns = entry["session_namespace"];
    const ref = entry["session_ref"];
    if (typeof bindingId !== "string" || typeof kind !== "string"
      || typeof ns !== "string" || typeof ref !== "string" || ref === "") continue;
    bindings.push({ bindingId, kind, sessionNamespace: ns, sessionRef: ref });
    collectPortableRefs(entry["portable_context_refs"], seenPortable, portableRefs);
  }
  // Top-level portable_context_refs (session-v1 additive field): a
  // binding-less session emits resume: [] but must still surface its
  // portable refs — exactly the cross-harness transfer case.
  collectPortableRefs(plan["portable_context_refs"], seenPortable, portableRefs);
  return { bindings, portableRefs };
}

/**
 * Read the resume bindings of a logical session. Returns null when the CLI
 * is absent or the call fails — resume planning is best-effort; the caller
 * keeps its own fail-closed policy.
 */
export function continuePlanSession(sessionId: string): NativeResumeBinding[] | null {
  return continuePlanDetail(sessionId)?.bindings ?? null;
}

/**
 * Map a native binding to worker argv flags, or null when this router
 * cannot resume it. Only `omp`-namespaced sessions are resumable: the
 * router's workers are omp agents and `omp --resume <ref>` accepts a
 * session id prefix, path, or picker. Never guess another harness's
 * spelling.
 */
export function nativeResumeArgv(binding: NativeResumeBinding): string[] | null {
  if (binding.sessionNamespace !== "omp") return null;
  return ["--resume", binding.sessionRef];
}

/**
 * Bind a provider/harness-native session id to a logical session
 * (`sessions bind --native`, source `observed`). Used when the runtime
 * reports the worker's native session (e.g. herdr `agent_session` for an
 * omp agent). Best-effort: returns false on any failure.
 */
export function bindTaskNativeSession(sessionId: string, namespace: string, ref: string): boolean {
  if (!isLogicalSessionId(sessionId) || namespace === "" || ref === "") return false;
  const cli = resolveSessionsCli();
  if (cli === null) return false;
  const revision = sessionRevisionOf(runSessions(cli, ["show", sessionId]));
  if (revision === null) return false;
  const bound = runSessions(cli, [
    "bind", sessionId,
    "--native", `${namespace}=${ref}`,
    "--source", "observed",
    "--expected-revision", String(revision),
  ]);
  return bound !== null && bound["ok"] === true;
}
