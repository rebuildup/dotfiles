#!/usr/bin/env bun
/**
 * Contract tests for script/snippet-sync.py (#360): one directory symlink
 * per detected editor install, legacy per-file link adoption, and
 * conflict-safe behavior. Everything runs against throwaway directories via
 * the SNIPPET_SYNC_* test hooks; the real HOME and repo are never touched.
 */

import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
      // No temp/backup/restore artifacts are left behind; the OS-level
      // lock file persists by design and is the only allowed sibling.
      expect(readdirSync(snippets).filter(
        (f) => f.startsWith("package.json.") && f !== "package.json" && f !== "package.json.lock"
      )).toEqual([]);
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

  // -- `edit`: the single :SnippetEdit transaction (dotfiles#360 round 7)
  function edit(source: string, lang: string, extraEnv: Record<string, string> = {}) {
    const r = Bun.spawnSync([PYTHON!, SCRIPT, "edit", lang], {
      env: {
        ...process.env,
        SNIPPET_SYNC_SOURCE: source,
        DOTFILES_DEPLOY_FROM_WORKTREE: "1",
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  }

  test("edit registers and creates a new language atomically, idempotently", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);

      const r = edit(vscode, "zig");
      expect(r.code).toBe(0);
      expect(r.out).toContain("edited");
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toBe("{}\n");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      expect(pkg.contributes.snippets).toContainEqual({ language: "zig", path: "./vscode/zig.json" });
      expect(readFileSync(pkgPath)).not.toEqual(before);

      // Second run: file exists (never overwritten) and entry present.
      const again = edit(vscode, "zig");
      expect(again.code).toBe(0);
      const n = JSON.parse(readFileSync(pkgPath, "utf8"))
        .contributes.snippets.filter((e: { path: string }) => e.path === "./vscode/zig.json");
      expect(n).toHaveLength(1);
    });
  });

  test("edit preserves an existing unregistered snippet file's bytes", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const body = '{"manual":{"prefix":"m","body":["keep"],"description":"d"}}\n';
      writeFileSync(join(vscode, "manual.json"), body);
      const r = edit(vscode, "manual");
      expect(r.code).toBe(0);
      expect(readFileSync(join(vscode, "manual.json"), "utf8")).toBe(body);
      const pkg = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      expect(pkg.contributes.snippets).toContainEqual({ language: "manual", path: "./vscode/manual.json" });
    });
  });

  test("edit refuses an invalid language before touching anything", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      for (const lang of ["bad lang!", "../escape", ""]) {
        const r = edit(vscode, lang);
        expect(r.code).toBe(1);
      }
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(readdirSync(vscode).sort()).toEqual(["cpp.json", "rust.json"]);
    });
  });

  test("edit on a malformed manifest fails nonzero, bytes preserved, no file", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const broken = Buffer.from('{"contributes":{"snippets":\n');
      writeFileSync(pkgPath, broken);
      const r = edit(vscode, "zig");
      expect(r.code).toBe(1);
      expect(r.err).toContain("manifest");
      expect(readFileSync(pkgPath)).toEqual(broken);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
    });
  });

  test("edit snippet write failure rolls back registration byte-identical", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_SNIPPET_WRITE_FAIL: "1" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("cannot complete edit");
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      expect(pkg.contributes.snippets.some((e: { path: string }) => e.path.includes("zig"))).toBe(false);
    });
  });

  test("edit partial snippet write leaves no artifact and rolls back", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_SNIPPET_PARTIAL: "1" });
      expect(r.code).toBe(1);
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
    });
  });

  test("edit manifest commit failure preserves bytes, nonzero, no leftovers", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_MANIFEST_COMMIT_FAIL: "1" });
      expect(r.code).toBe(1);
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      expect(readdirSync(snippets).filter(
        (f) => f.startsWith("package.json.") && f !== "package.json" && f !== "package.json.lock"
      )).toEqual([]);
    });
  });

  // -- `edit` crash recovery (dotfiles#360 round 8): the canonical path
  // only ever receives fully-written verified bytes via hardlink publish;
  // a journal records intent so any interruption converges or refuses.
  test("edit kill at every persistence boundary recovers on retry", async () => {
    for (const point of ["journal", "manifest", "staging", "publish", "retire"]) {
      await withTempAsync(async (root) => {
        const { snippets, vscode } = makeSource(root);
        const pkgPath = join(snippets, "package.json");
        const killed = editAsync(vscode, "zig", { SNIPPET_SYNC_TEST_KILL_AT: point });
        expect(await killed.exited).toBe(97);
        // verify needs a detected editor root before it checks the manifest.
        const home = join(root, "home");
        mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
        // Mid-transaction: verify must NOT report success — the journal
        // records an unrecovered transaction at every kill point.
        const mid = sync(home, vscode, "darwin", undefined, "verify");
        expect(mid.err).toContain("interrupted edit transaction");
        // Retry converges to the completed state.
        const retry = edit(vscode, "zig");
        expect(retry.code).toBe(0);
        expect(readFileSync(join(vscode, "zig.json"), "utf8")).toBe("{}\n");
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        expect(pkg.contributes.snippets).toContainEqual({ language: "zig", path: "./vscode/zig.json" });
        // The journal is always cleared; staging/backup orphans may be
        // preserved (ownership unprovable) but are inert and gitignored.
        expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
        expect(readdirSync(snippets).filter(
          (f) => f.startsWith("package.json.tmp-")
        )).toEqual([]);
        const v = sync(home, vscode, "darwin", undefined, "verify");
        expect(v.err).not.toContain("interrupted edit transaction");
      });
    }
  }, 60_000);

  test("edit refuses a non-regular-file target and verify flags it", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      mkdirSync(join(vscode, "dirlang.json"));
      const r = edit(vscode, "dirlang");
      expect(r.code).toBe(1);
      expect(r.err).toContain("not a regular file");
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
      const home = join(root, "home");
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
      const v = sync(home, vscode, "darwin", undefined, "verify");
      expect(v.err).toContain("not a regular file");
    });
  });

  test("edit never deletes or overwrites a foreign file winning the path", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const foreign = '{"foreign":"keep"}\n';
      // A foreign writer lands the canonical file between staging
      // verification and the hardlink publish.
      const hook = `open(${JSON.stringify(join(vscode, "fo.json").replace(/\\/g, "/"))}, "wb").write(${JSON.stringify(foreign)}.encode())`;
      const r = edit(vscode, "fo", { SNIPPET_SYNC_TEST_PUBLISH_HOOK: hook });
      expect(r.code).toBe(0);
      expect(readFileSync(join(vscode, "fo.json"), "utf8")).toBe(foreign);
      const pkg = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      expect(pkg.contributes.snippets).toContainEqual({ language: "fo", path: "./vscode/fo.json" });
    });
  });

  test("edit tolerates 1-byte staging writes and verifies full content", () => {
    withTemp((root) => {
      const { vscode } = makeSource(root);
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_SHORT_WRITE: "1" });
      expect(r.code).toBe(0);
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toBe("{}\n");
    });
  });

  test("edit refuses non-destructively on a malformed journal", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      writeFileSync(join(snippets, "package.json.txn"), "not json");
      const r = edit(vscode, "zig");
      expect(r.code).toBe(1);
      expect(r.err).toContain("journal");
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      // The journal is preserved for diagnosis, not silently deleted.
      expect(readFileSync(join(snippets, "package.json.txn"), "utf8")).toBe("not json");
    });
  });

  // -- `edit` recovery confinement (dotfiles#360 round 9): the journal is
  // intent, not ownership — paths are re-derived from the current
  // checkout, rollback requires proven current+backup bytes, and files
  // merely named by a record are never deleted.
  test("edit recovery never deletes a foreign file at a journal-era staging path", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const killed = edit(vscode, "zig", { SNIPPET_SYNC_TEST_KILL_AT: "journal" });
      expect(killed.code).toBe(97);
      const rec = JSON.parse(readFileSync(join(snippets, "package.json.txn"), "utf8"));
      // A foreign writer lands data at the staging path the journal era
      // would have used — recovery must not treat the record as proof
      // of ownership.
      const foreignPath = join(vscode, `zig.json.new-${rec.stamp}`);
      writeFileSync(foreignPath, '{"foreign":"keep"}\n');
      const r = edit(vscode, "zig");
      expect(r.code).toBe(0);
      expect(readFileSync(foreignPath, "utf8")).toBe('{"foreign":"keep"}\n');
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toBe("{}\n");
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
    });
  });

  test("edit recovery is confined to the current checkout", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      // Tree A interrupted mid-transaction, then copied to tree B.
      const killed = edit(vscode, "zig", { SNIPPET_SYNC_TEST_KILL_AT: "manifest" });
      expect(killed.code).toBe(97);
      const bRoot = join(root, "b");
      cpSync(snippets, join(bRoot, "snippets"), { recursive: true });
      const bVscode = join(bRoot, "snippets", "vscode");
      const r = edit(bVscode, "go");
      expect(r.code).toBe(0);
      // B converged locally: its own zig.json was published by recovery
      // and its own journal cleared.
      expect(readFileSync(join(bVscode, "zig.json"), "utf8")).toBe("{}\n");
      expect(readFileSync(join(bVscode, "go.json"), "utf8")).toBe("{}\n");
      expect(existsSync(join(bRoot, "snippets", "package.json.txn"))).toBe(false);
      // A was never touched: no zig.json appeared there and its journal
      // still records the interrupted transaction.
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(true);
    });
  });

  test("edit recovery never rolls back over later manifest changes", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const killed = edit(vscode, "zig", { SNIPPET_SYNC_TEST_KILL_AT: "manifest" });
      expect(killed.code).toBe(97);
      const pkgPath = join(snippets, "package.json");
      // A later writer adds a rust registration and a description, and a
      // foreign directory occupies the zig target.
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      pkg.description = "external-later-change";
      pkg.contributes.snippets = pkg.contributes.snippets.filter(
        (e: { language: string }) => e.language !== "zig"
      );
      pkg.contributes.snippets.push({ language: "rust", path: "./vscode/rust.json" });
      pkg.contributes.snippets.push({ language: "zig", path: "./vscode/zig.json" });
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      writeFileSync(join(vscode, "rust.json"), '{"rust":{}}\n');
      mkdirSync(join(vscode, "zig.json"));
      const before = readFileSync(pkgPath);
      const r = edit(vscode, "go");
      expect(r.code).toBe(1);
      // The stale backup was NOT restored: later bytes survive intact.
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
      expect(statSync(join(vscode, "zig.json")).isDirectory()).toBe(true);
      // Normal drift resolution then converges without data loss.
      const home = join(root, "home");
      mkdirSync(join(home, "Library", "Application Support", "Code"), { recursive: true });
      const reg = sync(home, vscode, "darwin", undefined, "register");
      expect(reg.code).toBe(0);
      const after = JSON.parse(readFileSync(pkgPath, "utf8"));
      const langs = after.contributes.snippets.map((e: { language: string }) => e.language);
      expect(langs).toContain("rust");
      expect(langs).not.toContain("zig");
      expect(after.description).toBe("external-later-change");
      expect(statSync(join(vscode, "zig.json")).isDirectory()).toBe(true);
    });
  });

  test("edit recovery interrupted again still converges without data loss", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      expect(edit(vscode, "zig", { SNIPPET_SYNC_TEST_KILL_AT: "manifest" }).code).toBe(97);
      // The retry dies INSIDE recovery's publish boundary.
      expect(edit(vscode, "zig", { SNIPPET_SYNC_TEST_KILL_AT: "staging" }).code).toBe(97);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(true);
      const r = edit(vscode, "zig");
      expect(r.code).toBe(0);
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toBe("{}\n");
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
    });
  });

  // -- single transaction contract (dotfiles#360 round 10): normal
  // success, normal failure, and crash recovery share the SAME
  // proof-gated rollback and artifact-retirement rules — no path is
  // updated or deleted unless ownership/current state is proven.
  test("edit failure never rolls back over later manifest changes", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      // During the publish window a later writer adds a rust
      // registration + description, and a foreign directory takes the
      // zig target — the edit must fail WITHOUT restoring stale bytes.
      const hook = [
        "import json, os",
        `p = ${JSON.stringify(pkgPath.replace(/\\/g, "/"))}`,
        "d = json.load(open(p))",
        "d['description'] = 'later'",
        "d['contributes']['snippets'].append({'language': 'rust', 'path': './vscode/rust.json'})",
        "open(p, 'w').write(json.dumps(d, indent=2) + '\\n')",
        `os.mkdir(${JSON.stringify(join(vscode, "zig.json").replace(/\\/g, "/"))})`,
        `open(${JSON.stringify(join(vscode, "rust.json").replace(/\\/g, "/"))}, 'w').write('{}')`,
      ].join("\n");
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_PUBLISH_HOOK: hook });
      expect(r.code).toBe(1);
      expect(r.err).toContain("not rolled back");
      const after = JSON.parse(readFileSync(pkgPath, "utf8"));
      expect(after.description).toBe("later");
      const langs = after.contributes.snippets.map((e: { language: string }) => e.language);
      expect(langs).toContain("rust");
      expect(langs).toContain("zig");
      expect(statSync(join(vscode, "zig.json")).isDirectory()).toBe(true);
      expect(existsSync(join(vscode, "rust.json"))).toBe(true);
      // Journal cleared; the unproven .bak is preserved, not deleted.
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
      expect(readdirSync(snippets).some((f) => f.startsWith("package.json.bak-"))).toBe(true);
    });
  });

  test("edit success never retires a foreign file at the backup path", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      // A foreign writer atomically replaces the transaction .bak with
      // its own data during the publish window — retirement must not
      // delete a file whose bytes are not provably ours.
      const hook = [
        "import glob, os",
        `for f in glob.glob(${JSON.stringify((join(snippets, "package.json.bak-*")).replace(/\\/g, "/"))}):`,
        "    tmp = f + '.x'",
        "    open(tmp, 'w').write('FOREIGN USER DATA')",
        "    os.replace(tmp, f)",
      ].join("\n");
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_PUBLISH_HOOK: hook });
      expect(r.code).toBe(0);
      const bak = readdirSync(snippets).find((f) => f.startsWith("package.json.bak-"));
      expect(bak).toBeDefined();
      expect(readFileSync(join(snippets, bak!), "utf8")).toBe("FOREIGN USER DATA");
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toBe("{}\n");
    });
  });

  // -- checkout-scoped update lock + exclusive artifact acquisition
  // (dotfiles#360 round 11): the manifest read->commit section shares
  // one exclusion contract with pc-setup's git sync, and every
  // transaction artifact is created O_EXCL — a file this transaction
  // did not create is never truncated, overwritten, or deleted.
  function git(cwd: string, args: string[]) {
    const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
  }

  /** makeSource fixture inside a real git checkout, plus a `later`
   * branch whose commit rewrites the manifest (the ff-only payload). */
  function makeGitSource(root: string) {
    const { snippets, vscode } = makeSource(root);
    const repo = join(root, "repo");
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.invalid"]);
    git(repo, ["config", "user.name", "T"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "init"]);
    git(repo, ["checkout", "-qb", "later"]);
    const pkgPath = join(snippets, "package.json");
    const later = JSON.parse(readFileSync(pkgPath, "utf8"));
    later.description = "later writer";
    later.contributes.snippets = later.contributes.snippets.filter(
      (e: { language: string }) => e.language !== "rust"
    );
    later.contributes.snippets.push({ language: "go", path: "./vscode/go.json" });
    writeFileSync(pkgPath, JSON.stringify(later, null, 2) + "\n");
    writeFileSync(join(vscode, "go.json"), "{}\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "later"]);
    git(repo, ["checkout", "-q", "main"]);
    return { snippets, vscode, repo };
  }

  test("edit refuses safely when a git fast-forward lands mid-transaction", () => {
    withTemp((root) => {
      const { snippets, vscode, repo } = makeGitSource(root);
      const pkgPath = join(snippets, "package.json");
      // A non-cooperative writer (raw git, no lock) lands the ff-only
      // merge after the artifacts exist but before the commit check.
      const hook = [
        "import os, subprocess",
        `repo = ${JSON.stringify(repo.replace(/\\/g, "/"))}`,
        "subprocess.run(['git', '-C', repo, 'merge', '--ff-only', 'later'], check=True)",
      ].join("\n");
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_PRE_COMMIT_HOOK: hook });
      expect(r.code).toBe(1);
      expect(r.err).toContain("manifest changed during update");
      // The fast-forwarded manifest is preserved — the later writer's
      // go registration and description survive; nothing was overwritten.
      const after = JSON.parse(readFileSync(pkgPath, "utf8"));
      expect(after.description).toBe("later writer");
      const langs = after.contributes.snippets.map((e: { language: string }) => e.language);
      expect(langs).toEqual(["cpp", "go"]);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      // The known original is preserved at the reported .bak path and
      // the transaction journal is cleared; no tmp artifacts remain.
      const bak = readdirSync(snippets).find((f) => f.startsWith("package.json.bak-"));
      expect(bak).toBeDefined();
      const bakPkg = JSON.parse(readFileSync(join(snippets, bak!), "utf8"));
      expect(bakPkg.contributes.snippets.map((e: { language: string }) => e.language))
        .toEqual(["cpp", "rust"]);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
      expect(readdirSync(snippets).filter((f) => f.startsWith("package.json.tmp-"))).toEqual([]);
      // The normal path still converges afterwards: the retried edit
      // reads the post-merge manifest and registers zig on top of it.
      const retry = edit(vscode, "zig");
      expect(retry.code).toBe(0);
      const final = JSON.parse(readFileSync(pkgPath, "utf8"));
      const finalLangs = final.contributes.snippets.map((e: { language: string }) => e.language);
      expect(finalLangs).toContain("go");
      expect(finalLangs).toContain("zig");
      expect(final.description).toBe("later writer");
    });
  }, 30_000);

  test("edit preserves foreign files occupying transaction artifact paths", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      // Right after the journal persists, foreign bytes land at the
      // not-yet-created tmp and bak paths derived from the stamp.
      const hook = [
        "import os",
        `pkg = Path(${JSON.stringify(pkgPath.replace(/\\/g, "/"))})`,
        `pkg.with_name(pkg.name + '.bak-' + stamp).write_bytes(b'FOREIGN USER DATA')`,
        `pkg.with_name(pkg.name + '.tmp-' + stamp).write_bytes(b'FOREIGN TMP DATA')`,
      ].join("\n");
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_JOURNAL_HOOK: hook });
      expect(r.code).toBe(1);
      expect(r.err).toContain("occupied");
      // Both foreign files are preserved byte-for-byte; nothing was
      // truncated, overwritten, or deleted.
      const bak = readdirSync(snippets).find((f) => f.startsWith("package.json.bak-"));
      const tmp = readdirSync(snippets).find((f) => f.startsWith("package.json.tmp-"));
      expect(bak).toBeDefined();
      expect(tmp).toBeDefined();
      expect(readFileSync(join(snippets, bak!), "utf8")).toBe("FOREIGN USER DATA");
      expect(readFileSync(join(snippets, tmp!), "utf8")).toBe("FOREIGN TMP DATA");
      // The manifest is byte-identical and no snippet was created.
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
    });
  });

  test("edit never deletes an unacquired artifact path even with identical bytes", () => {
    withTemp((root) => {
      const { snippets, vscode } = makeSource(root);
      const pkgPath = join(snippets, "package.json");
      const before = readFileSync(pkgPath);
      // The audit counterexample: a foreign file lands at the .bak path
      // holding byte-IDENTICAL content to the manifest original. O_EXCL
      // acquisition fails, the transaction refuses — and cleanup must
      // not delete a path it never acquired, even though the bytes
      // match what the backup would have held.
      const hook = [
        "import os",
        `pkg = Path(${JSON.stringify(pkgPath.replace(/\\/g, "/"))})`,
        `pkg.with_name(pkg.name + '.bak-' + stamp).write_bytes(pkg.read_bytes())`,
      ].join("\n");
      const r = edit(vscode, "zig", { SNIPPET_SYNC_TEST_JOURNAL_HOOK: hook });
      expect(r.code).toBe(1);
      expect(r.err).toContain("occupied");
      const bak = readdirSync(snippets).find((f) => f.startsWith("package.json.bak-"));
      expect(bak).toBeDefined();
      // The foreign file survives byte-for-byte despite matching orig.
      expect(readFileSync(join(snippets, bak!), "utf8")).toBe(before.toString());
      expect(readFileSync(pkgPath)).toEqual(before);
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
      expect(existsSync(join(snippets, "package.json.txn"))).toBe(false);
    });
  });

  test("the checkout update lock serializes edits against a cooperative sync", async () => {
    await withTempAsync(async (root) => {
      const { vscode, repo } = makeGitSource(root);
      // The shared checkout lock is a regular FILE carrying an OS
      // advisory lock (flock(2) / LockFile byte-range) — the same
      // primitive pc-setup's syncDotfiles acquires. A cooperative
      // writer holds it for ~3s: the edit must wait, then proceed.
      const lockfile = join(repo, ".git", "dotfiles-update.lock");
      const holderCode = (sleepS: number) =>
        "import os,sys,time;" +
        "fd=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR,0o644);" +
        (process.platform === "win32"
          ? "import msvcrt;os.lseek(fd,0,0);msvcrt.locking(fd,msvcrt.LK_LOCK,1);"
          : "import fcntl;fcntl.flock(fd,fcntl.LOCK_EX);") +
        `time.sleep(${sleepS})`;
      const spawnHolder = (sleepS: number) =>
        Bun.spawn([PYTHON!, "-c", holderCode(sleepS), lockfile],
          { stdout: "ignore", stderr: "ignore" });

      const holder = spawnHolder(3);
      await Bun.sleep(400);
      const started = Date.now();
      const r = await result(editAsync(vscode, "zig"));
      const elapsed = Date.now() - started;
      expect(r.code).toBe(0);
      expect(elapsed).toBeGreaterThanOrEqual(2000);
      expect(existsSync(join(vscode, "zig.json"))).toBe(true);
      await holder.exited;

      // A holder KILLED mid-lock releases the OS lock immediately: the
      // next writer acquires without any stale wait and there is no
      // double-ownership window — the kernel owns the lifetime.
      const dead = spawnHolder(30);
      await Bun.sleep(400);
      dead.kill();
      await dead.exited;
      const quick = edit(vscode, "go");
      expect(quick.code).toBe(0);
      expect(existsSync(join(vscode, "go.json"))).toBe(true);

      // The lock file is infrastructure: it persists and is never a
      // deletion target for any transaction.
      expect(statSync(lockfile).isFile()).toBe(true);
    });
  }, 60_000);

  // -- OS-level manifest lock (ADR-0033 round 7): flock/msvcrt, released
  // by the kernel on process death. A live writer is NEVER broken —
  // not even past the old 30s stale threshold — and a crashed writer
  // never wedges the lock.
  function editAsync(source: string, lang: string, extraEnv: Record<string, string> = {}) {
    return Bun.spawn([PYTHON!, SCRIPT, "edit", lang], {
      env: {
        ...process.env,
        SNIPPET_SYNC_SOURCE: source,
        DOTFILES_DEPLOY_FROM_WORKTREE: "1",
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  async function result(proc: ReturnType<typeof editAsync>) {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  }

  test("concurrent edits serialize on the OS lock — no lost update", async () => {
    await withTempAsync(async (root) => {
      const { vscode } = makeSource(root);
      // Writer A holds the lock for 2s mid-transaction; writer B must
      // wait for it and then read the post-commit manifest.
      const a = editAsync(vscode, "zig", { SNIPPET_SYNC_TEST_LOCK_HOLD: "2" });
      await Bun.sleep(300);
      const b = result(editAsync(vscode, "go"));
      const ra = await result(a);
      const rb = await b;
      expect(ra.code).toBe(0);
      expect(rb.code).toBe(0);
      const pkg = JSON.parse(readFileSync(join(root, "repo", "home", "snippets", "package.json"), "utf8"));
      const paths = pkg.contributes.snippets.map((e: { path: string }) => e.path);
      expect(paths).toContain("./vscode/zig.json");
      expect(paths).toContain("./vscode/go.json");
      expect(existsSync(join(vscode, "zig.json"))).toBe(true);
      expect(existsSync(join(vscode, "go.json"))).toBe(true);
    });
  });

  test("a live lock is never broken — even past the old 30s stale threshold", async () => {
    await withTempAsync(async (root) => {
      const { vscode } = makeSource(root);
      // The audit's counterexample: a writer paused >30s inside the lock.
      // The old time-based lock would have been stolen; the OS lock must
      // refuse the contender instead, then the holder completes normally.
      const holder = editAsync(vscode, "zig", { SNIPPET_SYNC_TEST_LOCK_HOLD: "32" });
      await Bun.sleep(500);
      const contender = await result(editAsync(vscode, "go"));
      expect(contender.code).toBe(1);
      expect(contender.err).toContain("locked");
      expect(existsSync(join(vscode, "go.json"))).toBe(false);

      const held = await result(holder);
      expect(held.code).toBe(0);
      expect(existsSync(join(vscode, "zig.json"))).toBe(true);

      // After the holder commits, the contender's language goes through.
      const retry = edit(vscode, "go");
      expect(retry.code).toBe(0);
      const pkg = JSON.parse(readFileSync(join(root, "repo", "home", "snippets", "package.json"), "utf8"));
      const paths = pkg.contributes.snippets.map((e: { path: string }) => e.path);
      expect(paths).toContain("./vscode/zig.json");
      expect(paths).toContain("./vscode/go.json");
    });
  }, 90_000);

  test("a crashed writer's lock is released by the OS — no stale wait", async () => {
    await withTempAsync(async (root) => {
      const { vscode } = makeSource(root);
      // Hold the lock, then kill the process mid-transaction: the kernel
      // releases the lock, so the next writer proceeds immediately rather
      // than waiting out any stale threshold.
      const holder = editAsync(vscode, "zig", { SNIPPET_SYNC_TEST_LOCK_HOLD: "120" });
      await Bun.sleep(800);
      holder.kill();
      await holder.exited;
      const started = Date.now();
      const r = edit(vscode, "go");
      expect(r.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(15_000);
      const pkg = JSON.parse(readFileSync(join(root, "repo", "home", "snippets", "package.json"), "utf8"));
      // The killed holder never committed: go's registration is the
      // only new entry and zig.json was never created.
      const paths = pkg.contributes.snippets.map((e: { path: string }) => e.path);
      expect(paths).toContain("./vscode/go.json");
      expect(paths).not.toContain("./vscode/zig.json");
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
    });
  }, 60_000);
});

async function withTempAsync(fn: (root: string) => Promise<void>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "snippet-sync-")));
  try {
    await fn(root);
  } finally {
    // A still-running child may hold files open on Windows; never let
    // cleanup mask the test's real result.
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // leftover temp dir is acceptable in failure paths
    }
  }
}
