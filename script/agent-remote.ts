#!/usr/bin/env bun
/**
 * Session-0 remote entry for managed agent execution on Windows.
 *
 * pc-setup#520 / dotfiles#357 / pc-setup#529: this is the REMOTE half of
 * the session-0 boundary. The local launcher (script/agent.ts via
 * script/agent/session0.ts) re-execs managed exec routes here through
 * the dedicated `agent-exec` ssh alias, which lands inside the session-0
 * sshd as the provisioned non-admin `svc-agent` identity.
 *
 * Before dispatching anything this entry VERIFIES the boundary from the
 * live token — never from environment claims:
 *   - deployment policy boundary.json must be state "armed"
 *     (C:\ProgramData\pc-setup\exec-identity\, admin-owned)
 *   - process SessionId must be 0
 *   - token SID must equal the armed admission file's expectedSid
 *     (armed.json, same directory)
 *
 * On any mismatch it refuses (exit 42) — fail closed. It contains NO
 * relocation logic, so recursion is impossible by construction.
 *
 * Payload: argv[2] is a base64 JSON object { cwd, argv } produced by
 * the local side. cwd is restored when it still exists.
 *
 * Secrets: when armed.secretsEnvFile is set (admin-provisioned, svc-
 * agent-only ACL — e.g. Infisical Universal Auth clientId/clientSecret
 * for the session-0 Machine Identity), its KEY=VALUE lines are loaded
 * into process.env before dispatch. Universal Auth credentials are
 * exchanged for a short-lived INFISICAL_TOKEN in-process; values are
 * never logged or placed in argv.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { dispatchAgent } from "./agent.ts";
import { loadConfig } from "./agent/config.ts";
import {
  EXIT_BOUNDARY_REFUSED,
  SESSION0_ARMED_PATH,
  loadBoundaryState,
  type Session0Armed,
} from "./agent/session0.ts";
import { AgentError } from "./agent/errors.ts";

const EXIT_REFUSED = EXIT_BOUNDARY_REFUSED;
const LAUNCHER_BASE = basename(fileURLToPath(import.meta.url));

interface RemotePayload {
  cwd?: string;
  argv?: string[];
}

function fail(msg: string): never {
  console.error(`agent-remote: ${msg}`);
  process.exit(EXIT_REFUSED);
}

/** Measure the live session/SID via powershell — the same facts the
 * boundary tests assert, taken from the OS token, not the environment. */
function measureIdentity(): { sessionId: number; sid: string } {
  const ps = [
    "$p=[Diagnostics.Process]::GetCurrentProcess().SessionId",
    "$s=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "Write-Output ($p.ToString()+'|'+$s)",
  ].join(";");
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", ps],
    { encoding: "utf8" },
  );
  if (r.status !== 0) fail(`identity probe failed: ${r.stderr || r.error}`);
  const line = (r.stdout || "").trim().split(/\r?\n/).pop() || "";
  const m = line.match(/^(\d+)\|(S-1-5-[\d-]+)$/);
  if (!m) fail(`identity probe unparsable: ${line}`);
  return { sessionId: Number(m[1]), sid: m[2] };
}

function loadArmed(): Session0Armed {
  let raw: string;
  try {
    raw = readFileSync(SESSION0_ARMED_PATH, "utf8");
  } catch {
    fail(`admission file unreadable: ${SESSION0_ARMED_PATH}`);
  }
  try {
    return JSON.parse(raw) as Session0Armed;
  } catch {
    fail("admission file malformed");
  }
}

function loadSecretsEnv(path: string): void {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    fail(`secrets env file unreadable: ${path}`);
  }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let value = t.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // Never overwrite an already-present variable: the caller's own
    // environment wins over the provisioned file.
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/**
 * Session-0 has no interactive logon session, so the Infisical CLI
 * keyring backend is unreachable. When the provisioned secrets env
 * carries Universal Auth credentials (INFISICAL_UNIVERSAL_AUTH_CLIENT_ID
 * / _CLIENT_SECRET — the bootstrap secret, svc-agent-only ACL), exchange
 * them for a short-lived access token and inject it as INFISICAL_TOKEN,
 * process-scoped only. The token is never written to disk or logged.
 * No-op when INFISICAL_TOKEN is already present or no MI credentials
 * are provisioned.
 */
async function ensureInfisicalToken(): Promise<void> {
  if (process.env.INFISICAL_TOKEN) return;
  const clientId = process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID;
  const clientSecret = process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return;
  const site =
    process.env.INFISICAL_SITE_URL || "https://secrets.rebuildup.dev";
  const res = await fetch(`${site}/api/v1/auth/universal-auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  if (!res.ok) {
    fail(`infisical universal-auth login failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { accessToken?: string };
  if (!body.accessToken) fail("infisical universal-auth login: no accessToken");
  process.env.INFISICAL_TOKEN = body.accessToken;
}

/**
 * Whether the relocated route can reach the with-secrets (Infisical)
 * stage. Native launches use harness subscription auth and never fetch
 * provider secrets, so they must not depend on an Infisical login —
 * an unavailable MI endpoint would otherwise kill a route that does
 * not need it. Mirrors the dispatcher's native detection: `native`
 * subcommand, or `<harness>` with no provider argument.
 */
function routeNeedsInfisical(argv: string[]): boolean {
  const first = argv[0];
  if (first === "native") return false;
  try {
    const config = loadConfig();
    if (first in config.harnesses && argv.length < 2) return false;
  } catch {
    // Config unreadable: assume the route may need secrets (fail toward
    // availability of the managed path; dispatch will surface the
    // config error itself).
  }
  return true;
}

async function main(): Promise<number> {
  const b64 = process.argv[2];
  if (!b64) fail("usage: agent-remote <base64-payload>");
  let payload: RemotePayload;
  try {
    payload = JSON.parse(
      Buffer.from(b64, "base64").toString("utf8"),
    ) as RemotePayload;
  } catch {
    fail("payload is not valid base64 JSON");
  }
  const argv = Array.isArray(payload.argv) ? payload.argv : [];
  if (argv.length === 0) fail("payload argv is empty");

  // The remote entry exists solely to serve the armed boundary: it
  // refuses unless the deployment policy is "armed". A halted policy
  // (safe stop) or a missing/malformed marker must not be bypassed by
  // connecting to the agent-exec alias directly.
  const policy = loadBoundaryState();
  if (policy !== "armed") {
    fail(`boundary policy state=${policy} (expected armed)`);
  }

  const armed = loadArmed();
  const id = measureIdentity();
  if (id.sessionId !== 0) {
    fail(`refusing: SessionId=${id.sessionId} (expected 0)`);
  }
  if (id.sid !== armed.expectedSid) {
    fail(`refusing: token SID ${id.sid} != armed ${armed.expectedSid}`);
  }

  if (typeof payload.cwd === "string" && payload.cwd) {
    try {
      process.chdir(payload.cwd);
    } catch {
      console.error(
        `agent-remote: cwd unavailable: ${payload.cwd} (continuing in ${process.cwd()})`,
      );
    }
  }

  if (armed.secretsEnvFile) loadSecretsEnv(armed.secretsEnvFile);
  if (routeNeedsInfisical(argv)) await ensureInfisicalToken();
  // The Universal Auth pair is the durable bootstrap secret: once the
  // short-lived INFISICAL_TOKEN exists (or was already provisioned) it
  // has served its purpose. Remove both from process.env so no
  // descendant — managed or native route, harness plugins included —
  // can inherit them.
  delete process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID;
  delete process.env.INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET;

  return dispatchAgent(argv, LAUNCHER_BASE);
}

// agent-remote.ts is always an entry point (never imported), but keep the
// same import.meta.main discipline as agent.ts for consistency.
if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error) {
    if (error instanceof AgentError) {
      console.error(`agent: ${error.message}`);
      process.exit(error.code);
    }
    throw error;
  }
}
