#!/usr/bin/env bun
/**
 * Exec staging for the agent launcher: the argv/env markers that carry the
 * plan into the `__exec` child stage, PATH/batch-shim resolution, the
 * with-secrets (Infisical) wrapper stage, inline-config merge, and the
 * final spawn. Extracted from script/agent.ts; Plan is imported type-only
 * (no runtime cycle).
 */

import { constants as osConstants } from "node:os";
import { accessSync, constants as fsConstants, existsSync, lstatSync, readdirSync } from "node:fs";

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { isPlainObject } from "./contract.ts";
import { AgentError, EXIT_RUNTIME } from "./errors.ts";
import { guardOmpCredentialSource, guardOmpImplicitSwitch } from "./omp.ts";
import { IS_WINDOWS, which } from "./util.ts";
import { dotfilesRepoRoot } from "./util.ts";
import { resolveMaceParticipantId } from "./mace-participant.ts";
import type { Plan } from "./plan.ts";

// argv-safe assign marker handled inside the child stage: only the model id
// crosses argv, the surrounding config is merged from the environment.
export const MODEL_MARKER = "@@model:";
// argv-safe marker for the OpenCode custom-provider block: the payload is a
// JSON object mapping the provider id to its block (npm package, endpoint
// URL, credential env NAME, model specs). It never contains a credential
// value — OpenCode reads the key from the named env var — so it is safe to
// carry in argv like every other plan token.
export const PROVIDER_MARKER = "@@provider:";
// argv-safe marker for a process-scoped OpenCode plugin directory.
export const PLUGIN_MARKER = "@@opencode-plugin:";
// argv-safe marker for "copy this secret from another env name"; kept
// distinct from a bare `@` so real model ids that start with `@`
// (e.g. Cloudflare's `@cf/...`) pass through as literal values.
export const CRED_MARKER = "@@cred:";
export const PARTICIPANT_MARKER = "@@mace-participant:";
export const OPENCODE_SERVER_MARKER = "@@opencode-server-url@@";

export function withSecretsPath(): string {
  return (
    process.env.AGENT_WITH_SECRETS ||
    join(dotfilesRepoRoot(), "script", IS_WINDOWS ? "with-secrets.ps1" : "with-secrets")
  );
}

// ---------------------------------------------------------------------------
// Execution (child process with inherited stdio; no execve in Bun)
// ---------------------------------------------------------------------------

const SIGNAL_NUMBERS: Record<string, number> = Object.fromEntries(
  Object.entries(osConstants.signals),
);

/** A Windows batch shim (.cmd/.bat, e.g. npm's cmd-shim output) cannot be
 * started by CreateProcess/Bun.spawn directly; it needs cmd.exe. */
function isBatchShim(path: string): boolean {
  return IS_WINDOWS && /\.(cmd|bat)$/i.test(path);
}

/**
 * Build the argv used to launch a resolved harness. Batch shims run through
 * cmd.exe, which re-parses its command tail per batch semantics and does not
 * understand the backslash-escaped quotes that CreateProcess argv
 * serialization produces — so the fully quoted command line travels through
 * an environment variable and is expanded by cmd itself (quotes in the
 * expanded text toggle cmd's quoting state, keeping `& | < > ( )` and spaces
 * inside quoted arguments literal). Double quotes and `%` cannot be
 * represented faithfully at all; those arguments are rejected up front
 * (fail closed) instead of risking corruption or injection.
 */
export function launchArgv(
  resolved: string,
  args: string[],
  env: Record<string, string>
): string[] {
  if (!isBatchShim(resolved)) {
    return [resolved, ...args];
  }
  if (resolved.includes("%")) {
    throw new AgentError(
      `harness path '${resolved}' contains '%' which cannot be passed safely ` +
        "through cmd.exe; move the harness to a path without '%'",
      EXIT_RUNTIME
    );
  }
  for (const arg of args) {
    if (/["%\r\n]/.test(arg)) {
      throw new AgentError(
        `harness argument ${JSON.stringify(arg)} contains \" or % which cannot be passed ` +
          "safely through a Windows batch shim (.cmd/.bat); remove it from the " +
          "harness arguments or invoke the harness directly",
        EXIT_RUNTIME
      );
    }
  }
  const quote = (arg: string): string =>
    arg === "" || /[\s&|<>^(),;]/.test(arg) ? `"${arg}"` : arg;
  env["AGENT_LAUNCH_CMD"] = [resolved, ...args].map(quote).join(" ");
  const comspec = process.env.ComSpec || "cmd.exe";
  return [comspec, "/d", "/c", "%AGENT_LAUNCH_CMD%"];
}

export async function runInherited(cmd: string[], env?: Record<string, string | undefined>): Promise<number> {
  const child = Bun.spawn({
    cmd,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const forward = (signal: NodeJS.Signals) => () => {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  };
  const handlers: Array<[NodeJS.Signals, () => void]> = [
    ["SIGINT", forward("SIGINT")],
    ["SIGTERM", forward("SIGTERM")],
    ["SIGHUP", forward("SIGHUP")],
  ];
  for (const [signal, handler] of handlers) {
    process.on(signal, handler);
  }
  try {
    await child.exited;
  } finally {
    for (const [signal, handler] of handlers) {
      process.removeListener(signal, handler);
    }
  }
  const signalCode = child.signalCode;
  if (signalCode) {
    const number = SIGNAL_NUMBERS[signalCode];
    return number ? 128 + number : 1;
  }
  return child.exitCode ?? 0;
}

function signalExitCode(signal: NodeJS.Signals): number {
  const number = SIGNAL_NUMBERS[signal];
  return number ? 128 + number : 1;
}

export function needsInjection(plan: Plan): boolean {
  if (plan.require_infisical) {
    // Never trust an ambient value for these routes: always let Infisical
    // provide (or fail to provide) the credential inside the wrapper.
    return true;
  }
  for (const [envName, secretName] of plan.require_cred) {
    if (process.env[envName] || process.env[secretName]) {
      continue;
    }
    return true;
  }
  return false;
}

export async function startViaWithSecrets(plan: Plan, baseline: string[], launcherTarget: string): Promise<number> {
  const wrapper = withSecretsPath();
  if (IS_WINDOWS && wrapper.endsWith(".ps1")) {
    if (!existsSync(wrapper)) {
      throw new AgentError(`missing dotfiles wrapper: ${wrapper}`, EXIT_RUNTIME);
    }
  } else {
    try {
      accessSync(wrapper, fsConstants.X_OK);
    } catch {
      throw new AgentError(`missing dotfiles wrapper: ${wrapper}`, EXIT_RUNTIME);
    }
  }
  const payload = [process.execPath, launcherTarget, "__exec"];
  payload.push("--baseline", baseline.join(","));
  payload.push("--keep", [...plan.keep].sort().join(","));
  payload.push("--drop", [...new Set(plan.drop)].join(","));
  for (const name of plan.unset) {
    payload.push("--unset", name);
  }
  for (const [dst, src] of plan.copy) {
    payload.push("--copy", `${dst}=${src}`);
  }
  for (const [name, value] of plan.assign) {
    payload.push("--assign", `${name}=${value}`);
  }
  for (const [envName, secretName] of plan.require_cred) {
    payload.push("--cred", `${envName}=${secretName}`);
  }
  if (plan.omp_guard) {
    payload.push("--omp-guard-id", plan.omp_guard.providerId);
    payload.push("--omp-guard-env", plan.omp_guard.envName);
    if (plan.omp_guard.agentDir) payload.push("--omp-guard-agent-dir", plan.omp_guard.agentDir);
    if (plan.omp_guard.modelsPath) payload.push("--omp-guard-models", plan.omp_guard.modelsPath);
    if (plan.omp_guard.modelsSha256) payload.push("--omp-guard-models-sha", plan.omp_guard.modelsSha256);
  }
  payload.push("--", ...plan.command);

  // require_infisical routes must not inherit an ambient credential: remove
  // the route's credential names from the wrapper's environment so only
  // Infisical can supply them. A missing Infisical secret then fails inside
  // the wrapper instead of silently reusing the shell value.
  let wrapperEnv: Record<string, string> | undefined;
  if (plan.require_infisical) {
    const strip = new Set<string>();
    for (const [envName, secretName] of plan.require_cred) {
      strip.add(envName);
      strip.add(secretName);
    }
    wrapperEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value === undefined || strip.has(name)) continue;
      wrapperEnv[name] = value;
    }
  }
  const childEnv = wrapperEnv ?? process.env;

  if (IS_WINDOWS && wrapper.endsWith(".ps1")) {
    const shell = which("pwsh") ? "pwsh" : "powershell";
    return runInherited(
      [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", wrapper, ...payload],
      childEnv
    );
  }
  return runInherited([wrapper, ...payload], childEnv);
}

/**
 * Parse an existing inline-config env value into an object. A caller's
 * unusable value warns and yields an empty object (never a crash): the
 * launcher's own keys are then written into a fresh object.
 */
function readInlineConfig(env: Record<string, string>, name: string): Record<string, unknown> {
  const raw = env[name];
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(`agent: warning: existing ${name} is not valid JSON; replacing it`);
    return {};
  }
  if (isPlainObject(parsed)) return parsed;
  console.error(`agent: warning: existing ${name} is not an object; replacing it`);
  return {};
}

/** Numeric compare for version directory names like "1.0.1": a plain
 * string sort would rank "9.9.0" above "10.0.0". */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  const ka = parts(a);
  const kb = parts(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const d = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The newest version the managed mise install actually provides.
 *
 * Alias directories (`latest`, `0.6`, `global`) are symlinks and must
 * not count as a second version. */
function managedSkillGraphVersion(): string | undefined {
  const data = process.env.MISE_DATA_DIR ||
    join(process.env.XDG_DATA_HOME || join(process.env.HOME || "", ".local", "share"), "mise");
  const root = join(data, "installs", "github-rebuildup-skill-graph");
  if (!existsSync(root)) return undefined;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  const versions = names
    .filter((name) => {
      // lstat follows no links: a symlinked alias (latest, 0.6, global)
      // is not a directory here and must not count as a second version.
      const stat = /^\d/.test(name) ? lstatSync(join(root, name), { throwIfNoEntry: false }) : undefined;
      return stat?.isDirectory() === true;
    })
    .sort(compareVersions);
  return versions[versions.length - 1];
}

/** The skill-graph candidate a machine is trialling, if one is installed.
 *
 * pc-setup installs a release candidate under the state directory
 * (rebuildup/pc-setup#445). The agent must run THAT binary while it is
 * under trial, and SKILL_GRAPH_BIN is the contract the hook honours
 * (rebuildup/skill-graph#600) — so the launch route points the hook at
 * it. The newest version wins: a candidate is replaced, not accumulated.
 * And it only wins while it is strictly newer than the managed install —
 * once a published release catches up, the managed path takes over again
 * so a stale candidate can never shadow a later update.
 */
export function skillGraphCandidate(): string | undefined {
  const root = join(
    process.env.XDG_STATE_HOME || join(process.env.HOME || "", ".local", "state"),
    "pc-setup",
    "skill-graph-candidate",
  );
  if (!existsSync(root)) return undefined;
  let versions: string[];
  try {
    versions = readdirSync(root);
  } catch {
    return undefined;
  }
  const newest = versions
    .filter((name) => existsSync(join(root, name, "skill-graph")))
    .sort(compareVersions)
    .pop();
  if (!newest) return undefined;
  const stable = managedSkillGraphVersion();
  if (stable && compareVersions(newest, stable) <= 0) return undefined;
  const binary = join(root, newest, "skill-graph");
  return existsSync(binary) ? binary : undefined;
}

const PRIVATE_SERVER_START_TIMEOUT_MS = 12_000;
const PRIVATE_SERVER_POLL_INTERVAL_MS = 100;

interface PrivateOpenCodeServer {
  child: Bun.Subprocess;
  url: string;
  /** True when the server was launched through the cmd.exe batch-shim
   * wrapper, so `child.pid` is the shim and the serving pid is a
   * descendant. */
  viaBatchShim: boolean;
}

async function availableLoopbackPort(): Promise<number> {
  const server = createServer();
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new AgentError("could not allocate a loopback port for OpenCode", EXIT_RUNTIME));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) reject(new AgentError("could not release the OpenCode loopback port", EXIT_RUNTIME));
        else resolve(port);
      });
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startPrivateOpenCodeServer(
  resolvedCmd: string,
  env: Record<string, string>,
): Promise<PrivateOpenCodeServer> {
  const port = await availableLoopbackPort();
  const password = env["OPENCODE_PASSWORD"] || env["OPENCODE_SERVER_PASSWORD"] || randomBytes(32).toString("hex");
  env["OPENCODE_PASSWORD"] = password;
  const serverEnv = { ...env };
  const cmd = launchArgv(resolvedCmd, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], serverEnv);
  let child: Bun.Subprocess;
  try {
    child = Bun.spawn({ cmd, env: serverEnv, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {
    throw new AgentError("could not start the private OpenCode server", EXIT_RUNTIME);
  }
  return { child, url: "http://127.0.0.1:" + port, viaBatchShim: isBatchShim(resolvedCmd) };
}

async function waitForPrivateOpenCodeServer(
  server: PrivateOpenCodeServer,
  password: string,
): Promise<void> {
  const deadline = Date.now() + PRIVATE_SERVER_START_TIMEOUT_MS;
  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64");
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new AgentError(
        "private OpenCode server exited before readiness (exit " + server.child.exitCode + ")",
        EXIT_RUNTIME,
      );
    }
    try {
      const response = await fetch(server.url + "/api/info", {
        headers: { Authorization: authorization },
        signal: AbortSignal.timeout(750),
      });
      if (response.ok) {
        const body: unknown = await response.json().catch(() => undefined);
        // /api/info reports the serving pid and bound urls. A pid equal to
        // the spawned child proves the endpoint is our private server, not
        // a squatter that won the port race (dotfiles#335). Two cases cannot
        // use pid equality: older opencode builds omit pid, and a Windows
        // batch-shim launch makes the serving process a descendant of the
        // cmd.exe child. For those, ownership is proven by an
        // unauthenticated probe instead: our server demands the readiness
        // credential, so only the process holding our password answers 401;
        // a foreign endpoint either rejects our credential (never reaching
        // this branch) or answers the probe with something else.
        const pid =
          isPlainObject(body) && typeof body["pid"] === "number" ? body["pid"] : undefined;
        let owned = pid === server.child.pid;
        if (!owned) {
          if (pid !== undefined && !server.viaBatchShim) {
            throw new AgentError(
              "private OpenCode endpoint is not the spawned server (pid " + pid + ")",
              EXIT_RUNTIME,
            );
          }
          const probeStatus = await fetch(server.url + "/api/info", {
            signal: AbortSignal.timeout(750),
          })
            .then((probe) => probe.status)
            .catch(() => 0);
          if (probeStatus === 0) {
            // Inconclusive probe: keep polling rather than deciding.
          } else if (probeStatus !== 401) {
            throw new AgentError(
              "private OpenCode endpoint does not demand the readiness credential (probe HTTP " +
                probeStatus +
                ")",
              EXIT_RUNTIME,
            );
          } else {
            owned = true;
          }
        }
        if (!owned) {
          await delay(PRIVATE_SERVER_POLL_INTERVAL_MS);
          continue;
        }
        const urls = isPlainObject(body) ? body["urls"] : undefined;
        if (Array.isArray(urls) && urls.length > 0 && !urls.includes(server.url)) {
          throw new AgentError(
            "private OpenCode server reports unexpected urls: " + urls.join(", "),
            EXIT_RUNTIME,
          );
        }
        return;
      }
      if (response.status === 401) {
        throw new AgentError("private OpenCode server rejected its local readiness credential", EXIT_RUNTIME);
      }
      if (response.status < 500) {
        throw new AgentError(
          "private OpenCode server readiness returned HTTP " + response.status,
          EXIT_RUNTIME,
        );
      }
    } catch (error) {
      if (error instanceof AgentError) throw error;
    }
    await delay(PRIVATE_SERVER_POLL_INTERVAL_MS);
  }
  throw new AgentError("private OpenCode server did not become ready within 12 seconds", EXIT_RUNTIME);
}

function killExactPrivateOpenCodeChild(child: Bun.Subprocess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

function tryKillPrivateOpenCodeTree(child: Bun.Subprocess): boolean {
  if (process.platform !== "win32" || child.exitCode !== null) return false;
  try {
    const result = Bun.spawnSync({
      cmd: ["taskkill.exe", "/PID", String(child.pid), "/T", "/F"],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 1_500,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

function forwardSignalsToPrivateServer(
  child: Bun.Subprocess,
  onTerminationRequest: (signal: NodeJS.Signals) => void,
): () => void {
  const isWin = process.platform === "win32";
  let windowsTreeTerminationAttempted = false;
  const terminate = (signal: NodeJS.Signals) => {
    if (!isWin) return killExactPrivateOpenCodeChild(child, signal);
    if (windowsTreeTerminationAttempted) {
      return killExactPrivateOpenCodeChild(child, signal);
    }
    windowsTreeTerminationAttempted = true;
    if (!tryKillPrivateOpenCodeTree(child)) {
      killExactPrivateOpenCodeChild(child, signal);
      console.error(
        "agent: warning: Windows OpenCode server tree cleanup via taskkill was not confirmed; " +
        "fell back to the exact child handle",
      );
    }
  };
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as NodeJS.Signals[]) {
    const handler = () => {
      onTerminationRequest(signal);
      terminate(signal);
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  const onExit = () => {
    terminate("SIGKILL");
  };
  process.once("exit", onExit);
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    process.off("exit", onExit);
  };
}

async function stopPrivateOpenCodeServer(child: Bun.Subprocess): Promise<void> {
  if (child.exitCode !== null) return;
  let cleanupSuccessful = true;
  if (IS_WINDOWS) {
    // OpenCode may be launched through an npm .cmd shim. Kill only the process
    // tree rooted at the exact server child created above, never the shared service.
    const treeStopped = tryKillPrivateOpenCodeTree(child);
    if (!treeStopped) {
      // Keep the exact child handle as a bounded fallback if taskkill fails.
      cleanupSuccessful = false;
      killExactPrivateOpenCodeChild(child, "SIGTERM");
      const stopped = await Promise.race([child.exited.then(() => true), delay(1_000).then(() => false)]);
      if (!stopped) {
        killExactPrivateOpenCodeChild(child, "SIGKILL");
        const forceStopped = await Promise.race([child.exited.then(() => true), delay(500).then(() => false)]);
        cleanupSuccessful = forceStopped;
      }
    } else {
      const stopped = await Promise.race([child.exited.then(() => true), delay(1_500).then(() => false)]);
      if (!stopped) {
        killExactPrivateOpenCodeChild(child, "SIGTERM");
        const gracefulStopped = await Promise.race([child.exited.then(() => true), delay(1_000).then(() => false)]);
        if (!gracefulStopped) {
          killExactPrivateOpenCodeChild(child, "SIGKILL");
          cleanupSuccessful = await Promise.race([child.exited.then(() => true), delay(500).then(() => false)]);
        }
      }
    }
  } else {
    killExactPrivateOpenCodeChild(child, "SIGTERM");
    const stopped = await Promise.race([child.exited.then(() => true), delay(1_000).then(() => false)]);
    if (!stopped) {
      killExactPrivateOpenCodeChild(child, "SIGKILL");
    }
  }
  await Promise.race([child.exited, delay(1_500)]);
  if (!cleanupSuccessful) {
    console.error("agent: warning: private OpenCode server cleanup was not fully successful");
  }
}

export async function finalize(plan: ExecStagePlan): Promise<number> {
  const baseline = new Set(plan.baseline ?? Object.keys(process.env));
  const keep = plan.keep;
  const drop = new Set(plan.drop);

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (keep.has(name)) {
      env[name] = value;
    } else if (drop.has(name)) {
      continue;
    } else if (!baseline.has(name)) {
      // injected by script/with-secrets but not selected by this route
      continue;
    } else {
      env[name] = value;
    }
  }

  // A candidate under trial runs instead of the installed release. An
  // explicit SKILL_GRAPH_BIN in the environment wins: it is the owner's
  // own choice.
  if (!env.SKILL_GRAPH_BIN) {
    const candidate = skillGraphCandidate();
    if (candidate) env.SKILL_GRAPH_BIN = candidate;
  }

  for (const name of plan.unset) {
    delete env[name];
  }

  for (const [dst, src] of plan.copy) {
    const value = env[dst] || env[src];
    if (value) {
      env[dst] = value;
    }
  }

  for (const [envName, secretName] of plan.require_cred) {
    if (!env[envName] && !env[secretName]) {
      throw new AgentError(
        `missing credential: set ${envName} or provide Infisical secret ${secretName} ` +
          "in environment `dev` (script/with-secrets)",
        EXIT_RUNTIME
      );
    }
  }

  for (const [name, value] of plan.assign) {
    if (value.startsWith(MODEL_MARKER)) {
      const modelId = value.slice(MODEL_MARKER.length);
      const content = readInlineConfig(env, name);
      content["model"] = modelId;
      env[name] = JSON.stringify(content);
    } else if (value.startsWith(PROVIDER_MARKER)) {
      // OpenCode custom-provider block: merge under `provider.<id>` into the
      // same inline config the model marker just touched (assign order is
      // preserved, so the model key is already present).
      const payload = value.slice(PROVIDER_MARKER.length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        throw new AgentError(
          `internal: invalid provider payload for ${name}`,
          EXIT_RUNTIME
        );
      }
      if (!isPlainObject(parsed)) {
        throw new AgentError(
          `internal: provider payload for ${name} must be an object`,
          EXIT_RUNTIME
        );
      }
      const content = readInlineConfig(env, name);
      const existing = content["provider"];
      if (existing !== undefined && !isPlainObject(existing)) {
        console.error(`agent: warning: existing ${name} provider is not an object; replacing it`);
      }
      const providers: Record<string, unknown> = isPlainObject(existing) ? existing : {};
      Object.assign(providers, parsed);
      content["provider"] = providers;
      env[name] = JSON.stringify(content);
    } else if (value.startsWith(PLUGIN_MARKER)) {
      let pluginPath: unknown;
      try {
        pluginPath = JSON.parse(value.slice(PLUGIN_MARKER.length));
      } catch {
        throw new AgentError(`internal: invalid OpenCode plugin path for ${name}`, EXIT_RUNTIME);
      }
      if (typeof pluginPath !== "string" || pluginPath.length === 0) {
        throw new AgentError(`internal: invalid OpenCode plugin path for ${name}`, EXIT_RUNTIME);
      }
      const content = readInlineConfig(env, name);
      const existing = content["plugins"];
      if (existing !== undefined && !Array.isArray(existing)) {
        console.error(`agent: warning: existing ${name} plugins is not an array; replacing it`);
      }
      const plugins: unknown[] = Array.isArray(existing) ? existing : [];
      if (!plugins.includes(pluginPath)) plugins.push(pluginPath);
      content["plugins"] = plugins;
      env[name] = JSON.stringify(content);
    } else if (value.startsWith(CRED_MARKER)) {
      const source = value.slice(CRED_MARKER.length);
      const resolved = env[source];
      if (!resolved) {
        throw new AgentError(`missing credential ${source} for ${name}`, EXIT_RUNTIME);
      }
      env[name] = resolved;
    } else if (value.startsWith(PARTICIPANT_MARKER)) {
      const harness = value.slice(PARTICIPANT_MARKER.length);
      const participantId = resolveMaceParticipantId(harness, env);
      if (participantId) env[name] = participantId;
      else delete env[name];
    } else {
      env[name] = value;
    }
  }

  const command = plan.command;
  const resolvedCmd = which(command[0], env["PATH"]);
  if (!resolvedCmd) {
    throw new AgentError(
      `harness not found: ${command[0]} (install it via pc-setup/mise)`,
      EXIT_RUNTIME
    );
  }
  const serverMarkers = command.flatMap((arg, index) => arg === OPENCODE_SERVER_MARKER ? [index] : []);
  if (serverMarkers.length > 1) {
    throw new AgentError("internal: multiple private OpenCode server markers", EXIT_RUNTIME);
  }
  if (serverMarkers.length === 0) {
    return runInherited(launchArgv(resolvedCmd, command.slice(1), env), env);
  }

  let privateServer: PrivateOpenCodeServer | undefined;
  let removeSignalHandlers: (() => void) | undefined;
  let terminationSignal: NodeJS.Signals | undefined;
  try {
    privateServer = await startPrivateOpenCodeServer(resolvedCmd, env);
    removeSignalHandlers = forwardSignalsToPrivateServer(privateServer.child, (signal) => {
      terminationSignal = signal;
    });
    try {
      await waitForPrivateOpenCodeServer(privateServer, env["OPENCODE_PASSWORD"]);
    } catch (error) {
      if (terminationSignal) return signalExitCode(terminationSignal);
      throw error;
    }
    if (terminationSignal) return signalExitCode(terminationSignal);
    const launchCommand = command.map((arg) =>
      arg === OPENCODE_SERVER_MARKER ? privateServer!.url : arg,
    );
    return await runInherited(launchArgv(resolvedCmd, launchCommand.slice(1), env), env);
  } finally {
    if (privateServer) await stopPrivateOpenCodeServer(privateServer.child);
    removeSignalHandlers?.();
  }
}

interface ExecStagePlan {
  command: string[];
  keep: Set<string>;
  copy: Array<[string, string]>;
  unset: string[];
  assign: Array<[string, string]>;
  require_cred: Array<[string, string]>;
  drop: string[];
  baseline: string[] | null;
}

export function cmdExec(argv: string[]): Promise<number> {
  // Stage 2, running inside script/with-secrets: parse the plan tokens and
  // exec the harness with the filtered environment.
  let baseline: string[] | null = null;
  let keep = new Set<string>();
  let drop: string[] = [];
  const unset: string[] = [];
  const copy: Array<[string, string]> = [];
  const assign: Array<[string, string]> = [];
  const cred: Array<[string, string]> = [];
  let ompGuardId: string | null = null;
  let ompGuardEnv: string | null = null;
  let ompGuardAgentDir: string | null = null;
  let ompGuardModelsPath: string | null = null;
  let ompGuardModelsSha: string | null = null;
  let command: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === "--") {
      command = argv.slice(index + 1);
      break;
    }
    if (token === "--baseline") {
      baseline = argv[index + 1] ? argv[index + 1].split(",") : [];
    } else if (token === "--keep") {
      keep = new Set(argv[index + 1] ? argv[index + 1].split(",") : []);
    } else if (token === "--drop") {
      drop = argv[index + 1] ? argv[index + 1].split(",") : [];
    } else if (token === "--unset") {
      unset.push(argv[index + 1]);
    } else if (token === "--copy") {
      const [dst, src] = argv[index + 1].split("=", 2);
      copy.push([dst, src]);
    } else if (token === "--assign") {
      const raw = argv[index + 1];
      const eq = raw.indexOf("=");
      assign.push([raw.slice(0, eq), raw.slice(eq + 1)]);
    } else if (token === "--cred") {
      const raw = argv[index + 1];
      const eq = raw.indexOf("=");
      cred.push([raw.slice(0, eq), raw.slice(eq + 1)]);
    } else if (token === "--omp-guard-id") {
      ompGuardId = argv[index + 1];
    } else if (token === "--omp-guard-env") {
      ompGuardEnv = argv[index + 1];
    } else if (token === "--omp-guard-agent-dir") {
      ompGuardAgentDir = argv[index + 1];
    } else if (token === "--omp-guard-models") {
      ompGuardModelsPath = argv[index + 1];
    } else if (token === "--omp-guard-models-sha") {
      ompGuardModelsSha = argv[index + 1];
    } else {
      throw new AgentError(`__exec: unexpected token '${token}'`);
    }
    index += 2;
  }
  if (command.length === 0) {
    throw new AgentError("__exec: no command given");
  }
  if (baseline === null) {
    throw new AgentError("__exec: --baseline is required");
  }
  if (ompGuardId !== null || ompGuardEnv !== null) {
    if (!ompGuardId || !ompGuardEnv) {
      throw new AgentError("__exec: --omp-guard-id and --omp-guard-env must be passed together");
    }
    // Re-check immediately before spawn: OMP config/dotenv/auth files may
    // have changed after the pre-fetch check (TOCTOU). Still not atomic with
    // OMP's own read, but the window is reduced to the final exec. The
    // omp_guard flags exist only on require_infisical routes, so the
    // implicit-switch recheck is too; other omp routes check at plan time.
    guardOmpImplicitSwitch(
      ompGuardId,
      ompGuardAgentDir ?? undefined
    );
    const customGuard =
      ompGuardAgentDir && ompGuardModelsPath && ompGuardModelsSha
        ? { agentDir: ompGuardAgentDir, modelsPath: ompGuardModelsPath, modelsSha256: ompGuardModelsSha }
        : undefined;
    guardOmpCredentialSource(ompGuardId, ompGuardEnv, customGuard);
  }
  const stage: ExecStagePlan = { command, keep, copy, unset, assign, require_cred: cred, drop, baseline };
  return finalize(stage);
}

