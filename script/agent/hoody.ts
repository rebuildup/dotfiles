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

// Passthrough args that would rebind the dispatch target or break the
// job-id JSON contract. hoody-node rejects the target-rebind set itself;
// --stream/--until-done are rejected here because they change the output
// contract this module parses.
const REBIND_PASSTHROUGH = new Set([
  "--cwd", "--config-dir", "--tool-computer", "--computer", "--stream",
  "--until-done", "-o", "--output", "--format",
]);

interface HoodyJobRecord {
  version: 1;
  host: "hoody";
  jobId: string;
  cwd: string;
  via: "ssh" | "kit";
  model: string | null;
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

function computerId(): string {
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
  return parts[1];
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
  let model: string | null = null;
  let timeoutMs: string | null = null;
  let prompt: string | null = null;
  let workflow: string | null = null;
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
    } else if (t === "--model") model = take();
    else if (t === "--timeout-ms") timeoutMs = take();
    else if (t === "--prompt") prompt = take();
    else if (t === "--workflow") workflow = take();
    else throw new AgentError(`unexpected argument '${t}' for hoody dispatch`, EXIT_USAGE);
  }
  if (!cwd) throw new AgentError("hoody dispatch requires --cwd <workspace>", EXIT_USAGE);
  if (!prompt && !workflow) {
    throw new AgentError("hoody dispatch requires --prompt <text> or --workflow <name>", EXIT_USAGE);
  }
  if (prompt && workflow) {
    throw new AgentError("hoody dispatch accepts --prompt or --workflow, not both", EXIT_USAGE);
  }

  for (const t of passthrough) {
    const flag = t.split("=", 1)[0];
    if (
      REBIND_PASSTHROUGH.has(flag) || OUTPUT_FLAG.test(flag) ||
      flag.startsWith("-c")
    ) {
      throw new AgentError(
        `passthrough arg '${t}' would rebind the dispatch target or output contract`,
        EXIT_USAGE,
      );
    }
  }

  const headless: string[] = [];
  if (prompt) headless.push("--prompt", prompt);
  if (workflow) headless.push("--workflow", workflow);
  if (model) headless.push("--model", model);
  if (timeoutMs) headless.push("--timeout-ms", timeoutMs);
  headless.push("-o", "json", ...passthrough);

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
    version: 1,
    host: "hoody",
    jobId,
    cwd,
    via: via as "ssh" | "kit",
    model,
    createdAt: new Date().toISOString(),
  });
  process.stdout.write(out.stdout);
  if (!out.stdout.endsWith("\n")) process.stdout.write("\n");
  console.log(`${PROGRAM} hoody: job ${jobId} recorded (${jobsDir()}/${jobId}.json)`);
  return 0;
}

function cmdJobOp(op: "status" | "result" | "cancel", jobId: string): number {
  loadRecord(jobId); // fail closed on unknown/corrupt ids before any remote call
  if (op === "cancel") {
    // Cancel is only meaningful while the job can still be stopped; the
    // hoody CLI would otherwise delete a finished record.
    const st = jobsCommand("get", jobId);
    if (st.code !== 0) {
      process.stderr.write(st.stderr || st.stdout);
      return st.code;
    }
    let terminal = false;
    try {
      const parsed: unknown = JSON.parse(st.stdout.trim());
      const text = JSON.stringify(parsed).toLowerCase();
      terminal = /"(status|outcome|state)"\s*:\s*"(completed|complete|succeeded|failed|failure|cancelled|canceled|error)"/.test(text);
    } catch {
      terminal = false;
    }
    if (terminal) {
      console.error(`${PROGRAM} hoody: job ${jobId} is already finished; nothing to cancel`);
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
  dispatch --cwd <ws> [--fix] [--via ssh|kit] [--model <id>]
          [--timeout-ms <ms>] (--prompt <text>|--workflow <name>)
          [-- <extra hoody agent headless start args>]
  status|result <job-id>     poll status / fetch result (local record required)
  cancel <job-id>            cancel a pending/running job (finished jobs refused)
  list                       show recorded hoody jobs
  check [--json]             probe host state: ready|not-installed|
                             unauthenticated|unreachable|quota|error

Hoody headless jobs are server-owned by the Hoody computer and run on the
free model; interactive work belongs to Herdr (herdr --machine <hoody>),
not this command. Secrets are injected via 'infisical run --path /hoody'
automatically when HOODY_PROXY_JWT_SECRET is not already in the environment.
'--via kit' is required where SSH to the node is unavailable (e.g. WSL).`;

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
  // `check` diagnoses missing secrets itself instead of wrapping.
  const needsSecrets = !["list", "check"].includes(sub);
  if (needsSecrets) ensureSecretEnv(args);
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
    case "check": {
      let json = false;
      for (const t of rest) {
        if (t === "--json") json = true;
        else throw new AgentError(`unexpected argument '${t}' for hoody check`, EXIT_USAGE);
      }
      return cmdCheck(json);
    }
    default:
      throw new AgentError(`unknown hoody command '${sub}';\n${USAGE}`, EXIT_USAGE);
  }
}
