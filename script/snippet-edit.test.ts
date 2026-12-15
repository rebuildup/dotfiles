#!/usr/bin/env bun
/**
 * Contract tests for :SnippetEdit / :SnippetReload registration
 * (dotfiles#360 re-audit): LuaSnip's from_vscode loader only consumes
 * files listed in home/snippets/package.json contributes.snippets, so the
 * edit command must complete registration BEFORE creating the file, and a
 * registration that cannot be written must be refused with its reason —
 * never leaving a silently unloaded snippet behind.
 *
 * Everything runs against throwaway directories through
 * `nvim --headless -u NONE -l`; the real HOME, repo, and deployment are
 * never touched. Skipped when nvim is not on PATH.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(realpathSync(import.meta.path)));
const MODULE_LUA = join(REPO, "home", "vimfiles", "nvim", "lua", "dotfiles", "snippet_edit.lua");
const NVIM = Bun.which("nvim");
const LAZYSNIP = join(process.env.LOCALAPPDATA ?? "", "nvim-data", "lazy", "LuaSnip");

const describeNvim = NVIM && existsSync(MODULE_LUA) ? describe : describe.skip;

function withTemp(fn: (root: string) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "snippet-edit-")));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Fixture snippets root: package.json manifest + vscode/ payload dir. */
function makeRoot(root: string) {
  const snippets = join(root, "snippets");
  mkdirSync(join(snippets, "vscode"), { recursive: true });
  writeFileSync(join(snippets, "vscode", "cpp.json"), '{"cpp":{}}\n');
  writeFileSync(join(snippets, "package.json"), JSON.stringify({
    contributes: { snippets: [
      { language: "cpp", path: "./vscode/cpp.json" },
      // Alias entry: two languages share one file — registration is by path.
      { language: "c", path: "./vscode/cpp.json" },
    ] },
  }, null, 2));
  return snippets;
}

const RUNNER = `
local M = dofile(os.getenv("MOD"))
local root = os.getenv("ROOT")
local notices = {}
vim.notify = function(msg, lvl) table.insert(notices, tostring(msg)) end
local scenario = os.getenv("SCENARIO")
local fails = 0
local function check(cond, label)
  if cond then print("ok   " .. label) else print("FAIL " .. label) fails = fails + 1 end
end
local function pkg()
  return vim.fn.json_decode(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n"))
end
local function registered(lang)
  for _, e in ipairs(pkg().contributes.snippets) do
    if e.path == "./vscode/" .. lang .. ".json" then return true end
  end
  return false
end

if scenario == "edit-new" then
  check(M.edit("zig", root) == true, "edit returns true")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 1, "zig.json created")
  check(registered("zig"), "zig registered in manifest")
  check(vim.fn.glob(root .. "/package.json.*") == "", "no temp/backup leftovers")
  M.edit("zig", root)
  local n = 0
  for _, e in ipairs(pkg().contributes.snippets) do
    if e.path == "./vscode/zig.json" then n = n + 1 end
  end
  check(n == 1, "second edit does not duplicate the entry")
elseif scenario == "writefail-rc" or scenario == "writefail-throw" then
  -- Failure injection: writefile reports -1 or throws. The manifest must
  -- stay byte-identical, no snippet file may appear, and a reason must be
  -- notified — a false "added" is the audited bug.
  local orig = vim.fn.writefile
  if scenario == "writefail-rc" then
    vim.fn.writefile = function() return -1 end
  else
    vim.fn.writefile = function() error("simulated disk full") end
  end
  local before = table.concat(vim.fn.readfile(root .. "/package.json"), "\\n")
  check(M.edit("zig", root) == false, "edit refused on writefile failure")
  vim.fn.writefile = nil
  check(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n") == before, "manifest byte-identical after failure")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file created")
  check(not registered("zig"), "nothing registered")
  check(#notices > 0 and notices[1]:match("cannot register"), "reason notified: " .. table.concat(notices, "|"))
  check(vim.fn.glob(root .. "/package.json.*") == "", "no temp/backup leftovers")
elseif scenario == "commitfail" then
  -- Failure injection mid-commit: the temp->package.json rename fails
  -- after the original was already moved aside. The original manifest
  -- must be restored byte-for-byte.
  local orig_rename = os.rename
  os.rename = function(src, dst)
    if tostring(src):match("%.tmp%-") then return nil, "simulated commit failure" end
    return orig_rename(src, dst)
  end
  local before = table.concat(vim.fn.readfile(root .. "/package.json"), "\\n")
  check(M.edit("zig", root) == false, "edit refused on commit failure")
  os.rename = orig_rename
  check(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n") == before, "manifest restored byte-identical")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file created")
  check(not registered("zig"), "nothing registered")
  check(#notices > 0 and notices[1]:match("cannot register"), "reason notified: " .. table.concat(notices, "|"))
  check(vim.fn.glob(root .. "/package.json.*") == "", "no temp/backup leftovers")
elseif scenario == "ensure-all-failnotify" then
  vim.fn.writefile({ '{"ext":{}}' }, root .. "/vscode/ext.json")
  local orig = vim.fn.writefile
  vim.fn.writefile = function() return -1 end
  check(M.ensure_all_registered(root) == 0, "nothing registered on write failure")
  vim.fn.writefile = nil
  check(not registered("ext"), "ext not registered")
  check(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n") ~= "", "manifest still readable")
  local found = false
  for _, n in ipairs(notices) do if n:match("cannot register") then found = true end end
  check(found, "failure reason notified: " .. table.concat(notices, "|"))
elseif scenario == "snippet-writefail" then
  -- Registration succeeds but the snippet file write fails: no partial
  -- file may be left behind.
  local orig = vim.fn.writefile
  vim.fn.writefile = function(lines, path)
    if tostring(path):match("vscode/zig%.json") then return -1 end
    return orig(lines, path)
  end
  check(M.edit("zig", root) == false, "edit refused when snippet write fails")
  vim.fn.writefile = nil
  check(registered("zig"), "registration itself completed")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no partial snippet file left")
  check(#notices > 0 and notices[1]:match("cannot create"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "edit-badmanifest" then
  vim.fn.writefile({ "this is not json {{{" }, root .. "/package.json")
  local before = vim.fn.readfile(root .. "/package.json")
  check(M.edit("zig", root) == false, "edit refused")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no file created on refusal")
  check(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n") == table.concat(before, "\\n"), "manifest untouched")
  check(#notices > 0 and notices[1]:match("cannot register"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "edit-badlang" then
  check(M.edit("bad lang!", root) == false, "invalid language refused")
  check(vim.fn.filereadable(root .. "/vscode/bad lang!.json") == 0, "no file created")
  check(not registered("bad lang!"), "nothing registered")
elseif scenario == "edit-existing-unregistered" then
  vim.fn.writefile({ '{"manual":{}}' }, root .. "/vscode/manual.json")
  check(M.edit("manual", root) == true, "edit returns true")
  check(vim.fn.readfile(root .. "/vscode/manual.json")[1] == '{"manual":{}}', "existing content preserved")
  check(registered("manual"), "existing file got registered")
elseif scenario == "ensure-all" then
  vim.fn.writefile({ '{"ext":{}}' }, root .. "/vscode/ext.json")
  local added = M.ensure_all_registered(root)
  check(added == 1, "one new file registered, got " .. added)
  check(registered("ext"), "external file registered")
  check(M.ensure_all_registered(root) == 0, "second pass adds nothing")
else
  print("FAIL unknown scenario " .. scenario)
  fails = fails + 1
end
print(fails == 0 and "SCENARIO-OK" or "SCENARIO-FAIL")
os.exit(fails == 0 and 0 or 1)
`;

function run(root: string, scenario: string) {
  const runner = join(root, "runner.lua");
  writeFileSync(runner, RUNNER);
  const r = Bun.spawnSync([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
    env: {
      ...process.env,
      MOD: MODULE_LUA,
      ROOT: root.endsWith("snippets") ? root : join(root, "snippets"),
      SCENARIO: scenario,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describeNvim("snippet_edit.lua registration contract", () => {
  test("edit registers a new language before creating the file", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "edit-new");
      expect(r.err).toBe("");
      expect(r.out).toContain("SCENARIO-OK");
      // package.json now covers zig — snippet-sync verify agrees there is no drift.
      const pkg = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      expect(pkg.contributes.snippets).toContainEqual({ language: "zig", path: "./vscode/zig.json" });
    });
  });

  test("unregistrable manifest refuses before any file or registration change", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "edit-badmanifest");
      expect(r.out).toContain("SCENARIO-OK");
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("writefile -1 refuses before creation and preserves the manifest byte-for-byte", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "writefail-rc");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("writefile exception refuses before creation and preserves the manifest", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "writefail-throw");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("mid-commit rename failure restores the original manifest", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "commitfail");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("ensure_all_registered notifies when registration cannot be written", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "ensure-all-failnotify");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("snippet file write failure leaves no partial file", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "snippet-writefail");
      expect(r.out).toContain("SCENARIO-OK");
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("invalid language is refused before file creation", () => {
    withTemp((root) => {
      makeRoot(root);
      const r = run(join(root, "snippets"), "edit-badlang");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("editing an existing unregistered file completes its registration", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "edit-existing-unregistered");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("ensure_all_registered covers files that appeared by other paths", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "ensure-all");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });
});

// End-to-end proof with the real LuaSnip from_vscode loader: an
// unregistered snippet file is invisible, and the same file becomes
// loadable once :SnippetEdit's registration lands in the manifest — the
// exact :SnippetEdit -> :SnippetReload path with no deploy command.
const describeLoader = NVIM && existsSync(LAZYSNIP) ? describe : describe.skip;

describeLoader("from_vscode loader sees registered snippets only", () => {
  const LOADER = `
vim.opt.rtp:append(os.getenv("LAZYSNIP"))
local ls = require("luasnip")
ls.setup({})
require("luasnip.loaders.from_vscode").load({ paths = { os.getenv("ROOT") } })
local snips = ls.get_snippets("zig") or {}
local n = 0
for _ in pairs(snips) do n = n + 1 end
print("zig-snippet-count=" .. n)
os.exit(0)
`;

  function loadZig(root: string) {
    const runner = join(root, "loader.lua");
    writeFileSync(runner, LOADER);
    const r = Bun.spawnSync([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
      env: { ...process.env, ROOT: root, LAZYSNIP },
      stdout: "pipe",
      stderr: "pipe",
    });
    return r.stdout.toString();
  }

  test("unregistered zig.json is invisible; after edit it loads", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      // The audit's counterexample: a :SnippetEdit-created file with no
      // manifest entry — the old candidate left exactly this behind.
      writeFileSync(join(snippets, "vscode", "zig.json"), '{"zt":{"prefix":"zt","body":["x"],"description":"t"}}\n');
      expect(loadZig(snippets)).toContain("zig-snippet-count=0");

      // The fixed :SnippetEdit path registers first, then the file is
      // visible to the loader — no separate deploy command involved.
      const edit = run(snippets, "edit-new");
      expect(edit.out).toContain("SCENARIO-OK");
      // edit-new created zig.json as "{}" — restore the real snippet body.
      writeFileSync(join(snippets, "vscode", "zig.json"), '{"zt":{"prefix":"zt","body":["x"],"description":"t"}}\n');
      expect(loadZig(snippets)).toContain("zig-snippet-count=1");
    });
  });
});
