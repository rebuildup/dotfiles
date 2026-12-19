#!/usr/bin/env bun
import { constants, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Json, checkoutKind, merge, stable } from "./claude-settings";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const payload = join(root, "home", "guard");

export function composeCodex(current: string, desired: string): string {
  const live = JSON.parse(current) as Json;
  const rule = JSON.parse(desired) as Json;
  if (!rule || typeof rule !== "object" || Array.isArray(rule) ||
      !rule.hooks || typeof rule.hooks !== "object" || Array.isArray(rule.hooks) ||
      !Array.isArray(rule.hooks.PreToolUse)) {
    throw new Error("Invalid managed Codex hook rule");
  }
  if (!live || typeof live !== "object" || Array.isArray(live) ||
      (live.hooks !== undefined && (!live.hooks || typeof live.hooks !== "object" || Array.isArray(live.hooks))) ||
      (live.hooks?.PreToolUse !== undefined && !Array.isArray(live.hooks.PreToolUse))) {
    throw new Error("Invalid Codex hooks configuration");
  }

  const managedHooks = rule.hooks?.PreToolUse;
  const managedEntry = Array.isArray(managedHooks) ? managedHooks[0] : undefined;
  const managedEntryObject = managedEntry && typeof managedEntry === "object" && !Array.isArray(managedEntry)
    ? managedEntry as Record<string, Json>
    : undefined;
  const managedEntryHooks = managedEntryObject?.hooks;
  const managedHook = Array.isArray(managedEntryHooks) ? managedEntryHooks[0] : undefined;
  if (!managedEntryObject || !managedHook || typeof managedHook !== "object" || Array.isArray(managedHook)) {
    throw new Error("Invalid managed Codex hook rule");
  }

  const previousWindowsCommand = 'bun "$env:USERPROFILE/.config/dotfiles/agent-guard.mjs" --hook';
  const previousHook: Json = { ...managedHook, commandWindows: previousWindowsCommand };
  let base = live;
  const preToolUse = live.hooks?.PreToolUse;
  if (Array.isArray(preToolUse)) {
    let migrated = false;
    const entries = preToolUse.flatMap((entry): Json[] => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
          entry.matcher !== managedEntryObject.matcher || !Array.isArray(entry.hooks)) return [entry];
      const hooks = entry.hooks;
      const remaining = hooks.filter((hook) => stable(hook) !== stable(previousHook));
      if (remaining.length === hooks.length) return [entry];
      migrated = true;
      return remaining.length ? [{ ...entry, hooks: remaining }] : [];
    });
    if (migrated) base = { ...live, hooks: { ...live.hooks, PreToolUse: entries } };
  }

  const next = merge(base, rule);
  return stable(next) === stable(live) ? current : JSON.stringify(next, null, 2) + "\n";
}

export function composeAgy(current: string, desired: string): string {
  const live = JSON.parse(current) as Json;
  const rule = JSON.parse(desired) as Json;
  if (!live || typeof live !== "object" || Array.isArray(live)) throw new Error("Invalid Antigravity hooks configuration");
  const liveObj = live as Record<string, Json>;
  const ruleObj = rule as Record<string, Json>;
  for (const [name, value] of Object.entries(ruleObj)) {
    if (Object.prototype.hasOwnProperty.call(liveObj, name) && stable(liveObj[name]) !== stable(value)) {
      throw new Error(`Existing Antigravity hook ${name} differs from dotfiles`);
    }
  }
  const next = { ...liveObj, ...ruleObj };
  return stable(next) === stable(live) ? current : JSON.stringify(next, null, 2) + "\n";
}

export function composeVibe(current: string, desired: string): string {
  const live = Bun.TOML.parse(current) as { hooks?: Array<{ name: string }> };
  const rules = Bun.TOML.parse(desired) as { hooks: Array<{ name: string }> };
  if (live.hooks !== undefined && !Array.isArray(live.hooks)) throw new Error("Invalid Vibe hooks configuration");
  const existing = live.hooks?.filter(hook => hook.name === rules.hooks[0].name) ?? [];
  if (existing.length) {
    if (existing.length === 1 && JSON.stringify(existing[0]) === JSON.stringify(rules.hooks[0])) return current;
    throw new Error("Existing Vibe workspace guard differs from dotfiles");
  }
  const emptyHooks = /^([ \t]*)hooks[ \t]*=[ \t]*\[[ \t]*\][ \t]*(#.*)?$/m;
  const base = emptyHooks.test(current)
    ? current.replace(emptyHooks, (_line, indent: string, comment?: string) => comment ? `${indent}${comment}` : "")
    : current;
  const next = base.trimEnd() + (base.trim() ? "\n\n" : "") + desired;
  Bun.TOML.parse(next);
  return next;
}

function main() {
  const mode = process.argv[2];
  if (mode !== "compose" && mode !== "check") throw new Error("usage: agent-hooks.ts compose | check");
  if (mode === "compose" && checkoutKind(root) !== false) throw new Error("Compose hooks from the deployment checkout");
  const home = process.env.HOME || homedir();
  const state = join(home, ".config", "dotfiles", "agent-hooks");
  const targets = [
    { path: join(home, ".gemini", "config", "hooks.json"), rule: "agy.json", compose: composeAgy, empty: "{}\n" },
    { path: join(home, ".codex", "hooks.json"), rule: "codex.json", compose: composeCodex, empty: "{}\n" },
    { path: join(home, ".vibe", "hooks.toml"), rule: "vibe.toml", compose: composeVibe, empty: "" },
  ];
  for (const target of targets) {
    let present = false;
    try {
      const stat = lstatSync(target.path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing unmanaged non-regular hook config: " + target.path);
      present = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const current = present ? readFileSync(target.path, "utf8") : target.empty;
    let desired = readFileSync(join(payload, target.rule), "utf8");
    if (target.rule === "agy.json") {
      const command = process.platform === "win32" ? 'bun "%USERPROFILE%/.config/dotfiles/agent-guard.mjs" --agy' : 'bun "$HOME/.config/dotfiles/agent-guard.mjs" --agy';
      desired = desired.replace('"__GUARD_COMMAND__"', JSON.stringify(command));
    }
    const next = target.compose(current, desired);
    if (present && next === current) { console.log("ok      " + target.path); continue; }
    if (mode === "check") { console.error("drift   " + target.path); process.exitCode = 1; continue; }
    mkdirSync(dirname(target.path), { recursive: true });
    const tempPath = target.path + ".tmp-" + process.pid;
    writeFileSync(tempPath, next, { mode: 0o600, flag: "wx" });
    try {
      if (present && readFileSync(target.path, "utf8") !== current) {
        throw new Error("Hook settings changed during composition; refusing to replace the newer version");
      }
      if (present) {
        mkdirSync(state, { recursive: true });
        copyFileSync(target.path, join(state, target.rule + "." + Date.now() + "." + process.pid + ".bak"), constants.COPYFILE_EXCL);
      }
      if (present && readFileSync(target.path, "utf8") !== current) {
        throw new Error("Hook settings changed before publish; backup was kept and the newer version was not replaced");
      }
      renameSync(tempPath, target.path);
    } catch (error) {
      try { rmSync(tempPath); } catch { }
      throw error;
    }
    console.log("write   " + target.path);
  }
}
if (import.meta.main) main();
