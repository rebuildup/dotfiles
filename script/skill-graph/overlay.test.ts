import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compose } from "../claude-settings";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SCRIPT = join(REPO, "script", "skill-graph", "overlay.sh");
const describePosix = process.platform === "win32" ? describe.skip : describe;

const LEGACY =
  "SKILL_GRAPH_BIN='/x/shims/skill-graph' '/x/legacy/skill-graph-recommend-hook' prompt";
const STALE = "'/x/legacy/skill-graph-recommend-hook' hook claude-code prompt";
const CURRENT = "/x/shims/skill-graph hook claude-code prompt # skill-graph-managed";

/** A home with the live settings and the machine-local overlay.
 *
 * Self-contained on purpose: the shared baseline submodule is not
 * checked out in every clone, and a fixture that reads it would fail
 * for reasons that have nothing to do with the step under test. */
function fixture(
  live?: unknown,
  overlay?: unknown,
): { root: string; home: string; bin: string; overlay: string; live: string } {
  const root = mkdtempSync(join(tmpdir(), "sg-overlay-"));
  const home = join(root, "home");
  const state = join(home, ".config", "dotfiles", "claude");
  const bin = join(root, "bin");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(bin, { recursive: true });
  if (live !== undefined) {
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(live, null, 2));
  }
  if (overlay !== undefined) {
    writeFileSync(join(state, "settings.local.json"), JSON.stringify(overlay, null, 2));
  }
  return { root, home, bin, overlay: join(state, "settings.local.json"), live: join(home, ".claude", "settings.json") };
}

/** A stand-in for the CLI: it reports the status of each runtime and
 * records whether it was asked to enable one. */
function fakeCli(
  dir: string,
  status: string,
  enableFails = false,
): { path: string; log: string; status: string; runtime: string; enableFails: boolean } {
  const path = join(dir, "skill-graph");
  const log = join(dir, "calls.log");
  copyFileSync(join(REPO, "script", "test-fixtures", "skill-graph.stub.sh"), path);
  chmodSync(path, 0o755);
  return { path, log, status, runtime: status.split(" ")[0], enableFails };
}

async function run(
  f: ReturnType<typeof fixture>,
  cli?: { path: string; log: string; status: string; runtime: string; enableFails: boolean },
  mode = "all",
) {
  const env = {
    ...process.env,
    HOME: f.home,
    XDG_CONFIG_HOME: join(f.home, ".config"),
    XDG_STATE_HOME: join(f.home, ".local", "state"),
    XDG_DATA_HOME: join(f.home, ".local", "share"),
    MISE_DATA_DIR: join(f.home, ".local", "share", "mise"),
    // Never leak a launcher-set override into the step under test.
    SKILL_GRAPH_BIN: "",
    PATH: cli ? `${f.bin}:/usr/bin:/bin` : "/usr/bin:/bin",
    ...(cli
      ? {
          SG_FAKE_STATUS: cli.status,
          SG_FAKE_RUNTIME: cli.runtime,
          SG_FAKE_LOG: cli.log,
          ...(cli.enableFails ? { SG_FAKE_FAIL: "1" } : {}),
        }
      : {}),
  };
  const proc = Bun.spawn(["bash", SCRIPT, mode], { env, stdout: "pipe", stderr: "pipe" });
  return await proc.exited;
}

const hooks = (config: any) =>
  (config.hooks ?? {})
    .UserPromptSubmit?.flatMap((group: any) => group.hooks ?? [])
    .map((h: any) => h.command) ?? [];

describePosix("skill-graph-overlay", () => {
  test("the stale registration goes, the current one stays, an unrelated hook stays", async () => {
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      {
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [
                { type: "command", command: LEGACY },
                { type: "command", command: CURRENT },
                { type: "command", command: "echo keep" },
              ],
            },
          ],
        },
      },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 2 entries in /x/settings.json");
    expect(await run(f, cli)).toBe(0);
    const overlay = JSON.parse(readFileSync(f.overlay, "utf8"));
    const commands = hooks(overlay);
    expect(commands).not.toContain(LEGACY);
    expect(commands).toContain(CURRENT);
    expect(commands).toContain("echo keep");
    // Exactly one skill-graph registration is left.
    expect(commands.filter((c: string) => c.includes("skill-graph"))).toHaveLength(1);
  });

  test("a route the machine did not opt in for is never enabled", async () => {
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo keep" }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo keep" }] }] } },
    );
    // The CLI reports the route as disabled with none of our entries:
    // a plugin-only machine. Nothing may be enabled.
    const cli = fakeCli(f.bin, "claude-code (--user): disabled — 0 entries in /x/settings.json");
    expect(await run(f, cli)).toBe(0);
    // The CLI was never asked to enable anything.
    expect(existsSync(cli.log)).toBe(false);
    // And the overlay gains no registration of its own.
    const overlay = JSON.parse(readFileSync(f.overlay, "utf8"));
    expect(hooks(overlay).filter((c: string) => c.includes("skill-graph"))).toHaveLength(0);
  });

  test("an opted-in route is refreshed", async () => {
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 1 entry in /x/settings.json");
    expect(await run(f, cli)).toBe(0);
    expect(readFileSync(cli.log, "utf8")).toContain("enable claude-code");
  });

  test("an explicit binary override is not replaced by the managed refresh", async () => {
    // A registration that names its own binary is the machine's own
    // choice — a candidate it is trialling — and the managed refresh
    // must not replace it.
    const override =
      "SKILL_GRAPH_BIN='/state/candidate/skill-graph' '/state/candidate/skill-graph' hook claude-code prompt # skill-graph-managed";
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: override }] }] } },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 1 entry in /x/settings.json");
    expect(await run(f, cli)).toBe(0);
    expect(existsSync(cli.log)).toBe(false);
    const overlay = JSON.parse(readFileSync(f.overlay, "utf8"));
    expect(hooks(overlay)).toContain(override);
    expect(hooks(overlay)).not.toContain(CURRENT);
  });

  test("an opted-in adapter with no live settings file does not abort", async () => {
    const f = fixture(undefined, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo keep" }] }] } });
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 1 entry in /x/settings.json");
    expect(await run(f, cli)).toBe(0);
    expect(readFileSync(cli.log, "utf8")).toContain("enable claude-code");
    expect(existsSync(f.live)).toBe(false);
  });

  test("composing after reconciliation does not re-import a mixed stale group", async () => {
    const unrelated = "echo keep";
    const f = fixture(
      {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: STALE }, { type: "command", command: unrelated }] },
            { hooks: [{ type: "command", command: CURRENT }] },
          ],
        },
      },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: STALE }, { type: "command", command: unrelated }] }] } },
    );
    const shared = join(f.root, "shared.json");
    writeFileSync(shared, JSON.stringify({ hooks: { UserPromptSubmit: [] } }));
    const paths = { shared, overlay: f.overlay, target: f.live, stateFile: join(f.root, "compose.sha256") };
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 2 entries in /x/settings.json");
    expect(await run(f, cli, "refresh")).toBe(0);
    compose(paths);
    expect(await run(f, cli, "reconcile")).toBe(0);
    compose(paths);

    const effective = JSON.parse(readFileSync(f.live, "utf8"));
    const commands = hooks(effective);
    expect(commands).not.toContain(STALE);
    expect(commands.filter((command: string) => command === unrelated)).toHaveLength(1);
    expect(commands.filter((command: string) => command === CURRENT)).toHaveLength(1);
  });

  test("a failed refresh is reported, not papered over", async () => {
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 1 entry in /x/settings.json", true);
    expect(await run(f, cli)).not.toBe(0);
  });

  test("without the CLI the registration is left alone and the step says so", async () => {
    // The registration cannot be verified or refreshed without the CLI,
    // and a stale one cannot be told from a current one: copying what the
    // live file holds would be calling a stale registration a success.
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: LEGACY }] }] } },
    );
    const proc = Bun.spawn(["bash", SCRIPT], {
      env: {
        ...process.env,
        HOME: f.home,
        XDG_CONFIG_HOME: join(f.home, ".config"),
        PATH: "/usr/bin:/bin",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    const out = await new Response(proc.stdout).text();
    expect(out).toContain("no skill-graph CLI found");
    const overlay = JSON.parse(readFileSync(f.overlay, "utf8"));
    expect(hooks(overlay)).toContain(LEGACY);
  });

  test("a candidate under trial is what the refresh registers", async () => {
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 1 entry in /x/settings.json");
    const candDir = join(
      f.home, ".local", "state", "pc-setup", "skill-graph-candidate", "9.9.0",
    );
    mkdirSync(candDir, { recursive: true });
    const cand = fakeCli(candDir, cli.status);
    mkdirSync(
      join(f.home, ".local", "share", "mise", "installs", "github-rebuildup-skill-graph", "0.6.0"),
      { recursive: true },
    );
    expect(await run(f, cli)).toBe(0);
    // The candidate answered the refresh, not the PATH binary.
    expect(readFileSync(cli.log, "utf8")).toContain(`via ${cand.path}`);
  });

  test("a candidate that does not exceed the managed install is not registered", async () => {
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): enabled — 1 entry in /x/settings.json");
    const candDir = join(
      f.home, ".local", "state", "pc-setup", "skill-graph-candidate", "0.6.0",
    );
    mkdirSync(candDir, { recursive: true });
    // The binary exists so the dir looks like a real candidate install;
    // the assertion proves it is never invoked.
    fakeCli(candDir, cli.status);
    mkdirSync(
      join(f.home, ".local", "share", "mise", "installs", "github-rebuildup-skill-graph", "9.9.9"),
      { recursive: true },
    );
    expect(await run(f, cli)).toBe(0);
    // The managed PATH binary answered; the shadowed candidate was never invoked.
    expect(readFileSync(cli.log, "utf8")).toContain(`via ${cli.path}`);
  });

  test("a broken route still carrying our entries is repaired, not skipped", async () => {
    // A removed candidate leaves our registrations pointing at a dead
    // path; status reports broken. Skipping it would keep the rollback
    // broken forever.
    const f = fixture(
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
      { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: CURRENT }] }] } },
    );
    const cli = fakeCli(f.bin, "claude-code (--user): broken — 2 entries in /x/settings.json");
    expect(await run(f, cli)).toBe(0);
    expect(readFileSync(cli.log, "utf8")).toContain("enable claude-code");
  });

  test("the missing-baseline branch is harmless", async () => {
    // No shared baseline and no live file: the step must not fail, and
    // must not invent a registration.
    const f = fixture();
    expect(await run(f)).toBe(0);
    expect(() => readFileSync(f.overlay, "utf8")).toThrow();
  });
});
