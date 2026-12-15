#!/usr/bin/env bun
/**
 * Contract tests for script/snippet-sync.py (#360): one directory symlink
 * per detected editor install, legacy per-file link adoption, and
 * conflict-safe behavior. Everything runs against throwaway directories via
 * the SNIPPET_SYNC_* test hooks; the real HOME and repo are never touched.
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

function sync(home: string, source: string, platform: string, appdata?: string, cmd: "link" | "verify" | "register" = "link", extraEnv: Record<string, string> = {}) {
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
  // The LuaSnip manifest lives one level up and is never deployed; it must
  // register every snippet file or verify reports manifest drift (#360 S5).
  writeFileSync(join(snippets, "package.json"), JSON.stringify({
    contributes: { snippets: [
      { language: "cpp", path: "./vscode/cpp.json" },
      { language: "rust", path: "./vscode/rust.json" },
    ] },
  }));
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

  test("audit S5: verify fails when a snippet file is not in the LuaSnip manifest", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { vscode } = makeSource(root);
      // A new language snippet (:SnippetEdit) that nobody registered.
      writeFileSync(join(vscode, "zig.json"), '{"x":3}\n');
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });

      const r = sync(home, vscode, "darwin", undefined, "verify");
      expect(r.code).toBe(1);
      expect(r.err).toContain("zig.json");
      expect(r.err).toContain("contributes.snippets");
      expect(r.err).toContain("snippet-sync.py register");
    });
  });

  test("re-audit: register syncs the manifest so Neovim loads new snippets", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      // :SnippetEdit created a new language file; nothing registered it.
      writeFileSync(join(vscode, "zig.json"), '{"x":3}\n');
      const pkgPath = join(snippets, "package.json");

      const r = sync(join(root, "home"), vscode, "darwin", undefined, "register");
      expect(r.code).toBe(0);
      expect(r.out).toContain("zig");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const entries = pkg.contributes.snippets;
      // The new file got its stem-language entry; existing alias entries
      // for shared files are preserved, not duplicated.
      expect(entries).toContainEqual({ language: "zig", path: "./vscode/zig.json" });
      expect(entries.filter((e: { path: string }) => e.path === "./vscode/cpp.json")).toHaveLength(1);

      // verify now passes the manifest check (no editor needed for it).
      const home = join(root, "home");
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
      const v = sync(home, vscode, "darwin", undefined, "verify");
      expect(v.err).not.toContain("is not registered");
    });
  });

  test("re-audit: register prunes entries whose file was deleted", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      pkg.contributes.snippets.push({ language: "gone", path: "./vscode/gone.json" });
      writeFileSync(pkgPath, JSON.stringify(pkg));

      const r = sync(join(root, "home"), vscode, "darwin", undefined, "register");
      expect(r.code).toBe(0);
      expect(r.out).toContain("pruned");
      const after = JSON.parse(readFileSync(pkgPath, "utf8"));
      expect(after.contributes.snippets.some((e: { path: string }) => e.path.includes("gone"))).toBe(false);
    });
  });

  test("re-audit round 6: register fails nonzero on an unreadable manifest, bytes preserved", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      // Malformed manifest: the old candidate printed "ok manifest
      // cannot read ..." and exited 0 — a false success.
      const broken = Buffer.from("{\"contributes\":{\"snippets\":\n");
      writeFileSync(pkgPath, broken);
      const r = sync(join(root, "home"), vscode, "darwin", undefined, "register");
      expect(r.code).toBe(1);
      expect(r.err).toContain("manifest");
      expect(readFileSync(pkgPath)).toEqual(broken);
      // A manifest path that is a directory is equally unreadable.
      rmSync(pkgPath);
      mkdirSync(pkgPath);
      const r2 = sync(join(root, "home"), vscode, "darwin", undefined, "register");
      expect(r2.code).toBe(1);
    });
  });

  test("re-audit round 6: manifest commit failure preserves bytes, no leftovers, nonzero", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      writeFileSync(join(vscode, "zig.json"), '{"x":3}\n');
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      const r = sync(join(root, "home"), vscode, "darwin", undefined, "register", {
        SNIPPET_SYNC_TEST_MANIFEST_COMMIT_FAIL: "1",
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("manifest");
      expect(readFileSync(pkgPath)).toEqual(before);
      // No temp/backup/lock artifacts are left behind.
      expect(readdirSync(snippets).filter((f) => f.startsWith("package.json.") && f !== "package.json")).toEqual([]);
      expect(existsSync(join(vscode, "zig.json"))).toBe(true);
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

  test("re-audit: link completes registration for :SnippetEdit files", () => {
    withTemp((root) => {
      const home = join(root, "home");
      const { snippets, vscode } = makeSource(root);
      // :SnippetEdit created a snippet file the LuaSnip manifest does not
      // know about; link must complete the registration itself rather than
      // leaving it silently unloaded in Neovim (dotfiles#360 re-audit).
      writeFileSync(join(vscode, "zig.json"), '{"x":3}\n');
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });

      const r = sync(home, vscode, "darwin");
      expect(r.code).toBe(0);
      expect(r.out).toContain("manifest  updated");
      const pkg = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      expect(pkg.contributes.snippets).toContainEqual({ language: "zig", path: "./vscode/zig.json" });
      // The deployment itself still happened.
      const dir = join(home, "Library", "Application Support", "Code", "User", "snippets");
      expect(lstatSync(dir).isSymbolicLink()).toBe(true);
      // And verify is clean afterwards — registration and loading agree.
      const v = sync(home, vscode, "darwin", undefined, "verify");
      expect(v.code).toBe(0);
    });
  });
});
