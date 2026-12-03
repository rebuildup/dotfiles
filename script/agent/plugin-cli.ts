/**
 * herdr plugin CLI auto-resolution (dotfiles#293 / program hoxay-plugins#510).
 *
 * `herdr plugin install` places plugin binaries under a stable
 * `plugin_root` (`<config>/plugins/github-installations/<id>/…/plugins/<name>`)
 * but never puts them on PATH. This module resolves `<plugin_root>/bin/<name>`
 * via `herdr plugin list --json` so the Agent Router finds plugin CLIs after
 * a normal install — no `AGENT_*_CLI` env or PATH shim required.
 *
 * Everything here is best-effort: missing herdr, missing plugin, malformed
 * JSON, or a vanished binary all resolve to null and the caller keeps its
 * existing "feature unavailable" policy.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { which } from "./util.ts";

/** plugin_id → bin/<name> candidates, Windows prefers the .exe payload. */
interface PluginBinSpec {
  pluginId: string;
  binName: string;
}

const pluginRootCache = new Map<string, string | null>();

function herdrBin(env: NodeJS.ProcessEnv): string | null {
  const explicit = env["HERDR_CLI"]?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  return which("herdr", env["PATH"]);
}

/**
 * Look up `plugin_root` for a plugin id via `herdr plugin list --json`.
 * Result is memoized per (herdr binary, plugin id) — plugin installs are
 * rare and the agent CLI is short-lived, so staleness within one
 * invocation is impossible; keying by binary keeps HERDR_CLI test
 * overrides isolated.
 */
function pluginRootFor(pluginId: string, env: NodeJS.ProcessEnv): string | null {
  const herdr = herdrBin(env);
  const cacheKey = `${herdr ?? ""}\0${pluginId}`;
  if (pluginRootCache.has(cacheKey)) return pluginRootCache.get(cacheKey) ?? null;
  let root: string | null = null;
  if (herdr !== null) {
    try {
      const proc = Bun.spawnSync([herdr, "plugin", "list", "--json"], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15000,
      });
      if (proc.exitCode === 0) {
        const parsed: unknown = JSON.parse(proc.stdout.toString());
        const plugins =
          typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)["result"]
            : null;
        const list =
          typeof plugins === "object" && plugins !== null && !Array.isArray(plugins)
            ? (plugins as Record<string, unknown>)["plugins"]
            : null;
        if (Array.isArray(list)) {
          for (const entry of list) {
            if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
            const rec = entry as Record<string, unknown>;
            if (rec["plugin_id"] !== pluginId) continue;
            const candidate = rec["plugin_root"];
            if (typeof candidate === "string" && candidate !== "") root = candidate;
            break;
          }
        }
      }
    } catch {
      root = null;
    }
  }
  pluginRootCache.set(cacheKey, root);
  return root;
}

/**
 * Resolve a plugin-managed CLI under `plugin_root/bin/`. On Windows the
 * POSIX launcher cannot exec (CreateProcessW), so `<name>.exe` is tried
 * first; elsewhere the extensionless launcher dispatches per-target
 * payloads (ADR-0035/0037). Returns an existing file path or null.
 */
export function resolvePluginBin(spec: PluginBinSpec, env: NodeJS.ProcessEnv = process.env): string | null {
  const root = pluginRootFor(spec.pluginId, env);
  if (root === null) return null;
  const binDir = join(root, "bin");
  const candidates =
    process.platform === "win32"
      ? [join(binDir, `${spec.binName}.exe`), join(binDir, spec.binName)]
      : [join(binDir, spec.binName), join(binDir, `${spec.binName}.exe`)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
