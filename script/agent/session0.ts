/**
 * Session-0 relocation for managed agent execution on Windows.
 *
 * pc-setup#520 / dotfiles#357 / pc-setup#529: agent harness processes
 * launched from an interactive session-1 console can surface windows on
 * the user's desktop (console allocation, default-terminal delegation,
 * child processes). The certified non-interfering boundary is the
 * session-0 sshd (pc-setup ADR-0037): the execution body runs in
 * session 0 under the dedicated non-admin `svc-agent` identity while
 * the interactive frontend stays in session 1.
 *
 * TRUSTED ADMISSION — this module deliberately does NOT trust:
 *   - environment flags (DOTFILES_AGENT_SESSION0 and friends are gone)
 *   - SSH_CONNECTION / SSH_TTY / self-declared markers
 *   - caller-supplied hosts, users, or keys
 *
 * Instead it reads an admin-provisioned admission file at a fixed
 * machine-local path (C:\ProgramData\pc-setup\exec-identity\armed.json,
 * written by pc-setup arm-exec-route.ps1, readable but not writable by
 * the interactive user). The file binds:
 *   - the dedicated ssh config (Host alias, User svc-agent, dedicated
 *     IdentityFile, pinned UserKnownHostsFile, StrictHostKeyChecking)
 *   - the expected remote entry script and bun binary
 *   - the expected svc-agent SID, which the REMOTE side re-verifies
 *     against the live token before dispatching (agent-remote.ts)
 *
 * Gating: relocation applies on win32 whenever the armed file exists
 * and argv resolves to an exec route. There is no opt-in flag — once
 * provisioning arms the boundary, every managed exec route is forced
 * through it (fail-closed: ssh failure returns nonzero, never a
 * session-1 fallback). Before provisioning the file is absent and
 * behavior is unchanged (legacy local execution).
 *
 * Recursion is impossible by construction: the remote side runs
 * agent-remote.ts, a different entry that contains no relocation
 * logic, and verifies SessionId=0 + SID before dispatching.
 */

import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config";
import { invokedScriptPath, shortcutMap } from "./shortcuts";

/** Fixed admission file written by pc-setup provisioning (admin-only
 * writable). Its absence means the boundary is not armed. */
export const SESSION0_ARMED_PATH =
  "C:\\ProgramData\\pc-setup\\exec-identity\\armed.json";

export interface Session0Armed {
  version: number;
  /** Dedicated ssh -F config (admin-owned; pins host alias, user,
   * identity file, known_hosts). */
  sshConfigPath: string;
  /** Host alias inside that config (e.g. "agent-exec"). */
  sshAlias: string;
  /** svc-agent SID (S-1-5-...) the remote side must verify. */
  expectedSid: string;
  /** Absolute path of script/agent-remote.ts inside the dotfiles repo. */
  remoteEntry: string;
  /** Absolute path of the bun binary usable by svc-agent. */
  bunPath: string;
  /** Optional admin-provisioned env file (e.g. INFISICAL_TOKEN) the
   * remote entry loads into process.env. Never logged. */
  secretsEnvFile?: string;
}

/** Commands that never spawn a managed harness; they stay local. A
 * configured harness with the same name still wins for guide/routes per
 * the dispatcher precedence, so these are only excluded AFTER the
 * harness check in isExecRoute. `__exec` is the internal stage-2 protocol
 * and must run in whichever session its parent already occupies — the
 * remote side's own __exec children therefore stay inside session 0. */
const LOCAL_ONLY = new Set([
  "__exec",
  "help",
  "--help",
  "-h",
  "--version",
  "-V",
  "version",
  "list",
  "check",
  "models",
  "shortcuts",
  "attest",
  "guide",
  "routes",
  "fallback",
]);

/** Subcommands that execute a harness (or remote job) and must relocate. */
const EXEC_SUBCOMMANDS = new Set(["native", "task", "review", "hoody"]);

function isExecRoute(argv: string[], launcherBase: string): boolean {
  const first = argv[0];
  if (!first || first === "__exec") return false;
  let config;
  try {
    config = loadConfig();
  } catch {
    return false;
  }
  // A configured harness always wins over the guide/routes metadata
  // commands (same precedence as the dispatcher), so check it first.
  if (first in config.harnesses) return true;
  if (LOCAL_ONLY.has(first)) return false;
  const smap = shortcutMap(config);
  if (first in smap) return true;
  if (EXEC_SUBCOMMANDS.has(first)) return true;
  const invoked = invokedScriptPath(launcherBase);
  if (!invoked) return false;
  const name = basename(invoked);
  return (
    name !== launcherBase &&
    name !== "agent" &&
    name !== "bun" &&
    name.includes("-") &&
    name in smap
  );
}

/** Read and validate the admission file. Returns null when the boundary
 * is not armed or the file is malformed (treated as not armed — a
 * corrupt admission file must not silently relocate to an attacker-
 * controlled endpoint, and must not break pre-provisioning usage). */
export function loadSession0Armed(): Session0Armed | null {
  if (process.platform !== "win32") return null;
  let raw: string;
  try {
    raw = readFileSync(SESSION0_ARMED_PATH, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const a = parsed as Partial<Session0Armed>;
  if (
    typeof a !== "object" ||
    a === null ||
    typeof a.sshConfigPath !== "string" ||
    typeof a.sshAlias !== "string" ||
    typeof a.expectedSid !== "string" ||
    !/^S-1-5-[\d-]+$/.test(a.expectedSid) ||
    typeof a.remoteEntry !== "string" ||
    typeof a.bunPath !== "string"
  ) {
    return null;
  }
  return a as Session0Armed;
}

/**
 * Re-exec into the session-0 sshd when the boundary is armed.
 * Returns the remote exit code, or null when relocation does not apply
 * (non-Windows, not armed, or not an exec route).
 *
 * Fail-closed: once armed, an ssh/transport failure exits nonzero —
 * there is deliberately no session-1 fallback.
 */
export async function maybeRelocateToSession0(
  argv: string[],
  launcherBase: string,
): Promise<number | null> {
  if (process.platform !== "win32") return null;
  const armed = loadSession0Armed();
  if (!armed) return null;
  if (!isExecRoute(argv, launcherBase)) return null;

  // Canonical argv for the remote dispatch: when the local process was
  // invoked through a shortcut link, the route name lives in the invoked
  // file name, not argv — recover it exactly like the dispatcher does so
  // the remote side sees the same route spelling.
  let effectiveArgv = argv;
  const invoked = invokedScriptPath(launcherBase);
  if (invoked) {
    const name = basename(invoked);
    let smap: Record<string, unknown> = {};
    try {
      smap = shortcutMap(loadConfig());
    } catch {
      smap = {};
    }
    if (
      name !== launcherBase &&
      name !== "agent" &&
      name !== "bun" &&
      name.includes("-") &&
      name in smap &&
      !(argv[0] && argv[0] in smap)
    ) {
      effectiveArgv = [name, ...argv];
    }
  }

  // Everything caller-controlled crosses as ONE base64 JSON payload; the
  // remote entry decodes it. Paths come from the admin-owned armed file,
  // never from the environment or argv.
  const payload = Buffer.from(
    JSON.stringify({ cwd: process.cwd(), argv: effectiveArgv }),
    "utf8",
  ).toString("base64");
  const remoteEntry = realpathSync(
    fileURLToPath(new URL("../agent-remote.ts", import.meta.url)),
  );
  // The ssh target is this same machine (session-0 sshd on localhost),
  // so the module location IS the remote path. armed.remoteEntry is
  // recorded by provisioning for verification/drift detection only.
  const remoteCmd = `"${armed.bunPath}" "${remoteEntry}" ${payload}`;

  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const sshArgs = [
    "ssh",
    "-F",
    armed.sshConfigPath,
    ...(tty ? ["-tt"] : []),
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    armed.sshAlias,
    remoteCmd,
  ];
  console.error(
    `agent: relocating managed execution to session-0 via ssh ${armed.sshAlias} (pc-setup#520)`,
  );
  const proc = Bun.spawn(sshArgs, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}
