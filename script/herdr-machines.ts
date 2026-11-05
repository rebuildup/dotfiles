#!/usr/bin/env bun
/**
 * Reconcile saved Herdr machine profiles with the non-secret Git catalog in
 * config/herdr-machines.json. Existing profiles outside the catalog are never
 * removed. Adding a missing profile is opt-in because Herdr may ask to install
 * or replace a remote server while preparing it.
 */

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { realpathSync, readFileSync } from "node:fs";

export type ClientId = "windows" | "macos" | "wsl";

export type DesiredMachine = {
  nodeId: string;
  label: string;
  target: string;
  session: string;
  enabled: boolean;
  allowAdd?: boolean;
};

export type SavedMachine = {
  id: string;
  label: string;
  target: string;
  session: string;
  enabled: boolean;
};

export type Plan = {
  renames: Array<{ profile: SavedMachine; label: string; nodeId: string }>;
  enables: Array<{ profile: SavedMachine; nodeId: string }>;
  additions: DesiredMachine[];
  unmanaged: SavedMachine[];
};

const ROOT = dirname(dirname(realpathSync(import.meta.path)));
const MANIFEST_PATH = join(ROOT, "config", "herdr-machines.json");
const USAGE = `\
usage:
  bun script/herdr-machines.ts check [--client windows|macos|wsl]
  bun script/herdr-machines.ts sync [--client windows|macos|wsl] [--apply] [--add]

check             read-only comparison with this client's saved Herdr profiles
sync              print the plan; use --apply to rename/add profiles
--add             allow Herdr machine add for missing profiles (with Herdr's
                  own interactive prompts); requires --apply
--client          override platform detection for review/testing

Unknown saved profiles are reported and preserved. No profile is removed.
`;

function fail(message: string, exitCode = 1): never {
  console.error(message);
  process.exit(exitCode);
}

function detectClient(): ClientId {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  if (process.platform === "linux" && process.env.WSL_DISTRO_NAME) return "wsl";
  fail("unsupported client platform; pass --client windows|macos|wsl", 2);
}

function parseArgs(args: string[]): {
  action: "check" | "sync" | "help";
  client?: ClientId;
  apply: boolean;
  add: boolean;
} {
  const [first, ...rest] = args;
  const action = first === "check" || first === "sync" ? first : first === "help" || !first ? "help" : null;
  if (!action) fail(USAGE, 2);

  let client: ClientId | undefined;
  let apply = false;
  let add = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--client") {
      const value = rest[++i];
      if (value !== "windows" && value !== "macos" && value !== "wsl") {
        fail("--client must be windows, macos, or wsl", 2);
      }
      client = value;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--add") {
      add = true;
    } else {
      fail(`unknown argument: ${arg}\n${USAGE}`, 2);
    }
  }

  if (action === "check" && (apply || add)) fail("check is read-only; use sync for changes", 2);
  if (add && !apply) fail("--add requires --apply", 2);
  return { action, client, apply, add };
}

function loadManifest(path = MANIFEST_PATH): Record<ClientId, DesiredMachine[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(`cannot read Herdr machine catalog ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!parsed || typeof parsed !== "object") fail("Herdr machine catalog must be an object");
  const root = parsed as { version?: unknown; clients?: unknown };
  if (root.version !== 1 || !root.clients || typeof root.clients !== "object") {
    fail("Herdr machine catalog must have version 1 and a clients object");
  }

  const clients = root.clients as Record<string, unknown>;
  const result = {} as Record<ClientId, DesiredMachine[]>;
  for (const client of ["windows", "macos", "wsl"] as const) {
    const entries = clients[client];
    if (!Array.isArray(entries)) fail(`Herdr machine catalog clients.${client} must be an array`);
    const ids = new Set<string>();
    const labels = new Set<string>();
    const targets = new Set<string>();
    result[client] = entries.map((entry, index) => {
      if (!entry || typeof entry !== "object") fail(`clients.${client}[${index}] must be an object`);
      const machine = entry as Record<string, unknown>;
      for (const key of ["nodeId", "label", "target", "session"] as const) {
        if (typeof machine[key] !== "string" || !machine[key].trim()) {
          fail(`clients.${client}[${index}].${key} must be a non-empty string`);
        }
      }
      if (typeof machine.enabled !== "boolean") {
        fail(`clients.${client}[${index}].enabled must be a boolean`);
      }
      const normalized = machine as unknown as DesiredMachine;
      if (machine.allowAdd !== undefined && typeof machine.allowAdd !== "boolean") {
        fail(`clients.${client}[${index}].allowAdd must be a boolean`);
      }
      const targetKey = `${normalized.target}\0${normalized.session}`;
      if (ids.has(normalized.nodeId)) fail(`duplicate nodeId ${normalized.nodeId} in clients.${client}`);
      if (labels.has(normalized.label)) fail(`duplicate label ${normalized.label} in clients.${client}`);
      if (targets.has(targetKey)) fail(`duplicate target/session ${normalized.target}/${normalized.session} in clients.${client}`);
      ids.add(normalized.nodeId);
      labels.add(normalized.label);
      targets.add(targetKey);
      return normalized;
    });
  }
  return result;
}

export function planSync(desired: DesiredMachine[], saved: SavedMachine[]): Plan {
  const renames: Plan["renames"] = [];
  const enables: Plan["enables"] = [];
  const additions: DesiredMachine[] = [];
  const consumed = new Set<string>();

  for (const wanted of desired) {
    const matches = saved.filter((item) => item.target === wanted.target && item.session === wanted.session);
    if (matches.length > 1) {
      throw new Error(`multiple saved profiles match ${wanted.target}/${wanted.session}`);
    }
    if (matches.length === 1) {
      const profile = matches[0];
      consumed.add(profile.id);
      if (profile.label !== wanted.label) renames.push({ profile, label: wanted.label, nodeId: wanted.nodeId });
      if (profile.enabled !== wanted.enabled) enables.push({ profile, nodeId: wanted.nodeId });
    } else {
      additions.push(wanted);
    }
  }

  return {
    renames,
    enables,
    additions,
    unmanaged: saved.filter((item) => !consumed.has(item.id)),
  };
}

function runHerdr(args: string[], inherit = false) {
  const bin = process.env.HERDR_BIN || "herdr";
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
    windowsHide: true,
  });
  if (result.error) fail(`cannot run Herdr CLI (${bin}): ${result.error.message}`);
  if (result.status !== 0) {
    const detail = result.stderr?.trim() || result.stdout?.trim() || `exit ${result.status}`;
    fail(`Herdr CLI failed (${args.join(" ")}): ${detail}`);
  }
  return result.stdout ?? "";
}

function readSavedMachines(): SavedMachine[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(runHerdr(["machine", "list", "--json"]));
  } catch (error) {
    fail(`cannot parse herdr machine list --json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) fail("Herdr machine list JSON must be an array");
  return parsed.map((item, index) => {
    if (!item || typeof item !== "object") fail(`Herdr machine profile ${index} is invalid`);
    const row = item as Record<string, unknown>;
    for (const key of ["id", "label", "target", "session"] as const) {
      if (typeof row[key] !== "string") fail(`Herdr machine profile ${index} is missing ${key}`);
    }
    if (typeof row.enabled !== "boolean") fail(`Herdr machine profile ${index} is missing enabled`);
    return row as unknown as SavedMachine;
  });
}

function describePlan(plan: Plan): boolean {
  let clean = true;
  if (plan.renames.length === 0 && plan.enables.length === 0 && plan.additions.length === 0 && plan.unmanaged.length === 0) {
    console.log("ok      Herdr machine profiles match the Git catalog");
    return true;
  }
  for (const item of plan.renames) {
    clean = false;
    console.log(`rename  ${item.profile.label} -> ${item.label} (${item.nodeId})`);
  }
  for (const item of plan.enables) {
    clean = false;
    console.log(`enable  ${item.profile.label} (${item.nodeId})`);
  }
  for (const item of plan.additions) {
    clean = false;
    console.log(`missing ${item.label} (${item.nodeId}): ${item.target}, session=${item.session}`);
  }
  for (const item of plan.unmanaged) {
    clean = false;
    console.log(`keep    unmanaged profile ${item.label}: ${item.target}, session=${item.session}`);
  }
  return clean;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.action === "help") {
    console.log(USAGE);
    return;
  }

  const client = options.client ?? detectClient();
  const manifest = loadManifest();
  const plan = planSync(manifest[client], readSavedMachines());
  if (!options.apply) {
    const clean = describePlan(plan);
    if (!clean && options.action === "check") process.exitCode = 1;
    return;
  }

  for (const item of plan.renames) {
    runHerdr(["machine", "rename", "--label", item.label, item.profile.id], true);
    console.log(`renamed ${item.nodeId} -> ${item.label}`);
  }

  for (const item of plan.enables) {
    runHerdr(["machine", "enable", item.profile.id], true);
    console.log(`enabled ${item.nodeId}`);
  }

  if (plan.additions.length > 0 && !options.add) {
    for (const item of plan.additions) {
      console.log(`not added ${item.nodeId}; re-run with --add after SSH/Herdr reachability is verified`);
    }
  } else if (options.add) {
    for (const item of plan.additions) {
      if (item.allowAdd === false) {
        console.log(`not added ${item.nodeId}; catalog gate is closed pending SSH PoC and endpoint verification`);
        continue;
      }
      runHerdr([
        "machine",
        "add",
        item.target,
        "--label",
        item.label,
        "--remote-session",
        item.session,
      ], true);
      console.log(`added ${item.nodeId} -> ${item.label}`);
    }
  }

  const remaining = planSync(manifest[client], readSavedMachines());
  const clean = describePlan(remaining);
  if (!clean) process.exitCode = 1;
}

if (import.meta.main) void main();
