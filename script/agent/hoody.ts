#!/usr/bin/env bun
/**
 * `agent hoody` — Hoody dev-node headless jobs through the existing agent
 * entry (dotfiles#320, building on the #303/#304 hoody-node implementation).
 *
 * This is deliberately NOT a Herdr pane worker and NOT an agents.toml
 * route: a Hoody headless job is owned server-side by the Hoody computer
 * and driven through the official Kit HTTPS transport. The two execution
 * mechanisms stay distinct:
 *
 *   - Herdr pane work: `herdr --machine <hoody> ...` (interactive terminal)
 *   - Hoody headless job: `agent hoody dispatch|status|result|cancel`
 *
 * All transport, workspace preflight, computer-id resolution and Kit
 * credential minting is delegated to script/hoody-node — this module only
 * adds the agent-entry syntax, durable job records and discovery.
 *
 * Secrets: Kit auth needs HOODY_PROXY_JWT_SECRET (Infisical /hoody). When
 * it is absent the command re-execs itself under
 * `infisical run --path /hoody` so daily use is a single command; a missing
 * or expired Infisical session fails with the CLI's own auth error (the
 * `check` subcommand classifies it as `unauthenticated`).
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { agentStateDir } from "./contract.ts";
import { AgentError, EXIT_RUNTIME, EXIT_USAGE } from "./errors.ts";
import { PROGRAM } from "./util.ts";
import { dotfilesRepoRoot, IS_WINDOWS, which, writeFileAtomic } from "./util.ts";

const HOODY_NODE = process.env["AGENT_HOODY_NODE"] ??
  join(dotfilesRepoRoot(), "script", "hoody-node");
const AGENT_TS = join(dotfilesRepoRoot(), "script", "agent.ts");
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;
// Free tier is a fixed constraint: every dispatch pins this spec and any
// competing model/workflow/billing selection is refused before launch.
const FREE_MODEL = "hoody-ai/hoody-free";
// `hoody agent jobs get` top-level `status` values that may still be
// canceled. Terminal, unknown, or unparseable states are refused so
// `jobs delete` can never drop a finished record.
const ACTIVE_JOB_STATES = new Set(["pending", "queued", "running"]);

// Passthrough args that would rebind the dispatch target, switch the
// model/billing path, or break the job-id JSON contract. hoody-node
// rejects the target-rebind set itself; --stream/--until-done are
// rejected here because they change the output contract this module
// parses.
const REBIND_PASSTHROUGH = new Set([
  "--cwd", "--config-dir", "--tool-computer", "--computer", "--stream",
  "--until-done", "-o", "--output", "--format",
  "--model", "--workflow", "--inputs", "--agent-realm",
]);

interface HoodyJobRecord {
  version: 2;
  host: "hoody";
  jobId: string;
  cwd: string;
  via: "ssh" | "kit";
  model: string;
  computerId: string;
  createdAt: string;
}

function jobsDir(): string {
  return join(agentStateDir(), "hoody");
}

function recordPath(jobId: string): string {
  if (!JOB_ID.test(jobId)) {
    throw new AgentError(`invalid hoody job id '${jobId}'`, EXIT_USAGE);
  }
  return join(jobsDir(), `${jobId}.json`);
}

function loadRecord(jobId: string): HoodyJobRecord {
  const path = recordPath(jobId);
  if (!existsSync(path)) {
    throw new AgentError(
      `no local record for hoody job '${jobId}' — dispatch it via ` +
        `\`${PROGRAM} hoody dispatch\` first (records live in ${jobsDir()})`,
      EXIT_USAGE,
    );
  }
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    typeof raw !== "object" || raw === null ||
    (raw as Record<string, unknown>)["jobId"] !== jobId ||
    (raw as Record<string, unknown>)["host"] !== "hoody"
  ) {
    throw new AgentError(`corrupt hoody job record: ${path}`, EXIT_RUNTIME);
  }
  return raw as HoodyJobRecord;
}

function saveRecord(record: HoodyJobRecord): void {
  mkdirSync(jobsDir(), { recursive: true });
  writeFileAtomic(recordPath(record.jobId), JSON.stringify(record, null, 2) + "\n");
}

function listRecords(): HoodyJobRecord[] {
  const dir = jobsDir();
  if (!existsSync(dir)) return [];
  const out: HoodyJobRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (
        typeof raw === "object" && raw !== null &&
        (raw as Record<string, unknown>)["host"] === "hoody" &&
        typeof (raw as Record<string, unknown>)["jobId"] === "string"
      ) out.push(raw as HoodyJobRecord);
    } catch {
      // A corrupt record is skipped by list; status/result/cancel on it
      // still fails closed through loadRecord.
    }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// --- hoody-node invocation -------------------------------------------------

function runHoodyNode(args: string[]): { code: number; stdout: string; stderr: string } {
  const cmd = IS_WINDOWS ? ["bash", HOODY_NODE, ...args] : [HOODY_NODE, ...args];
  const result = spawnSync(cmd[0], cmd.slice(1), {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 300_000,
  });
  if (result.error) {
    throw new AgentError(`cannot run ${HOODY_NODE}: ${result.error.message}`, EXIT_RUNTIME);
  }
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function infisicalMeta(): { api: string; project: string; env: string } {
  const file = join(dotfilesRepoRoot(), "config", "infisical.sh");
  const text = readFileSync(file, "utf8");
  const get = (key: string): string => {
    const v = text.match(new RegExp(`^${key}="([^"]+)"$`, "m"))?.[1];
    if (!v) throw new AgentError(`missing ${key} in config/infisical.sh`, EXIT_RUNTIME);
    return v;
  };
  return {
    api: get("INFISICAL_API_URL"),
    project: get("INFISICAL_PROJECT_ID"),
    env: get("INFISICAL_ENVIRONMENT"),
  };
}

/**
 * Kit-authenticated hoody-node commands need HOODY_PROXY_JWT_SECRET. When
 * the caller did not inject it, re-exec this same `agent hoody …` command
 * under `infisical run --path /hoody` so secrets stay process-scoped and
 * the daily command stays a single spelling. AGENT_HOODY_NO_WRAP=1 and a
 * pre-set secret both skip the wrap (tests, CI, explicit injection).
 */
function ensureSecretEnv(args: string[]): boolean {
  if (
    process.env["HOODY_PROXY_JWT_SECRET"] ||
    process.env["HOODY_NODE_DEVICE_JSON"] ||
    process.env["AGENT_HOODY_NO_WRAP"] === "1"
  ) return false;
  const meta = infisicalMeta();
  const infisical = which("infisical");
  if (!infisical) {
    throw new AgentError(
      "infisical CLI not found; install it or inject HOODY_PROXY_JWT_SECRET",
      EXIT_RUNTIME,
    );
  }
  const child = spawnSync(
    infisical,
    [
      "run",
      `--domain=${meta.api}`, `--projectId=${meta.project}`, `--env=${meta.env}`,
      "--path=/hoody", "--silent", "--",
      process.execPath, AGENT_TS, "hoody", ...args,
    ],
    { stdio: "inherit" },
  );
  if (child.error) {
    throw new AgentError(`infisical run failed: ${child.error.message}`, EXIT_RUNTIME);
  }
  process.exit(child.status ?? 1);
  return true; // unreachable
}

// --- job id handling --------------------------------------------------------

function extractJobId(stdout: string): string {
  const trimmed = stdout.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const pick = (v: unknown): string | null => {
      if (typeof v === "string" && JOB_ID.test(v)) return v;
      if (typeof v === "object" && v !== null) {
        const o = v as Record<string, unknown>;
        for (const k of ["job_id", "jobId", "id", "job", "jobId"]) {
          const hit = pick(o[k]);
          if (hit) return hit;
        }
        for (const k of ["job", "result", "data"]) {
          const hit = pick(o[k]);
          if (hit) return hit;
        }
      }
      return null;
    };
    const id = pick(parsed);
    if (id) return id;
  } catch {
    // fall through to regex
  }
  for (const key of ["job_id", "jobId", "id"]) {
    const m = stdout.match(new RegExp(`"${key}"\\s*:\\s*"([A-Za-z0-9][A-Za-z0-9-]{7,127})"`));
    if (m) return m[1];
  }
  throw new AgentError(
    "could not parse a hoody job id from dispatch output; rerun with " +
      "`hoody agent jobs list`-equivalent inspection before retrying",
    EXIT_RUNTIME,
  );
}

let cachedComputerId: string | null = null;

function computerId(): string {
  if (cachedComputerId) return cachedComputerId;
  const out = runHoodyNode(["ids"]);
  if (out.code !== 0) {
    throw new AgentError(
      `cannot resolve hoody computer id:\n${out.stderr.trim() || out.stdout.trim()}`,
      EXIT_RUNTIME,
    );
  }
  const parts = out.stdout.trim().split(/\s+/);
  if (parts.length !== 2 || !parts[1]) {
    throw new AgentError(`unexpected hoody-node ids output: ${out.stdout.trim()}`, EXIT_RUNTIME);
  }
  cachedComputerId = parts[1];
  return cachedComputerId;
}

/**
 * Load the local record AND prove it still belongs to the computer the
 * DEVICE_HOODY registry currently resolves to. Records written before
 * computer binding (or after a registry change) are refused rather than
 * silently operating a job on a different computer.
 */
function boundRecord(jobId: string): HoodyJobRecord {
  const record = loadRecord(jobId);
  if (typeof record.computerId !== "string" || record.computerId === "") {
    throw new AgentError(
      `hoody job '${jobId}' has no computer binding (pre-#320 record); ` +
        `refusing to guess the target — re-dispatch, or use ` +
        `\`hoody agent jobs … --id ${jobId} -c <computer-id>\` directly`,
      EXIT_USAGE,
    );
  }
  const current = computerId();
  if (current !== record.computerId) {
    throw new AgentError(
      `hoody job '${jobId}' was dispatched to computer ${record.computerId} ` +
        `but the device registry now resolves to ${current}; refusing ` +
        `to operate a job on a different computer`,
      EXIT_USAGE,
    );
  }
  return record;
}

function jobsCommand(sub: string, jobId: string): { code: number; stdout: string; stderr: string } {
  const cid = computerId();
  return runHoodyNode([
    "exec", "--", "hoody", "agent", "jobs", ...sub.split(" "),
    "--id", jobId, "-c", cid, "-o", "json",
  ]);
}

const OUTPUT_FLAG = /^(--output(=.*)?|--format(=.*)?|-o.*)$/;

// --- subcommands ------------------------------------------------------------

function cmdDispatch(args: string[]): number {
  let cwd: string | null = null;
  let fix = false;
  let via = "ssh";
  let timeoutMs: string | null = null;
  let prompt: string | null = null;
  const passthrough: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    const take = (): string => {
      const v = args[++i];
      if (v === undefined) throw new AgentError(`${t} requires a value`, EXIT_USAGE);
      return v;
    };
    if (t === "--") { passthrough.push(...args.slice(i + 1)); break; }
    if (t === "--cwd") cwd = take();
    else if (t === "--fix") fix = true;
    else if (t === "--via") {
      via = take();
      if (via !== "ssh" && via !== "kit") {
        throw new AgentError(`--via must be 'ssh' or 'kit', got '${via}'`, EXIT_USAGE);
      }
    } else if (t === "--timeout-ms") timeoutMs = take();
    else if (t === "--prompt") prompt = take();
    else if (t === "--model" || t === "--workflow" || t.startsWith("--model=") || t.startsWith("--workflow=")) {
      throw new AgentError(
        `${t.split("=", 1)[0]} is refused: agent hoody is pinned to the free model ` +
          `(${FREE_MODEL}); paid models and workflows are not selectable here`,
        EXIT_USAGE,
      );
    } else throw new AgentError(`unexpected argument '${t}' for hoody dispatch`, EXIT_USAGE);
  }
  if (!cwd) throw new AgentError("hoody dispatch requires --cwd <workspace>", EXIT_USAGE);
  if (!prompt) {
    throw new AgentError("hoody dispatch requires --prompt <text>", EXIT_USAGE);
  }

  for (const t of passthrough) {
    const flag = t.split("=", 1)[0];
    if (
      REBIND_PASSTHROUGH.has(flag) || OUTPUT_FLAG.test(flag) ||
      flag.startsWith("-c")
    ) {
      throw new AgentError(
        `passthrough arg '${t}' would rebind the dispatch target, model, ` +
          `or output contract`,
        EXIT_USAGE,
      );
    }
  }

  const headless: string[] = ["--prompt", prompt, "--model", FREE_MODEL];
  if (timeoutMs) headless.push("--timeout-ms", timeoutMs);
  headless.push("-o", "json", ...passthrough);

  // Resolve the bound computer before launch so a registry failure never
  // leaves an unrecorded job behind.
  const cid = computerId();
  const nodeArgs = [
    "agent", "dispatch",
    "--cwd", cwd,
    "--via", via,
    ...(fix ? ["--fix"] : []),
    "--", ...headless,
  ];
  const out = runHoodyNode(nodeArgs);
  if (out.code !== 0) {
    process.stderr.write(out.stderr || out.stdout);
    return out.code;
  }
  const jobId = extractJobId(out.stdout);
  saveRecord({
    version: 2,
    host: "hoody",
    jobId,
    cwd,
    via: via as "ssh" | "kit",
    model: FREE_MODEL,
    computerId: cid,
    createdAt: new Date().toISOString(),
  });
  process.stdout.write(out.stdout);
  if (!out.stdout.endsWith("\n")) process.stdout.write("\n");
  console.log(`${PROGRAM} hoody: job ${jobId} recorded (${jobsDir()}/${jobId}.json)`);
  return 0;
}

function cmdJobOp(op: "status" | "result" | "cancel", jobId: string): number {
  boundRecord(jobId); // fail closed on unknown/corrupt/rebound ids
  if (op === "cancel") {
    // Cancel is only meaningful while the job can still be stopped, and
    // only for states the jobs API explicitly reports as active.
    // `jobs delete` also deletes finished records, so unknown,
    // unparseable, or terminal states are refused rather than guessed.
    const st = jobsCommand("get", jobId);
    if (st.code !== 0) {
      process.stderr.write(st.stderr || st.stdout);
      return st.code;
    }
    let status: string | null = null;
    try {
      const parsed: unknown = JSON.parse(st.stdout.trim());
      if (typeof parsed === "object" && parsed !== null) {
        const s = (parsed as Record<string, unknown>)["status"];
        if (typeof s === "string") status = s;
      }
    } catch {
      status = null;
    }
    if (status === null) {
      console.error(
        `${PROGRAM} hoody: cannot determine job ${jobId} state; ` +
          `refusing to cancel (fail closed)`,
      );
      return EXIT_RUNTIME;
    }
    if (!ACTIVE_JOB_STATES.has(status)) {
      console.error(
        `${PROGRAM} hoody: job ${jobId} status is '${status}' — not ` +
          `cancellable (only ${[...ACTIVE_JOB_STATES].join("/")} are); ` +
          `finished records are managed via the hoody CLI, not cancel`,
      );
      return EXIT_USAGE;
    }
  }
  const sub = op === "status" ? "get" : op === "result" ? "result get" : "delete -y";
  const out = jobsCommand(sub, jobId);
  process.stdout.write(out.stdout);
  if (out.stdout && !out.stdout.endsWith("\n")) process.stdout.write("\n");
  if (out.stderr) process.stderr.write(out.stderr);
  return out.code;
}

function cmdList(): number {
  const records = listRecords();
  if (records.length === 0) {
    console.log(`no hoody job records under ${jobsDir()}`);
    return 0;
  }
  for (const r of records) {
    console.log(`${r.jobId}  ${r.createdAt}  cwd=${r.cwd}  via=${r.via}${r.model ? `  model=${r.model}` : ""}`);
  }
  return 0;
}

/**
 * `check` on a fresh shell has no HOODY_PROXY_JWT_SECRET yet. Try the
 * same `infisical run --path /hoody` self-wrap as the other commands so
 * a valid session reports `ready` without manual secret injection. When
 * the wrap cannot produce agent output (no infisical session, missing
 * path), return null and let the unwrapped classifier report why.
 */
function tryWrappedCheck(json: boolean): number | null {
  if (
    process.env["HOODY_PROXY_JWT_SECRET"] ||
    process.env["HOODY_NODE_DEVICE_JSON"] ||
    process.env["AGENT_HOODY_NO_WRAP"] === "1"
  ) return null;
  const infisical = which("infisical");
  if (!infisical) return null;
  let meta: { api: string; project: string; env: string };
  try {
    meta = infisicalMeta();
  } catch {
    return null;
  }
  // Always ask the child for --json so the result is machine-readable
  // regardless of the caller's requested format; render it ourselves.
  const child = spawnSync(
    infisical,
    [
      "run",
      `--domain=${meta.api}`, `--projectId=${meta.project}`, `--env=${meta.env}`,
      "--path=/hoody", "--silent", "--",
      process.execPath, AGENT_TS, "hoody", "check", "--json",
    ],
    { encoding: "utf8", timeout: 300_000 },
  );
  if (child.error) return null;
  const out = child.stdout ?? "";
  // infisical run failing before exec (expired session etc.) leaves no
  // agent output — surface its stderr and fall back to the classifier.
  let parsed: { state?: unknown; detail?: unknown } | null = null;
  try {
    const p: unknown = JSON.parse(out.trim());
    if (typeof p === "object" && p !== null) {
      parsed = p as { state?: unknown; detail?: unknown };
    }
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed.state !== "string") {
    if (child.stderr) process.stderr.write(child.stderr);
    return null;
  }
  if (json) {
    process.stdout.write(out);
    if (!out.endsWith("\n")) process.stdout.write("\n");
  } else {
    const detail = typeof parsed.detail === "string" ? parsed.detail : "";
    console.log(`hoody: ${parsed.state} — ${detail}`);
  }
  if (child.stderr) process.stderr.write(child.stderr);
  return child.status ?? 1;
}

function cmdCheck(json: boolean): number {
  const report = (state: string, detail: string): number => {
    if (json) console.log(JSON.stringify({ host: "hoody", state, detail }));
    else console.log(`hoody: ${state} — ${detail}`);
    return state === "ready" ? 0 : EXIT_RUNTIME;
  };
  if (!which("hoody")) return report("not-installed", "hoody CLI not on PATH");
  if (!which("infisical")) return report("not-installed", "infisical CLI not on PATH");
  if (!existsSync(HOODY_NODE)) return report("not-installed", `missing ${HOODY_NODE}`);
  // check never wraps itself in `infisical run`: its job is to report WHY
  // the host is not usable, including a missing secret or expired session.
  let cid: string;
  try {
    cid = computerId();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return report("unauthenticated", msg.split("\n").filter(Boolean).pop() ?? msg);
  }
  // Probe the management plane through the same kit path jobs use.
  const probe = runHoodyNode(["exec", "--", "hoody", "agent", "whoami", "-c", cid]);
  if (probe.code === 0) {
    return report("ready", `kit credential and hoody API reachable (computer ${cid})`);
  }
  const text = `${probe.stderr}\n${probe.stdout}`;
  if (/unauthorized|forbidden|invalid.{0,20}token|authentication|no authentication|hoody_proxy_jwt_secret|session expired|not authenticated|please login/i.test(text)) {
    return report("unauthenticated", text.trim().split("\n").pop() ?? "auth failed");
  }
  if (/enotfound|econnrefused|etimedout|eai_again|socket|network|timed out|unreachable/i.test(text)) {
    return report("unreachable", text.trim().split("\n").pop() ?? "transport failed");
  }
  if (/quota|rate.?limit|free.?tier|budget|insufficient/i.test(text)) {
    return report("quota", text.trim().split("\n").pop() ?? "free-tier limit");
  }
  return report("error", text.trim().split("\n").pop() ?? `exit ${probe.code}`);
}

const USAGE = `usage: agent hoody <command>
  dispatch --cwd <ws> [--fix] [--via ssh|kit] [--timeout-ms <ms>]
          --prompt <text> [-- <extra hoody agent headless start args>]
          start a Hoody dev-node headless job pinned to the free model
          (${FREE_MODEL}); --model/--workflow/paid selection is refused.
          Secrets self-wrap via 'infisical run --path /hoody'.
          '--via kit' is required where SSH to the node is unavailable.
  status|result <job-id>     poll status / fetch result; the local record
          must exist AND still match the computer DEVICE_HOODY resolves to
  cancel <job-id>            cancel only while job status is
          pending|queued|running; finished/unknown states are refused
          (jobs delete would otherwise drop finished records)
  list                       show recorded hoody jobs — records are local
          to this device; on the node itself select jobs via
          'hoody agent jobs get|delete|result get --id <id> -c <computer>'
  check [--json]             probe host state (self-wraps secrets when a
          session exists): ready|not-installed|unauthenticated|
          unreachable|quota|error

Hoody headless jobs are server-owned by the Hoody computer and run on the
free model; interactive work belongs to Herdr (herdr --machine <hoody>),
not this command.`;

export async function cmdHoody(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    console.log(USAGE);
    return sub ? 0 : EXIT_USAGE;
  }
  const KNOWN = ["dispatch", "status", "result", "cancel", "list", "check"];
  if (!KNOWN.includes(sub)) {
    throw new AgentError(`unknown hoody command '${sub}';\n${USAGE}`, EXIT_USAGE);
  }
  if (sub === "check") {
    let json = false;
    for (const t of rest) {
      if (t === "--json") json = true;
      else throw new AgentError(`unexpected argument '${t}' for hoody check`, EXIT_USAGE);
    }
    // Self-wrap like the other commands so a fresh shell with a valid
    // Infisical session reports `ready`; fall back to the classifier
    // (which reports the auth/transport state) when the wrap can't run.
    const wrapped = tryWrappedCheck(json);
    if (wrapped !== null) return wrapped;
    return cmdCheck(json);
  }
  // `list` is local-record only; everything else needs kit credentials.
  if (sub !== "list") ensureSecretEnv(args);
  switch (sub) {
    case "dispatch": return cmdDispatch(rest);
    case "status":
    case "result":
    case "cancel": {
      if (rest.length !== 1 || rest[0].startsWith("-")) {
        throw new AgentError(`usage: agent hoody ${sub} <job-id>`, EXIT_USAGE);
      }
      return cmdJobOp(sub, rest[0]);
    }
    case "list":
      if (rest.length) throw new AgentError("agent hoody list takes no arguments", EXIT_USAGE);
      return cmdList();
    default:
      throw new AgentError(`unknown hoody command '${sub}';\n${USAGE}`, EXIT_USAGE);
  }
}
