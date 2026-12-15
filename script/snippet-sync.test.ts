#!/usr/bin/env bun
/**
 * Contract tests for script/snippet-sync.py (#360): one directory symlink
 * per detected editor install, legacy per-file link adoption, conflict-safe
 * behavior, and reporting of retired manifest-transaction leftovers. The
 * manifest transaction itself was removed by the #360 final contract —
 * Neovim reads home/snippets/vscode/ directly — so link/verify never
 * register, rewrite, or lock any source file. Everything runs against
 * throwaway directories via the SNIPPET_SYNC_* test hooks; the real HOME
 * and repo are never touched.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(dirname(dirname(realpathSync(import.meta.path))), "script", "snippet-sync.py");
const PYTHON = Bun.which("python3") ?? Bun.which("python");

// The platform override exercises Windows path math on any host; real
// symlink creation needs an elevated shell on Windows, which the CI runner
// provides (same assumption as link.windows.test.ts).
const describePy = PYTHON ? describe : describe.skip;

// Python may store absolute link targets with a \\?\ prefix on Windows.
function linkTarget(p: string) {
  const t = readlinkSync(p);
  return t.startsWith("\\\\?\\") ? t.slice(4) : t;
}

function sync(home: string, source: string, platform: string, appdata?: string, cmd: "link" | "verify" = "link", extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {
    SNIPPET_SYNC_HOME: home,
    SNIPPET_SYNC_SOURCE: source,
    SNIPPET_SYNC_PLATFORM: platform,
    // These tests exercise deployment mechanics against fixture homes; the
    // linked-worktree deployment guard (dotfiles#375) is covered separately.
    DOTFILES_DEPLOY_FROM_WORKTREE: "1",
    ...extraEnv,
  };
  if (appdata) env.SNIPPET_SYNC_APPDATA = appdata;
  const r = Bun.spawnSync([PYTHON!, SCRIPT, cmd], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function withTemp(fn: (root: string) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "snippet-sync-")));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Fixture: <root>/repo/home/snippets/vscode/*.json plus a legacy payload dir. */
function makeSource(root: string) {
  const snippets = join(root, "repo", "home", "snippets");
  const vscode = join(snippets, "vscode");
  mkdirSync(vscode, { recursive: true });
  writeFileSync(join(vscode, "cpp.json"), '{"x":1}\n');
  writeFileSync(join(vscode, "rust.json"), '{"x":2}\n');
  return { snippets, vscode };
}
describePy("snippet-sync.py directory deployment", () => {
  test("link deploys one directory symlink per detected editor and is idempotent", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { vscode } = makeSource(root);
      const code = join(home, "Library", "Application Support", "Code");
      const cursor = join(home, "Library", "Application Support", "Cursor");
      mkdirSync(code, { recursive: true });
      mkdirSync(cursor, { recursive: true });

      const r = sync(home, vscode, "darwin");
      expect(r.code).toBe(0);
      for (const app of [code, cursor]) {
        const target = join(app, "User", "snippets");
        expect(lstatSync(target).isSymbolicLink()).toBe(true);
        expect(linkTarget(target)).toBe(vscode);
      }

      const again = sync(home, vscode, "darwin");
      expect(again.code).toBe(0);
      expect(again.out).toContain("ok");

      const verify = sync(home, vscode, "darwin", undefined, "verify");
      expect(verify.code).toBe(0);
    });
  });

  test("an editor that is not installed gets no config root", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { vscode } = makeSource(root);
      mkdirSync(home, { recursive: true });
      const r = sync(home, vscode, "darwin");
      expect(r.code).toBe(0);
      expect(r.out).toContain("no VS Code/Cursor install detected");
      expect(existsSync(join(home, "Library"))).toBe(false);
    });
  });

  test("adopts a snippets dir holding only legacy per-file links", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      // Legacy payload: the per-file deployment linked to home/snippets/*.json.
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      writeFileSync(join(snippets, "deleted-snippet.json"), '{"old":true}\n');
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));
      // A snippet deleted from the repo still resolves inside the managed
      // payload and must not block adoption.
      symlinkSync(join(snippets, "deleted-snippet.json"), join(dir, "deleted-snippet.json"));

      const r = sync(home, vscode, "darwin");
      expect(r.code).toBe(0);
      expect(r.out).toContain("adopt");
      expect(lstatSync(dir).isSymbolicLink()).toBe(true);
      expect(linkTarget(dir)).toBe(vscode);
      // The legacy payload files are untouched — only the links were removed.
      expect(readFileSync(join(snippets, "cpp.json"), "utf8")).toBe('{"old":true}\n');
    });
  });

  test("a foreign file or foreign symlink makes the target a conflict", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));
      writeFileSync(join(dir, "mine.json"), '{"mine":true}\n');

      const r = sync(home, vscode, "darwin");
      expect(r.code).toBe(1);
      expect(r.out).toContain("conflict");
      expect(lstatSync(dir).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(dir, "mine.json"), "utf8")).toBe('{"mine":true}\n');
      expect(readlinkSync(join(dir, "cpp.json"))).toContain("cpp.json");
    });
  });

  test("windows platform deploys under APPDATA for each detected editor", () => {
    withTemp((root) => {
      const appdata = join(root, "appdata");
      const { vscode } = makeSource(root);
      mkdirSync(join(appdata, "Code"), { recursive: true });
      const r = sync(join(root, "home"), vscode, "windows", appdata);
      expect(r.code).toBe(0);
      const target = join(appdata, "Code", "User", "snippets");
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      // Cursor was not installed: no root is manufactured for it.
      expect(existsSync(join(appdata, "Cursor"))).toBe(false);
    });
  });

  test("wsl manages only its own config roots, never Windows %APPDATA%", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const appdata = join(root, "appdata");
      const { vscode } = makeSource(root);
      // Both a WSL-native install and a Windows-side install exist.
      mkdirSync(join(home, ".config", "Code"), { recursive: true });
      mkdirSync(join(appdata, "Code"), { recursive: true });
      const r = sync(home, vscode, "wsl", appdata);
      expect(r.code).toBe(0);
      expect(lstatSync(join(home, ".config", "Code", "User", "snippets")).isSymbolicLink()).toBe(true);
      // The Windows-side root must be left for the Windows-native deploy.
      expect(existsSync(join(appdata, "Code", "User"))).toBe(false);
    });
  });

  test("audit S1: a failed replacement link preserves the old deployment", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));

      const r = sync(home, vscode, "darwin", undefined, "link",
        { SNIPPET_SYNC_TEST_FAIL_LINK: "injected permission error" });
      expect(r.code).toBe(1);
      expect(r.out).toContain("error");
      // The old directory and its managed leftover link are fully intact.
      expect(lstatSync(dir).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(dir, "cpp.json")).isSymbolicLink()).toBe(true);
    });
  });

  test("audit S2: an entry injected mid-apply is never deleted", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));

      // Inject a foreign file between the temp link and the deletion.
      const hook = `open(${JSON.stringify(join(dir, "user.json"))}, "w").write("{}")`;
      const r = sync(home, vscode, "darwin", undefined, "link",
        { SNIPPET_SYNC_TEST_ADOPT_HOOK: hook });
      expect(r.code).toBe(1);
      // The foreign file survives and the recorded leftover is restored.
      expect(readFileSync(join(dir, "user.json"), "utf8")).toBe("{}");
      expect(lstatSync(dir).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(dir, "cpp.json")).isSymbolicLink()).toBe(true);
    });
  });

  test("audit #375: a linked git worktree refuses link and verify only warns", () => {
    withTemp((root) => {
      const { vscode } = makeSource(root);
      const repo = join(root, "repo");
      mkdirSync(join(repo, "script"), { recursive: true });
      const wtScript = join(repo, "script", "snippet-sync.py");
      writeFileSync(wtScript, readFileSync(SCRIPT));

      // Hermetic git: never read the host's global/system config.
      const emptyGitConfig = join(root, "gitconfig.empty");
      writeFileSync(emptyGitConfig, "");
      const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (args: string[], cwd = repo) => {
        const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" });
        expect(r.exitCode).toBe(0);
      };
      git(["init", "-q"]);
      git(["config", "user.email", "t@example.invalid"]);
      git(["config", "user.name", "Test"]);
      git(["config", "core.hooksPath", join(root, "empty-hooks")]);
      // The host's default excludesFile may be a symlink into the live
      // deployment; keep the fixture independent of it.
      git(["config", "core.excludesFile", emptyGitConfig]);
      mkdirSync(join(root, "empty-hooks"));
      git(["add", "-A"]);
      git(["commit", "-qm", "init"]);
      const wt = join(root, "wt");
      git(["worktree", "add", "--detach", wt]);

      const home = join(root, "home");
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
      const env: Record<string, string> = {
        ...process.env,
        SNIPPET_SYNC_HOME: home,
        SNIPPET_SYNC_SOURCE: vscode,
        SNIPPET_SYNC_PLATFORM: "darwin",
      };
      delete env.DOTFILES_DEPLOY_FROM_WORKTREE;

      const run = (cmd: "link" | "verify") =>
        Bun.spawnSync([PYTHON!, join(wt, "script", "snippet-sync.py"), cmd], {
          env, stdout: "pipe", stderr: "pipe",
        });

      const refused = run("link");
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString() + refused.stdout.toString()).toContain("linked git worktree");
      expect(existsSync(join(home, "Library", "Application Support", "Code", "User", "snippets"))).toBe(false);

      const verified = run("verify");
      expect(verified.exitCode).toBe(0);
      expect(verified.stdout.toString()).toContain("linked git worktree");

      // The explicit opt-in restores deployment from the worktree.
      const optedIn = Bun.spawnSync([PYTHON!, join(wt, "script", "snippet-sync.py"), "link"], {
        env: { ...env, DOTFILES_DEPLOY_FROM_WORKTREE: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      expect(optedIn.exitCode).toBe(0);
      expect(lstatSync(join(home, "Library", "Application Support", "Code", "User", "snippets")).isSymbolicLink()).toBe(true);
    });
  });
  test("an unverifiable checkout refuses link but still allows verify", () => {
    withTemp((root) => {
      const { vscode } = makeSource(root);
      const home = join(root, "home");
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
      // PATH without git: the checkout probe cannot decide, so the
      // mutating command must fail closed while read-only verify runs.
      const env: Record<string, string> = {
        ...process.env,
        SNIPPET_SYNC_HOME: home,
        SNIPPET_SYNC_SOURCE: vscode,
        SNIPPET_SYNC_PLATFORM: "darwin",
        PATH: root,
        DOTFILES_DEPLOY_FROM_WORKTREE: "",
      };
      const run = (cmd: "link" | "verify") =>
        Bun.spawnSync([PYTHON!, SCRIPT, cmd], { env, stdout: "pipe", stderr: "pipe" });

      const refused = run("link");
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toContain("cannot verify checkout kind");
      expect(existsSync(join(home, "Library", "Application Support", "Code", "User", "snippets"))).toBe(false);

      // verify is read-only: it still runs and reports drift (exit 1
      // before anything is deployed), it just cannot mutate.
      const verified = run("verify");
      expect(verified.exitCode).toBe(1);
      expect(verified.stderr.toString() + verified.stdout.toString()).toContain("cannot verify checkout kind");

      // The explicit opt-in still deploys from an unverified checkout.
      const optedIn = Bun.spawnSync([PYTHON!, SCRIPT, "link"], {
        env: { ...env, DOTFILES_DEPLOY_FROM_WORKTREE: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      expect(optedIn.exitCode).toBe(0);
      expect(run("verify").exitCode).toBe(0);
    });
  });
  test("re-audit: a foreign dir racing placement is never nested or lost", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));

      // A real directory appears at the destination after the old tree was
      // preserved but before the link is placed — the audit's false-success
      // race. The link creation must fail, the foreign dir must survive
      // untouched, and the old deployment must be restored or preserved.
      const hook = `os.mkdir(${JSON.stringify(String(dir))})`;
      const r = sync(home, vscode, "darwin", undefined, "link",
        { SNIPPET_SYNC_TEST_PLACE_HOOK: hook });
      expect(r.code).toBe(1);
      // Foreign directory intact, not a symlink, nothing nested inside.
      expect(lstatSync(dir).isSymbolicLink()).toBe(false);
      expect(lstatSync(dir).isDirectory()).toBe(true);
      // dst is occupied by the foreign dir, so the move-back cannot run:
      // the preserved tree must be reported and still hold the recorded
      // leftover link.
      expect(r.err + r.out).toContain("preserved at");
      const backup = readdirSync(dirname(dir)).find((n) => n.includes("dotfiles-adopt-old"));
      expect(backup).toBeDefined();
      expect(lstatSync(join(dirname(dir), backup!, "cpp.json")).isSymbolicLink()).toBe(true);
    });
  });

  test("re-audit: restore failure still reports the preserved old deployment", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));

      // Force the post-failure move-back to fail: the old deployment must
      // remain recoverable at a reported path instead of being lost.
      const hook = `os.mkdir(${JSON.stringify(String(dir))})`;
      const r = sync(home, vscode, "darwin", undefined, "link", {
        SNIPPET_SYNC_TEST_PLACE_HOOK: hook,
        SNIPPET_SYNC_TEST_RESTORE_FAIL: "1",
      });
      expect(r.code).toBe(1);
      expect(r.err + r.out).toContain("preserved at");
      const backup = readdirSync(dirname(dir)).find((n) => n.includes("dotfiles-adopt-old"));
      expect(backup).toBeDefined();
      expect(lstatSync(join(dirname(dir), backup!, "cpp.json")).isSymbolicLink()).toBe(true);
      // The foreign dir is untouched.
      expect(lstatSync(dir).isSymbolicLink()).toBe(false);
    });
  });

  test("re-audit: a late write into the preserved backup is never deleted", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      writeFileSync(join(snippets, "cpp.json"), '{"old":true}\n');
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(snippets, "cpp.json"), join(dir, "cpp.json"));

      // After the old tree is moved aside but before the backup is
      // retired, an unrecorded file lands inside it. A recursive delete
      // justified by the earlier match check would silently lose it
      // (dotfiles#360 re-audit); the backup must survive instead.
      const hook = `
b = list(target.parent.glob('.' + target.name + '.dotfiles-adopt-old-*'))
open(str(b[0] / 'user.json'), 'w').write('{}')
`;
      const r = sync(home, vscode, "darwin", undefined, "link",
        { SNIPPET_SYNC_TEST_PLACE_HOOK: hook });
      expect(r.code).toBe(0);
      // The new deployment is live and the adoption reported success.
      expect(lstatSync(dir).isSymbolicLink()).toBe(true);
      expect(linkTarget(dir)).toBe(vscode);
      // The preserved backup was kept, and the unrecorded write survived.
      const backup = readdirSync(dirname(dir)).find((n) => n.includes("dotfiles-adopt-old"));
      expect(backup).toBeDefined();
      expect(readFileSync(join(dirname(dir), backup!, "user.json"), "utf8")).toBe("{}");
      expect(r.err).toContain("preserved old deployment");
    });
  });

  test("retired transaction leftovers are reported and preserved, never deleted", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
      // Leftovers of the retired manifest transaction: lock/journal/temp/
      // backup siblings of package.json, a vscode staging file, and an
      // adopt move-aside backup beside the editor target.
      writeFileSync(join(snippets, "package.json.lock"), "");
      writeFileSync(join(snippets, "package.json.txn"), "{}");
      writeFileSync(join(snippets, "package.json.bak-123"), "{}");
      writeFileSync(join(vscode, "zig.json.new-456"), "{}");
      const editorParent = join(home, "Library", "Application Support", "Code", "User");
      mkdirSync(editorParent, { recursive: true });
      mkdirSync(join(editorParent, ".snippets.dotfiles-adopt-old-1-0"));

      // link/verify must never rewrite tracked sources: snapshot every
      // payload byte and prove it identical afterwards (dotfiles#360
      // final contract — there is no manifest left to update).
      const snapshot = () =>
        readdirSync(vscode).sort().map((n) => `${n}:${readFileSync(join(vscode, n), "utf8")}`);
      const before = snapshot();

      const verify = sync(home, vscode, "darwin", undefined, "verify");
      expect(verify.out).toContain("artifact  preserved");
      expect(verify.out).toContain("package.json.lock");
      expect(verify.out).toContain("package.json.txn");
      expect(verify.out).toContain("zig.json.new-456");
      expect(verify.out).toContain("dotfiles-adopt-old");
      // Reporting is not a failure: the deployment contract is unchanged.
      expect(verify.code).toBe(1); // no link deployed yet -> drift, not artifact

      const link = sync(home, vscode, "darwin");
      expect(link.code).toBe(0);
      // Every leftover is still there, byte-identical.
      expect(readFileSync(join(snippets, "package.json.txn"), "utf8")).toBe("{}");
      expect(readFileSync(join(vscode, "zig.json.new-456"), "utf8")).toBe("{}");
      expect(existsSync(join(editorParent, ".snippets.dotfiles-adopt-old-1-0"))).toBe(true);
      // A second run keeps reporting them — they are never auto-cleaned.
      const again = sync(home, vscode, "darwin", undefined, "verify");
      expect(again.out).toContain("artifact  preserved");
      expect(again.code).toBe(0);
      expect(snapshot()).toEqual(before);
    });
  });
});