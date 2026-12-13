/**
 * Session-0 relocation for managed agent execution on Windows.
 *
 * pc-setup#520 / dotfiles#357: agent harness processes launched from an
 * interactive session-1 console can surface windows on the user's desktop
 * (console allocation, default-terminal delegation, child processes).
 * The certified non-interfering boundary is the existing session-0 sshd
 * (pc-setup ADR-0037): the execution body runs in session 0 while the
 * interactive frontend (terminal, TUI) stays in session 1.
 *
 * This module implements the launcher-side half of that split: when
 * DOTFILES_AGENT_SESSION0=1 is set on Windows, exec routes re-exec the
 * same agent.ts inside the session-0 sshd via `ssh device-windows` and
 * forward argv/stdio/exit code. The remote side marks the process with
 * DOTFILES_AGENT_S0=1 so relocation happens at most once.
 *
 * Opt-in only: the env flag is unset by default so tests, CI and
 * non-interactive callers keep the historical local behavior until the
 * boundary is certified end-to-end. Fail-closed: if ssh cannot reach the
 * session-0 listener the command fails; there is no session-1 fallback.
 */

import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config";
import { invokedScriptPath, shortcutMap } from "./shortcuts";

export const SESSION0_ENABLE_ENV = "DOTFILES_AGENT_SESSION0";
export const SESSION0_MARKER_ENV = "DOTFILES_AGENT_S0";
export const SESSION0_HOST_ENV = "DOTFILES_AGENT_S0_HOST";
const DEFAULT_HOST = "device-windows";

/** Commands that never spawn a managed harness; they stay local. */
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

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** True when argv resolves to a harness/shortcut exec route. Config load
 * failures return false so the normal path reports the error locally. */
function isExecRoute(argv: string[], launcherBase: string): boolean {
  const first = argv[0];
  if (!first || LOCAL_ONLY.has(first)) return false;
  let config;
  try {
    config = loadConfig();
  } catch {
    return false;
  }
  if (first in config.harnesses || first in shortcutMap(config)) return true;
  if (EXEC_SUBCOMMANDS.has(first)) return true;
  const invoked = invokedScriptPath(launcherBase);
  if (!invoked) return false;
  const name = basename(invoked);
  return (
    name !== launcherBase &&
    name !== "agent" &&
    name !== "bun" &&
    name.includes("-") &&
    name in shortcutMap(config)
  );
}

/**
 * Re-exec into the session-0 sshd when the session-0 boundary is enabled.
 * Returns the remote exit code, or null when relocation does not apply.
 */
export async function maybeRelocateToSession0(
  argv: string[],
  launcherBase: string,
): Promise<number | null> {
  if (process.platform !== "win32") return null;
  if (process.env[SESSION0_ENABLE_ENV] !== "1") return null;
  if (process.env[SESSION0_MARKER_ENV] === "1") return null;
  // Already inside an ssh session (e.g. agent launched over ssh): the
  // body is already wherever the listener put it; do not re-relocate.
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return null;
  if (!isExecRoute(argv, launcherBase)) return null;

  const host = process.env[SESSION0_HOST_ENV] ?? DEFAULT_HOST;
  const agentPath = realpathSync(
    fileURLToPath(new URL("../agent.ts", import.meta.url)),
  );
  const remoteScript = [
    `$env:${SESSION0_MARKER_ENV}='1'`,
    `$env:${SESSION0_ENABLE_ENV}='1'`,
    `& bun ${psQuote(agentPath)} ${argv.map(psQuote).join(" ")}`,
    "exit $LASTEXITCODE",
  ].join("\n");
  const encoded = Buffer.from(remoteScript, "utf16le").toString("base64");
  const remoteCmd = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;

  const tty = Boolean(process.stdout.isTTY);
  const sshArgs = [
    "ssh",
    ...(tty ? ["-tt"] : []),
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    host,
    remoteCmd,
  ];
  console.error(
    `agent: relocating managed execution to session-0 via ssh ${host} (pc-setup#520)`,
  );
  const proc = Bun.spawn(sshArgs, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await proc.exited;
}
