#!/usr/bin/env bun
/**
 * Tests for herdr plugin_root CLI auto-resolution (dotfiles#293,
 * hoxay-plugins#510). Uses a stub `herdr` that answers
 * `plugin list --json` — no real herdr contact, no plugin state.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePluginBin } from "./agent/plugin-cli.ts";
import { resolveSessionsCli } from "./agent/sessions.ts";

let dir: string;
let pluginRoot: string;
let savedPath: string | undefined;
let savedHerdr: string | undefined;
let savedSessionsCli: string | undefined;

function writeHerdrStub(plugins: { id: string; root: string }[]): string {
  const stub = join(dir, "herdr-stub");
  const payload = JSON.stringify({
    result: {
      plugins: plugins.map((p) => ({ plugin_id: p.id, plugin_root: p.root })),
    },
  });
  writeFileSync(stub, `#!/usr/bin/env bash\nif [ "$1" = "plugin" ] && [ "$2" = "list" ]; then printf '%s' '${payload}'; exit 0; fi\nexit 1\n`);
  chmodSync(stub, 0o755);
  return stub;
}

function writePluginBin(root: string, name: string): void {
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, name), "#!/bin/sh\nexit 0\n");
  chmodSync(join(binDir, name), 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  pluginRoot = join(dir, "plugins", "github-installations", "rebuildup.sessions-deadbeef", "1-0", "checkout", "plugins", "sessions");
  savedPath = process.env.PATH;
  savedHerdr = process.env.HERDR_CLI;
  savedSessionsCli = process.env.AGENT_SESSIONS_CLI;
  // Isolate PATH so the real herdr/sessions never leak into resolution.
  process.env.PATH = dir;
  delete process.env.AGENT_SESSIONS_CLI;
});

afterEach(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  if (savedHerdr === undefined) delete process.env.HERDR_CLI;
  else process.env.HERDR_CLI = savedHerdr;
  if (savedSessionsCli === undefined) delete process.env.AGENT_SESSIONS_CLI;
  else process.env.AGENT_SESSIONS_CLI = savedSessionsCli;
  rmSync(dir, { recursive: true, force: true });
});

describe("resolvePluginBin", () => {
  it("resolves plugin_root/bin/<name> from `herdr plugin list --json`", () => {
    writePluginBin(pluginRoot, "sessions");
    process.env.HERDR_CLI = writeHerdrStub([{ id: "rebuildup.sessions", root: pluginRoot }]);
    expect(
      resolvePluginBin({ pluginId: "rebuildup.sessions", binName: "sessions" }),
    ).toBe(join(pluginRoot, "bin", "sessions"));
  });

  it("returns null when the plugin is not installed", () => {
    process.env.HERDR_CLI = writeHerdrStub([{ id: "rebuildup.inbox", root: join(dir, "other") }]);
    expect(
      resolvePluginBin({ pluginId: "rebuildup.sessions", binName: "sessions" }),
    ).toBeNull();
  });

  it("returns null when herdr is unavailable or output is malformed", () => {
    process.env.HERDR_CLI = join(dir, "missing-herdr");
    expect(
      resolvePluginBin({ pluginId: "rebuildup.sessions", binName: "sessions" }),
    ).toBeNull();

    const bad = join(dir, "herdr-bad");
    writeFileSync(bad, "#!/usr/bin/env bash\necho 'not json'\n");
    chmodSync(bad, 0o755);
    process.env.HERDR_CLI = bad;
    expect(
      resolvePluginBin({ pluginId: "rebuildup.sessions", binName: "sessions" }),
    ).toBeNull();
  });

  it("returns null when plugin_root exists but bin/<name> does not", () => {
    mkdirSync(pluginRoot, { recursive: true });
    process.env.HERDR_CLI = writeHerdrStub([{ id: "rebuildup.sessions", root: pluginRoot }]);
    expect(
      resolvePluginBin({ pluginId: "rebuildup.sessions", binName: "sessions" }),
    ).toBeNull();
  });
});

describe("resolveSessionsCli plugin_root fallback", () => {
  it("finds sessions via plugin_root when PATH and env are empty", () => {
    writePluginBin(pluginRoot, "sessions");
    process.env.HERDR_CLI = writeHerdrStub([{ id: "rebuildup.sessions", root: pluginRoot }]);
    expect(resolveSessionsCli()).toBe(join(pluginRoot, "bin", "sessions"));
  });

  it("still prefers AGENT_SESSIONS_CLI over plugin_root", () => {
    const explicit = join(dir, "explicit-sessions");
    writeFileSync(explicit, "#!/bin/sh\nexit 0\n");
    chmodSync(explicit, 0o755);
    writePluginBin(pluginRoot, "sessions");
    process.env.HERDR_CLI = writeHerdrStub([{ id: "rebuildup.sessions", root: pluginRoot }]);
    process.env.AGENT_SESSIONS_CLI = explicit;
    expect(resolveSessionsCli()).toBe(explicit);
  });
});
