#!/usr/bin/env bun
/**
 * Windows-only tests for script/link.ps1, the adoption-first symlink adapter.
 *
 * Each test builds a throwaway git repo with a home/ tree and a throwaway
 * HOME, so nothing outside the temp directory is read or changed. Runs in
 * the windows-latest CI job (symlink creation needs an elevated runner).
 */

import { describe, expect, test as bunTest } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const LINK_PS1 = join(dirname(dirname(realpathSync(import.meta.path))), "script", "link.ps1");

const describeWin = process.platform !== "win32" ? describe.skip : describe;

// Every case spawns git and a PowerShell process. On a Windows host the
// default 5s per-test budget is too tight: PowerShell startup alone takes
// seconds, and a timeout is then reported as if the adapter were broken.
const test = (name: string, fn: () => void | Promise<void>) => bunTest(name, fn, { timeout: 30_000 });

function run(cmd: string[], cwd?: string, env?: Record<string, string>) {
  // Windows env vars are case-insensitive but process.env can carry both
  // "PATH" and "Path" spellings; a naive spread would let the unfiltered
  // spelling survive alongside an override (e.g. a restricted test PATH).
  let spawnEnv = process.env;
  if (env) {
    spawnEnv = { ...process.env };
    for (const [k, v] of Object.entries(env)) {
      for (const existing of Object.keys(spawnEnv)) {
        if (existing.toLowerCase() === k.toLowerCase()) delete spawnEnv[existing];
      }
      spawnEnv[k] = v;
    }
  }
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: spawnEnv });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function git(cwd: string, ...args: string[]) {
  const r = run(["git", ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
  return r.out.trim();
}

/** Repo whose home/ mimics the real layout, with .dsh stored as a mode-120000 entry. */
function makeRepo(root: string, { initSubmodule }: { initSubmodule: boolean }) {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "home", "git"), { recursive: true });
  mkdirSync(join(repo, "home", "bin"), { recursive: true });
  mkdirSync(join(repo, "home", "claude"), { recursive: true });
  mkdirSync(join(repo, "agent-config", "dsh"), { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "core.symlinks", "false");
  writeFileSync(join(repo, "home", "manifest"),
    ".gitconfig\tgit/gitconfig\n.config/git/ignore\tgit/ignore\n.local/bin/agent\tbin/agent\n.local/bin/antigravity\tbin/antigravity\n.claude/statusline-command.sh\tclaude/statusline-command.sh\n.dsh\t.dsh\n");
  writeFileSync(join(repo, "home", "git", "gitconfig"), "[user]\n\tname = managed\n");
  writeFileSync(join(repo, "home", "git", "ignore"), "*.log\n");
  writeFileSync(join(repo, "home", "bin", "agent"), "#!/bin/sh\n");
  writeFileSync(join(repo, "home", "bin", "agy"), "#!/bin/sh\n");
  writeFileSync(join(repo, "home", "claude", "statusline-command.sh"), "#!/bin/sh\n");
  // core.symlinks=false checkout of a symlink: a plain file holding the link text.
  writeFileSync(join(repo, "home", ".dsh"), "../agent-config/dsh");
  // A nested symlink whose target is a sibling file, not a directory. Its link
  // text must resolve from home/bin/, not from home/.
  writeFileSync(join(repo, "home", "bin", "antigravity"), "agy");
  if (initSubmodule) writeFileSync(join(repo, "agent-config", "dsh", "README"), "dsh\n");
  git(repo, "add", "-A", "--", "home");
  const blob = git(repo, "hash-object", "-w", join(repo, "home", ".dsh"));
  git(repo, "update-index", "--add", "--cacheinfo", `120000,${blob},home/.dsh`);
  const aliasBlob = git(repo, "hash-object", "-w", join(repo, "home", "bin", "antigravity"));
  git(repo, "update-index", "--add", "--cacheinfo", `120000,${aliasBlob},home/bin/antigravity`);
  return repo;
}

/**
 * Repo with a directory unit: home/vimfiles/ deploys as ONE link to ~/vimfiles.
 * home/manifest.retired records the per-file entries the previous manifest
 * managed, so leftover links inside the old directory are provably ours.
 */
function makeDirRepo(root: string) {
  const repo = makeRepo(root, { initSubmodule: true });
  mkdirSync(join(repo, "home", "vimfiles", "keymap"), { recursive: true });
  mkdirSync(join(repo, "home", "vimfiles", "shared"), { recursive: true });
  mkdirSync(join(repo, "home", "vim"), { recursive: true });
  writeFileSync(join(repo, "home", "vimfiles", "keymap", "onishi.vim"), "let g:x = 1\n");
  writeFileSync(join(repo, "home", "vimfiles", "shared", "base.vim"), "let g:y = 1\n");
  writeFileSync(join(repo, "home", "vim", "onishi.vim"), "let g:old = 1\n");
  writeFileSync(join(repo, "home", "manifest.retired"),
    "vimfiles/keymap/onishi.vim\tvim/onishi.vim\nvimfiles/shared/base.vim\tvim/base.vim\n");
  writeFileSync(join(repo, "home", "manifest"),
    ".gitconfig\tgit/gitconfig\nvimfiles\tvimfiles\n");
  git(repo, "add", "-A", "--", "home");
  return repo;
}

function makeLink(target: string, linkPath: string) {
  mkdirSync(dirname(linkPath), { recursive: true });
  Bun.spawnSync(["pwsh", "-NoProfile", "-Command",
    `New-Item -ItemType SymbolicLink -Path '${linkPath}' -Target '${target}' | Out-Null`]);
}

// readlinkSync returns the stored target verbatim; normalize separators and
// case so the comparison does not depend on how the link was spelled.
function linkTarget(p: string) {
  return readlinkSync(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}
function canon(p: string) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Windows env names are case-insensitive: drop every PATH spelling before setting one. */
function envWithPath(path: string) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (k.toLowerCase() !== "path" && v !== undefined) env[k] = v;
  env.Path = path;
  return env;
}

function link(repo: string, home: string, ...extra: (string | Record<string, string>)[]) {
  const env = extra.find((a): a is Record<string, string> => typeof a === "object");
  const args = extra.filter((a): a is string => typeof a === "string");
  return run(["pwsh", "-NoProfile", "-File", LINK_PS1, "-RepoRoot", repo, "-HomeDir", home, ...args], undefined, env);
}

function withTemp(fn: (root: string) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "link-win-")));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const isLink = (p: string) => lstatSync(p).isSymbolicLink();

describeWin("link.ps1 (Windows adoption adapter)", () => {
  test("plan mode changes nothing", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home);
      expect(r.code).toBe(0);
      expect(r.out).toContain("would-link .gitconfig");
      expect(r.out).toContain("plan only");
      expect(existsSync(join(home, ".gitconfig"))).toBe(false);
    });
  });

  test("apply links absent entries on a fresh HOME and is idempotent", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      expect(link(repo, home, "-Apply").code).toBe(0);
      expect(isLink(join(home, ".gitconfig"))).toBe(true);
      expect(realpathSync.native(join(home, ".gitconfig"))).toBe(realpathSync.native(join(repo, "home", "git", "gitconfig")));
      // a directory unit is linked to the resolved agent-config/dsh checkout
      expect(isLink(join(home, ".dsh"))).toBe(true);
      expect(realpathSync.native(join(home, ".dsh"))).toBe(realpathSync.native(join(repo, "agent-config", "dsh")));
      // a nested file symlink is linked to its sibling target, not to
      // home/<link text>; the entry used to be skipped outright.
      expect(isLink(join(home, ".local", "bin", "antigravity"))).toBe(true);
      expect(realpathSync.native(join(home, ".local", "bin", "antigravity"))).toBe(realpathSync.native(join(repo, "home", "bin", "agy")));
      // POSIX-only entries are skipped, not linked
      expect(existsSync(join(home, ".local", "bin", "agent"))).toBe(false);
      expect(existsSync(join(home, ".claude", "statusline-command.sh"))).toBe(false);

      const again = link(repo, home, "-Apply");
      expect(again.code).toBe(0);
      expect(again.out).toContain("ok         .gitconfig");
    });
  });

  test("deploys the renamed router without claiming the vendor agent", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      const bin = join(home, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      mkdirSync(join(repo, "script"));
      const scripts = dirname(LINK_PS1);
      for (const name of ["agent-entrypoint.ps1", "agent.cmd"]) {
        writeFileSync(join(repo, "script", name), readFileSync(join(scripts, name)));
      }
      const manifest = join(repo, "home", "manifest");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace(".local/bin/agent\t", ".local/bin/agent-router\t"));
      writeFileSync(join(bin, "agent.exe"), "vendor");
      const r = link(repo, home, "-Apply", { Path: `${bin};${process.env.Path || process.env.PATH}` });
      expect(r.code).toBe(0);
      expect(existsSync(join(bin, "agent-router.cmd"))).toBe(true);
      expect(readFileSync(join(bin, "agent.exe"), "utf8")).toBe("vendor");
      expect(existsSync(join(bin, "agent.cmd"))).toBe(false);
    });
  });

  test("-Only applies just the selected manifest entry", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply", "-Only", ".dsh");
      expect(r.code).toBe(0);
      expect(isLink(join(home, ".dsh"))).toBe(true);
      expect(existsSync(join(home, ".gitconfig"))).toBe(false);
      expect(existsSync(join(home, ".local", "bin", "agent"))).toBe(false);
      expect(r.out).not.toContain("snippets:");
    });
  });

  test("hook composers do not run when the deployed guard is unusable", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      mkdirSync(join(repo, "home", "guard"), { recursive: true });
      writeFileSync(join(repo, "home", "guard", "agent-guard.mjs"), "export {}\n");
      writeFileSync(join(repo, "home", "manifest"), readFileSync(join(repo, "home", "manifest"), "utf8") +
        ".config/dotfiles/agent-guard.mjs\tguard/agent-guard.mjs\n");
      mkdirSync(join(repo, "script"), { recursive: true });
      writeFileSync(join(repo, "script", "agent-hooks.ts"),
        'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HOME + "/composed", "yes");\n');
      writeFileSync(join(repo, "script", "claude-settings.ts"),
        'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HOME + "/claude-composed", "yes");\n');
      const home = join(root, "home");
      mkdirSync(join(home, ".config", "dotfiles"), { recursive: true });
      writeFileSync(join(home, ".config", "dotfiles", "agent-guard.mjs"), "user-owned\n");

      const r = link(repo, home, "-Apply", "-Only", ".config/dotfiles/agent-guard.mjs");
      expect(r.code).toBe(1);
      expect(r.out).toContain("deployed shared guard is missing, unreadable, or differs");
      expect(existsSync(join(home, "composed"))).toBe(false);
      expect(existsSync(join(home, "claude-composed"))).toBe(false);
      expect(readFileSync(join(home, ".config", "dotfiles", "agent-guard.mjs"), "utf8")).toBe("user-owned\n");
    });
  });

  test("hook composers run after the selected guard is readable and matches source", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      mkdirSync(join(repo, "home", "guard"), { recursive: true });
      writeFileSync(join(repo, "home", "guard", "agent-guard.mjs"), "export const ready = true;\n");
      writeFileSync(join(repo, "home", "manifest"), readFileSync(join(repo, "home", "manifest"), "utf8") +
        ".config/dotfiles/agent-guard.mjs\tguard/agent-guard.mjs\n");
      mkdirSync(join(repo, "script"), { recursive: true });
      writeFileSync(join(repo, "script", "agent-hooks.ts"),
        'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HOME + "/composed", "yes");\n');
      writeFileSync(join(repo, "script", "claude-settings.ts"),
        'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HOME + "/claude-composed", "yes");\n');
      const home = join(root, "home");
      mkdirSync(home);

      const r = link(repo, home, "-Apply", "-Only", ".config/dotfiles/agent-guard.mjs");
      expect(r.code).toBe(0);
      expect(isLink(join(home, ".config", "dotfiles", "agent-guard.mjs"))).toBe(true);
      expect(readFileSync(join(home, ".config", "dotfiles", "agent-guard.mjs"), "utf8")).toBe("export const ready = true;\n");
      expect(readFileSync(join(home, "composed"), "utf8")).toBe("yes");
      expect(readFileSync(join(home, "claude-composed"), "utf8")).toBe("yes");
    });
  });

  test("never replaces an existing differing file; reports a conflict and keeps its data", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = mine\n");
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(1);
      expect(r.out).toContain("conflict   .gitconfig");
      expect(isLink(join(home, ".gitconfig"))).toBe(false);
      expect(readFileSync(join(home, ".gitconfig"), "utf8")).toBe("[user]\n\tname = mine\n");
      // safe entries are still adopted
      expect(isLink(join(home, ".config", "git", "ignore"))).toBe(true);
    });
  });

  test("an identical unmanaged copy is left as is and is not a conflict", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = managed\n");
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("identical  .gitconfig");
      expect(isLink(join(home, ".gitconfig"))).toBe(false);
    });
  });

  test("a symlink to somewhere else is a conflict and is not retargeted", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      const elsewhere = join(root, "elsewhere");
      writeFileSync(elsewhere, "x");
      Bun.spawnSync(["pwsh", "-NoProfile", "-Command", `New-Item -ItemType SymbolicLink -Path '${join(home, ".gitconfig")}' -Target '${elsewhere}' | Out-Null`]);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(1);
      expect(r.out).toContain("conflict   .gitconfig");
      expect(readlinkSync(join(home, ".gitconfig"))).toContain("elsewhere");
    });
  });

  test("a stale symlink into the repo's home/ payload is relocated, not a conflict", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      // Old mirror-layout link: points inside home/ but at a pre-manifest path.
      const stale = join(repo, "home", ".gitconfig");
      writeFileSync(stale, "[user]\n\tname = stale\n");
      Bun.spawnSync(["pwsh", "-NoProfile", "-Command", `New-Item -ItemType SymbolicLink -Path '${join(home, ".gitconfig")}' -Target '${stale}' | Out-Null`]);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("relocated .gitconfig");
      expect(realpathSync.native(join(home, ".gitconfig"))).toBe(realpathSync.native(join(repo, "home", "git", "gitconfig")));
    });
  });

  test("a symlink to a different home/ payload is a conflict, not stale", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      const wrong = join(repo, "home", "bin", "agent");
      Bun.spawnSync(["pwsh", "-NoProfile", "-Command", `New-Item -ItemType SymbolicLink -Path '${join(home, ".gitconfig")}' -Target '${wrong}' | Out-Null`]);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(1);
      expect(r.out).toContain("conflict   .gitconfig");
      expect(readlinkSync(join(home, ".gitconfig"))).toContain("agent");
    });
  });

  test("a malformed manifest fails closed instead of dropping entries", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      writeFileSync(join(repo, "home", "manifest"), ".gitconfig git/gitconfig\n");
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(1);
      expect(r.err).toContain("expected <destination><TAB><source>");
      expect(existsSync(join(home, ".gitconfig"))).toBe(false);
    });
  });

  test("an uninitialized submodule unit is skipped, not linked to an empty directory", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: false });
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("skip       .dsh");
      expect(existsSync(join(home, ".dsh"))).toBe(false);
    });
  });

  test("fails safely (exit 1, no stack trace) when git is not on PATH", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      const pwsh = Bun.which("pwsh")!;
      const r = Bun.spawnSync(["pwsh", "-NoProfile", "-File", LINK_PS1, "-RepoRoot", repo, "-HomeDir", home], {
        env: envWithPath(dirname(pwsh)), stdout: "pipe", stderr: "pipe",
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("cannot read the git index");
      expect(r.stderr.toString()).not.toContain("CommandNotFoundException");
    });
  });

  test("a symlink entry whose working copy is missing is skipped, not fatal", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      rmSync(join(repo, "home", ".dsh"));
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("skip       .dsh");
      expect(isLink(join(home, ".gitconfig"))).toBe(true);
    });
  });

  test("a regular-file source whose working copy is missing is skipped, not fatal", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      rmSync(join(repo, "home", "git", "gitconfig"));
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("skip       .gitconfig");
      expect(existsSync(join(home, ".gitconfig"))).toBe(false);
      expect(isLink(join(home, ".config", "git", "ignore"))).toBe(true);
    });
  });

  test("a target that cannot be read is a conflict, not fatal", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      const target = join(home, ".gitconfig");
      writeFileSync(target, "[user]\n\tname = managed\n");
      // Hold an exclusive lock so Get-FileHash cannot read it.
      const r = Bun.spawnSync(["pwsh", "-NoProfile", "-Command",
        `$f=[IO.File]::Open('${target}','Open','ReadWrite','None'); try { & '${LINK_PS1}' -RepoRoot '${repo}' -HomeDir '${home}' -Apply; exit $LASTEXITCODE } finally { $f.Close() }`],
        { stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(1);
      expect(r.stdout.toString()).toContain("conflict   .gitconfig");
      expect(readFileSync(target, "utf8")).toContain("managed");
    });
  });

  test("runs under Windows PowerShell 5.1 without an explicit repository root", () => {
    withTemp((root) => {
      const repo = makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      // Windows PowerShell 5.1 does not populate $PSScriptRoot while the param
      // block is evaluated, so a default value that uses it fails there. The
      // repository root has to be resolved in the script body instead
      // (rebuildup/dotfiles#260). The script is copied into the fixture repo so
      // that the resolved root is the fixture and nothing outside the temp
      // directory is read.
      const scriptDir = join(repo, "script");
      mkdirSync(scriptDir, { recursive: true });
      const script = join(scriptDir, "link.ps1");
      writeFileSync(script, readFileSync(LINK_PS1));
      const r = run(["powershell.exe", "-NoProfile", "-File", script, "-HomeDir", home]);
      expect(r.err).not.toContain("Split-Path");
      expect(r.code).toBe(0);
      expect(r.out).toContain("would-link .gitconfig");
    });
  });
  test("a directory unit links as one symlink on a fresh HOME", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("linked     vimfiles");
      expect(isLink(join(home, "vimfiles"))).toBe(true);
      expect(linkTarget(join(home, "vimfiles"))).toBe(canon(join(repo, "home", "vimfiles")));
      const again = link(repo, home, "-Apply");
      expect(again.out).toContain("ok         vimfiles");
    });
  });

  test("adopts a directory holding only known managed leftover links", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      const home = join(root, "home");
      // Pre-directory layout: real dirs containing per-file links to the
      // retired managed sources.
      makeLink(join(repo, "home", "vim", "onishi.vim"), join(home, "vimfiles", "keymap", "onishi.vim"));
      makeLink(join(repo, "home", "vimfiles", "shared", "base.vim"), join(home, "vimfiles", "shared", "base.vim"));
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(0);
      expect(r.out).toContain("adopted    vimfiles");
      expect(isLink(join(home, "vimfiles"))).toBe(true);
      expect(linkTarget(join(home, "vimfiles"))).toBe(canon(join(repo, "home", "vimfiles")));
      const again = link(repo, home, "-Apply");
      expect(again.out).toContain("ok         vimfiles");
    });
  });

  test("a directory with unmanaged content is a conflict and stays untouched", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      const home = join(root, "home");
      makeLink(join(repo, "home", "vim", "onishi.vim"), join(home, "vimfiles", "keymap", "onishi.vim"));
      writeFileSync(join(home, "vimfiles", "notes.txt"), "keep me\n");
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(1);
      expect(r.out).toContain("conflict   vimfiles");
      expect(isLink(join(home, "vimfiles"))).toBe(false);
      expect(readFileSync(join(home, "vimfiles", "notes.txt"), "utf8")).toBe("keep me\n");
      // The safe file entry was still adopted: conflicts are per-entry.
      expect(isLink(join(home, ".gitconfig"))).toBe(true);
    });
  });

  test("a manifest with nested destinations fails closed", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      writeFileSync(join(repo, "home", "manifest"),
        "vimfiles\tvimfiles\nvimfiles/keymap/onishi.vim\tvimfiles/keymap/onishi.vim\n");
      const home = join(root, "home");
      mkdirSync(home);
      const r = link(repo, home, "-Apply");
      expect(r.code).toBe(1);
      expect(r.err).toContain("nests");
      expect(existsSync(join(home, "vimfiles"))).toBe(false);
    });
  });

  test("audit R2: an entry injected mid-apply is never deleted and the tree is restored", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      const home = join(root, "home");
      // Pre-directory layout: real dirs containing per-file links to the
      // retired managed sources.
      makeLink(join(repo, "home", "vim", "onishi.vim"), join(home, "vimfiles", "keymap", "onishi.vim"));
      makeLink(join(repo, "home", "vimfiles", "shared", "base.vim"), join(home, "vimfiles", "shared", "base.vim"));
      // Inject a foreign file between the temp link and the deletion.
      const r = link(repo, home, "-Apply", {
        DOTFILES_LINK_TEST_ADOPT_HOOK:
          `New-Item -ItemType File -Path (Join-Path $env:DOTFILES_LINK_TEST_ADOPT_DIR 'evil.txt') -Value x -Force | Out-Null`,
      });
      expect(r.code).toBe(1);
      expect(r.out).toContain("changed during adoption");
      // The foreign file survives and every recorded leftover is restored.
      const dir = join(home, "vimfiles");
      expect(isLink(dir)).toBe(false);
      expect(readFileSync(join(dir, "evil.txt"), "utf8")).toBe("x");
      expect(isLink(join(dir, "keymap", "onishi.vim"))).toBe(true);
      expect(isLink(join(dir, "shared", "base.vim"))).toBe(true);
    });
  });

  test("re-audit: a directory racing into the destination never yields a false success", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      const home = join(root, "home");
      makeLink(join(repo, "home", "vim", "onishi.vim"), join(home, "vimfiles", "keymap", "onishi.vim"));
      makeLink(join(repo, "home", "vimfiles", "shared", "base.vim"), join(home, "vimfiles", "shared", "base.vim"));
      // A real directory appears at the destination after the proven tree
      // was preserved but before the replacement link is placed.
      const r = link(repo, home, "-Apply", {
        DOTFILES_LINK_TEST_ADOPT_PLACE_HOOK:
          `New-Item -ItemType Directory -Path $env:DOTFILES_LINK_TEST_ADOPT_DIR -Force | Out-Null`,
      });
      expect(r.code).toBe(1);
      const dir = join(home, "vimfiles");
      // The foreign directory is untouched: no link was nested inside it.
      expect(isLink(dir)).toBe(false);
      expect(readdirSync(dir).filter((n) => n.includes("dotfiles"))).toEqual([]);
      // The old deployment is preserved intact at a reported sibling path.
      const preserved = readdirSync(home).find((n) => n.startsWith("vimfiles.dotfiles-adopt-old-"));
      expect(preserved).toBeTruthy();
      const preservedDir = join(home, preserved!);
      expect(isLink(join(preservedDir, "keymap", "onishi.vim"))).toBe(true);
      expect(isLink(join(preservedDir, "shared", "base.vim"))).toBe(true);
      expect(r.out + r.err).toContain("preserved at");
    });
  });

  test("snippet payload present but no python interpreter is an error, not a skip", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      mkdirSync(join(repo, "home", "snippets", "vscode"), { recursive: true });
      writeFileSync(join(repo, "home", "snippets", "vscode", "x.json"), "{}\n");
      const home = join(root, "home");
      mkdirSync(home);
      // A PATH that resolves git but cannot resolve python/python3/py;
      // pwsh itself runs by absolute path.
      const pwshExe = Bun.which("pwsh")!;
      const r = run([pwshExe, "-NoProfile", "-File", LINK_PS1, "-RepoRoot", repo, "-HomeDir", home, "-Apply"],
        undefined, envWithPath("C:\\Program Files\\Git\\cmd;C:\\Windows\\System32"));
      expect(r.code).toBe(1);
      expect(r.out).toContain("snippets: no python interpreter");
    });
  });

  test("a linked git worktree refuses -Apply unless explicitly opted in", () => {
    withTemp((root) => {
      const repo = makeDirRepo(root);
      // git worktree add needs a commit; keep operator hooks out of the
      // fixture commit (same reason as script/test-workflow).
      const emptyHooks = join(root, "empty-hooks");
      mkdirSync(emptyHooks);
      git(repo, "config", "core.hooksPath", emptyHooks);
      git(repo, "-c", "user.email=t@example.invalid", "-c", "user.name=Test", "commit", "-qm", "init");
      const wt = join(root, "wt");
      git(repo, "worktree", "add", "--detach", wt);
      const home = join(root, "home");
      mkdirSync(home);

      const refused = link(wt, home, "-Apply");
      expect(refused.code).toBe(1);
      expect(refused.err + refused.out).toContain("linked git worktree");
      expect(existsSync(join(home, "vimfiles"))).toBe(false);

      // Plan mode is read-only: it warns but does not refuse.
      const planned = link(wt, home);
      expect(planned.code).toBe(0);
      expect(planned.out).toContain("linked git worktree");

      const optedIn = link(wt, home, "-Apply", { DOTFILES_DEPLOY_FROM_WORKTREE: "1" });
      expect(optedIn.code).toBe(0);
      expect(isLink(join(home, "vimfiles"))).toBe(true);
    });
  });

  test("an explicitly empty repository root is rejected", () => {
    withTemp((root) => {
      makeRepo(root, { initSubmodule: true });
      const home = join(root, "home");
      mkdirSync(home);
      // An empty root is a caller mistake. The fallback to the script's parent
      // directory applies only when the parameter was omitted, so a supplied
      // but empty value has to fail instead of linking from an unintended
      // repository.
      const r = run(["pwsh", "-NoProfile", "-Command",
        `& '${LINK_PS1}' -RepoRoot '' -HomeDir '${home}'`]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("RepoRoot must not be empty");
      expect(existsSync(join(home, ".gitconfig"))).toBe(false);
    });
  });
});
