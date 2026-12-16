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
 * Instead it reads admin-provisioned files at fixed machine-local paths
 * under C:\ProgramData\pc-setup\exec-identity\ (written by pc-setup
 * arm-session0.ps1; the directory ACL grants the interactive user
 * read-only access, so unelevated tampering is impossible):
 *
 *   boundary.json — deployment policy marker. Three states:
 *     absent + no deployment marker -> "legacy": boundary never
 *                          deployed, local exec permitted
 *     absent + deployment marker  -> "halted": boundary WAS deployed
 *                          (pc-setup#550) but the policy file was lost
 *                          (e.g. C:\ProgramData\pc-setup deleted). File
 *                          absence is ambiguous, so a registry marker
 *                          outside ProgramData decides: deletion must
 *                          fail CLOSED, never silently reopen session-1.
 *     {"state":"armed"}  -> relocation required; armed.json must be valid
 *     {"state":"halted"} -> safe stop: exec routes are REFUSED (never a
 *                          silent return to the legacy session-1 route)
 *     present but unreadable/malformed/unknown -> treated as "halted"
 *   armed.json    — ssh config path, host alias, expected svc-agent SID,
 *                    remote entry path, bun path, optional secrets env
 *                    file. Missing/corrupt WHILE state=armed is a refuse,
 *                    not a fallback.
 *
 * The only way back to "legacy" is the explicit admin `-Retire` operation
 * in arm-session0.ps1, which removes the policy marker entirely.
 *
 * `__exec` (the internal stage-2 protocol) is not a relocation route but
 * must not become a bypass either: once the boundary is deployed, a
 * session-1 `__exec` is refused unless the live process session is 0
 * (the remote side's own children legitimately run there). The check
 * queries the OS session id — never an environment claim.
 *
 * Gating: relocation applies on win32 whenever the boundary is armed
 * and argv resolves to an exec route. Fail-closed: ssh failure, halted
 * policy, or a missing/malformed admission file all exit nonzero —
 * there is deliberately no session-1 fallback.
 *
 * Recursion is impossible by construction: the remote side runs
 * agent-remote.ts, a different entry that contains no relocation
 * logic, and verifies SessionId=0 + SID + policy state before
 * dispatching.
 */

import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { loadConfig } from "./config";
import { invokedScriptPath, shortcutMap } from "./shortcuts";

/** Fixed admission file written by pc-setup provisioning (admin-only
 * writable). Its absence means the boundary is not armed. */
export const SESSION0_ARMED_PATH =
  "C:\\ProgramData\\pc-setup\\exec-identity\\armed.json";

/** Deployment policy marker written by arm-session0.ps1. Its presence
 * (in any state) means the boundary has been deployed at least once;
 * absence means legacy local execution is still permitted. */
export const SESSION0_POLICY_PATH =
  "C:\\ProgramData\\pc-setup\\exec-identity\\boundary.json";

/** Exit code for boundary refusals (shared with agent-remote.ts). */
export const EXIT_BOUNDARY_REFUSED = 42;

/** Registry deployment marker written by pc-setup arm-session0.ps1
 * -Activate (value Deployed=1 under HKLM\SOFTWARE\pc-setup\exec-identity)
 * and removed only by -Retire. It lives outside C:\ProgramData so a
 * wholesale deletion of the exec-identity directory cannot erase the
 * record that the boundary was ever deployed (pc-setup#550). */
const SESSION0_DEPLOYED_KEY =
  "HKLM\\SOFTWARE\\pc-setup\\exec-identity";
const SESSION0_DEPLOYED_VALUE = "Deployed";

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
  /** Optional admin-provisioned env file (e.g. Infisical Universal Auth
   * clientId/clientSecret, exchanged for a process-scoped
   * INFISICAL_TOKEN by agent-remote) the remote entry loads into
   * process.env. Never logged. */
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

/** Deployment policy state derived from boundary.json. */
export type BoundaryState = "legacy" | "armed" | "halted";

/**
 * Whether the session-0 boundary was ever activated on this machine.
 * Reads the HKLM deployment marker via reg.exe (no registry API in
 * Bun). Only consulted when boundary.json is absent — an existing
 * policy file is authoritative on its own. Fail-safe direction: any
 * probe error returns false, which preserves the pre-marker legacy
 * behavior for machines that were never deployed; machines armed
 * before the marker existed keep working via their boundary.json and
 * only lose fail-closed protection if ProgramData is wiped before
 * they re-run arm-session0.ps1 -Activate.
 */
export function loadDeployedMarker(): boolean {
  if (process.platform !== "win32") return false;
  const r = spawnSync(
    "reg.exe",
    [
      "query",
      SESSION0_DEPLOYED_KEY,
      "/v",
      SESSION0_DEPLOYED_VALUE,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  if (r.status !== 0) return false;
  return /Deployed\s+REG_DWORD\s+0x1/i.test(r.stdout || "");
}

/**
 * Read the deployment policy marker. Pure file→state mapping plus the
 * registry deployment probe on the absent-file path (callers decide
 * when it applies):
 *   - file absent, no deployment marker -> "legacy" (never deployed)
 *   - file absent, deployment marker    -> "halted" (deployed, policy
 *     lost — pc-setup#550 fail-open fix; never silently legacy)
 *   - {"state":"armed"}      -> "armed"
 *   - {"state":"halted"}     -> "halted" (safe stop)
 *   - anything else          -> "halted" (fail closed: a present but
 *     unreadable/malformed/unknown policy must never reopen the legacy
 *     route)
 */
export function loadBoundaryState(
  policyPath: string = SESSION0_POLICY_PATH,
  isDeployed: () => boolean = loadDeployedMarker,
): BoundaryState {
  let raw: string;
  try {
    raw = readFileSync(policyPath, "utf8");
  } catch (err) {
    // ENOENT is ambiguous: never deployed OR deployed-then-lost. The
    // registry marker (written at -Activate, removed only at -Retire)
    // disambiguates — its presence means the boundary was deployed, so
    // a missing policy file is a fault, not an opt-out. Any other read
    // failure on an existing policy file (EACCES, EIO, ...) is a
    // deployed-boundary fault: fail closed as halted.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return isDeployed() ? "halted" : "legacy";
    }
    return "halted";
  }
  try {
    const p = JSON.parse(
      raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw,
    ) as { state?: unknown };
    if (p && typeof p === "object" && p.state === "armed") return "armed";
    return "halted";
  } catch {
    return "halted";
  }
}

/**
 * Read and validate the admission file. Returns null when the file is
 * absent or malformed — callers MUST treat null as a refusal whenever
 * the policy state is "armed" (a corrupt admission file must not
 * silently relocate to an attacker-controlled endpoint, and must not
 * break pre-deployment usage where the policy file itself is absent).
 */
export function loadSession0Armed(
  armedPath: string = SESSION0_ARMED_PATH,
): Session0Armed | null {
  let raw: string;
  try {
    raw = readFileSync(armedPath, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    // Strip a UTF-8 BOM: pc-setup writes these files with PS5.1
    // Set-Content -Encoding utf8, which emits one, and JSON.parse
    // rejects it (pc-setup#550 — every armed boundary read as halted).
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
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

export type Session0Gate =
  | { action: "legacy" }
  | { action: "refuse"; reason: string }
  | { action: "relocate"; armed: Session0Armed };

/**
 * Pure gate decision for an exec route, given the already-read policy
 * state and admission file. Separated from file IO so the fail-closed
 * matrix is directly testable:
 *
 *   legacy  + anything        -> legacy   (never deployed)
 *   halted  + anything        -> refuse   (safe stop, no fallback)
 *   armed   + valid armed     -> relocate
 *   armed   + missing/corrupt -> refuse   (deployed but broken)
 */
export function gateSession0Exec(
  state: BoundaryState,
  armed: Session0Armed | null,
  armedPath: string = SESSION0_ARMED_PATH,
): Session0Gate {
  if (state === "legacy") return { action: "legacy" };
  if (state === "halted") {
    return {
      action: "refuse",
      reason:
        "session-0 execution boundary is HALTED (safe stop). " +
        "Exec routes are refused rather than falling back to the " +
        "legacy session-1 route. Admin: re-arm or retire via " +
        "pc-setup arm-session0.ps1.",
    };
  }
  if (!armed) {
    return {
      action: "refuse",
      reason:
        `session-0 boundary is armed but the admission file is ` +
        `missing or malformed: ${armedPath}`,
    };
  }
  return { action: "relocate", armed };
}

/** Live OS session id of this process, or null when it cannot be
 * determined. Uses the process token/session via PowerShell — an
 * environment variable would be forgeable and is never consulted. */
function currentSessionId(): number | null {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "[Diagnostics.Process]::GetCurrentProcess().SessionId",
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  if (r.status !== 0) return null;
  const n = Number((r.stdout || "").trim());
  return Number.isInteger(n) ? n : null;
}

/**
 * `__exec` bypass guard. The internal stage-2 protocol runs the harness
 * directly, so once the boundary is deployed a session-1 `__exec`
 * would silently bypass relocation. Rule:
 *   - boundary not deployed (legacy)     -> allow (pre-deployment use)
 *   - live session is 0                  -> allow (remote side's own
 *     children legitimately spawn __exec inside session 0)
 *   - anything else / probe failure      -> refuse (fail closed)
 * Returns the exit code to refuse with, or null to proceed.
 */
export function guardSession1Exec(): number | null {
  if (process.platform !== "win32") return null;
  const state = loadBoundaryState();
  if (state === "legacy") return null;
  const sid = currentSessionId();
  if (sid === 0) return null;
  console.error(
    `agent: __exec refused — boundary state=${state} and this ` +
      `process runs in session ${sid ?? "unknown"} (expected 0). ` +
      `Use a managed exec route; the boundary never falls back.`,
  );
  return EXIT_BOUNDARY_REFUSED;
}

/**
 * Re-exec into the session-0 sshd when the boundary requires it.
 * Returns the remote exit code, a refusal exit code, or null when
 * relocation does not apply (non-Windows, not an exec route, or the
 * boundary was never deployed).
 *
 * Fail-closed: once deployed (policy file present), halted state,
 * missing/corrupt admission, or ssh/transport failure all exit
 * nonzero — there is deliberately no session-1 fallback.
 */
export async function maybeRelocateToSession0(
  argv: string[],
  launcherBase: string,
): Promise<number | null> {
  if (process.platform !== "win32") return null;
  if (!isExecRoute(argv, launcherBase)) return null;

  const state = loadBoundaryState();
  const armed =
    state === "armed" ? loadSession0Armed() : null;
  const gate = gateSession0Exec(state, armed);
  if (gate.action === "legacy") return null;
  if (gate.action === "refuse") {
    console.error(`agent: ${gate.reason}`);
    return EXIT_BOUNDARY_REFUSED;
  }
  const admission = gate.armed;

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
  // so the module location IS the remote path. admission.remoteEntry is
  // recorded by provisioning for verification/drift detection only.
  const remoteCmd = `"${admission.bunPath}" "${remoteEntry}" ${payload}`;

  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const sshArgs = [
    "ssh",
    "-F",
    admission.sshConfigPath,
    ...(tty ? ["-tt"] : []),
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    admission.sshAlias,
    remoteCmd,
  ];
  console.error(
    `agent: relocating managed execution to session-0 via ssh ${admission.sshAlias} (pc-setup#520)`,
  );
  const proc = Bun.spawn(sshArgs, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}
