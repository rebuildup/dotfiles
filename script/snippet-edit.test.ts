#!/usr/bin/env bun
/**
 * Contract tests for :SnippetEdit / :SnippetReload under the dotfiles#360
 * final contract: there is no manifest and no Python. snippet_edit.lua
 * opens the canonical home/snippets/vscode/<lang>.json in a normal edit
 * buffer (an absent file becomes an unsaved empty-object buffer that only
 * :write persists); snippets.lua enumerates the directory read-only and
 * registers through LuaSnip's public API with session-scoped keys.
 *
 * Everything runs against throwaway directories through
 * `nvim --headless -u NONE -l` with DOTFILES_SNIPPETS_DIR pointing at the
 * fixture; the real HOME, repo, and deployment are never touched. Loader
 * scenarios additionally need a real LuaSnip checkout (skipped without
 * one). Snippet-edit scenarios are skipped when nvim is not on PATH.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(realpathSync(import.meta.path)));
const EDIT_LUA = join(REPO, "home", "vimfiles", "nvim", "lua", "dotfiles", "snippet_edit.lua");
const SNIP_LUA = join(REPO, "home", "vimfiles", "nvim", "lua", "dotfiles", "snippets.lua");
const NVIM = Bun.which("nvim");
// LuaSnip lives under Neovim's data directory, which differs per OS:
// %LOCALAPPDATA%\nvim-data\lazy on Windows, ~/.local/share/nvim/lazy on
// Linux, ~/Library/Application Support/nvim/lazy on macOS. LUASNIP_DIR
// overrides for nonstandard installs.
const LAZYSNIP =
  process.env.LUASNIP_DIR ??
  [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "nvim-data", "lazy", "LuaSnip"),
    join(homedir(), ".local", "share", "nvim", "lazy", "LuaSnip"),
    join(homedir(), "Library", "Application Support", "nvim", "lazy", "LuaSnip"),
  ].find((p): p is string => typeof p === "string" && existsSync(p));

const describeNvim = NVIM && existsSync(EDIT_LUA) ? describe : describe.skip;
const describeLoader = NVIM && existsSync(SNIP_LUA) && LAZYSNIP !== undefined && existsSync(LAZYSNIP) ? describe : describe.skip;

function withTemp(fn: (root: string) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "snippet-edit-")));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Fixture canonical snippet directory: <root>/vscode/*.json. */
function makeVscode(root: string) {
  const vscode = join(root, "vscode");
  mkdirSync(vscode, { recursive: true });
  writeFileSync(join(vscode, "rust.json"), '{"rustfn":{"prefix":"rustfn","body":["fn main() {","\\t$0","}"],"description":"test fn"}}\n');
  writeFileSync(join(vscode, "cpp.json"), '{"cppinc":{"prefix":"cppinc","body":["#include <$1>"],"description":"inc"}}\n');
  writeFileSync(join(vscode, "typescript.json"), '{"tsfn":{"prefix":"tsfn","body":["const x = 1;"],"description":"ts"}}\n');
  return vscode;
}

const RUNNER = `
local edit = dofile(os.getenv("EDITMOD"))
local notices = {}
vim.notify = function(msg, lvl)
  table.insert(notices, tostring(msg))
end
local scenario = os.getenv("SCENARIO")
local fails = 0
local function check(cond, label)
  if cond then print("ok   " .. label) else print("FAIL " .. label) fails = fails + 1 end
end
local function notified(pat)
  for _, n in ipairs(notices) do if n:match(pat) then return true end end
  return false
end
local dir = os.getenv("SNIPDIR")
local function path(lang) return dir .. "/" .. lang .. ".json" end

if scenario == "edit-new" then
  check(edit.edit("zig") == true, "edit returns true")
  check(vim.fn.filereadable(path("zig")) == 0, "no file created before :write")
  local buf = vim.api.nvim_get_current_buf()
  check(vim.api.nvim_buf_get_name(buf):gsub("\\\\", "/"):match("zig%.json$") ~= nil, "buffer is named for zig.json")
  check(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\\n") == "{}", "buffer holds an empty JSON object")
  check(vim.bo[buf].filetype == "json", "buffer filetype is json")
  -- Abandoning the buffer without :write must leave the disk untouched.
  vim.cmd("bwipeout!")
  check(vim.fn.filereadable(path("zig")) == 0, "no file after abandoning the buffer")
elseif scenario == "edit-write" then
  check(edit.edit("zig") == true, "edit returns true")
  vim.api.nvim_buf_set_lines(0, 0, -1, false, { '{"zt":{"prefix":"zt","body":["x"],"description":"t"}}' })
  vim.cmd("silent write")
  check(vim.fn.filereadable(path("zig")) == 1, "file created by standard :write")
  check(vim.fn.readfile(path("zig"))[1]:match('"zt"') ~= nil, "written content is the user's")
elseif scenario == "edit-existing" then
  check(edit.edit("rust") == true, "edit returns true")
  local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
  check(lines[1]:match('"rustfn"') ~= nil, "existing file content loaded")
  check(vim.fn.filereadable(path("rust")) == 1, "existing file still on disk")
elseif scenario == "edit-badlang" then
  check(edit.edit("bad lang!") == false, "invalid language refused")
  check(edit.edit("../escape") == false, "path traversal refused")
  check(edit.edit("") == false, "empty language refused")
  check(notified("invalid language"), "reason notified: " .. table.concat(notices, "|"))
  check(vim.fn.filereadable(path("bad lang!")) == 0, "no file created")
elseif scenario == "edit-dir" then
  vim.fn.mkdir(path("dlang"), "p")
  check(edit.edit("dlang") == false, "directory at target refused")
  check(notified("not a regular file"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "edit-nodir" then
  vim.env.DOTFILES_SNIPPETS_DIR = dir .. "/missing"
  check(edit.edit("zig") == false, "missing snippet directory refused")
  check(notified("not found"), "reason notified: " .. table.concat(notices, "|"))
else
  print("FAIL unknown scenario " .. scenario)
  fails = fails + 1
end
print(fails == 0 and "SCENARIO-OK" or "SCENARIO-FAIL")
os.exit(fails == 0 and 0 or 1)
`;

function runEdit(vscode: string, scenario: string, extraEnv: Record<string, string> = {}) {
  const root = dirname(vscode);
  const runner = join(root, "runner.lua");
  writeFileSync(runner, RUNNER);
  const r = Bun.spawnSync([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
    env: {
      ...process.env,
      EDITMOD: EDIT_LUA,
      SNIPDIR: vscode,
      DOTFILES_SNIPPETS_DIR: vscode,
      SCENARIO: scenario,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function expectOk(r: { out: string; err: string }) {
  // nvim --headless -l may emit blank lines on stderr around :write; only
  // real diagnostics fail the scenario.
  expect(r.err.trim()).toBe("");
  expect(r.out).toContain("SCENARIO-OK");
}

describeNvim("snippet_edit.lua edit-buffer contract", () => {
  test("absent language opens an unsaved empty-object buffer; :write is the only save", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      expectOk(runEdit(vscode, "edit-new"));
      expect(existsSync(join(vscode, "zig.json"))).toBe(false);
    });
  });

  test("standard :write persists exactly the user's content", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      expectOk(runEdit(vscode, "edit-write"));
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toContain('"zt"');
    });
  });

  test("existing canonical file opens in place, bytes untouched", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      const before = readFileSync(join(vscode, "rust.json"));
      expectOk(runEdit(vscode, "edit-existing"));
      expect(readFileSync(join(vscode, "rust.json"))).toEqual(before);
    });
  });

  test("invalid language names are refused before anything changes", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      expectOk(runEdit(vscode, "edit-badlang"));
    });
  });

  test("a directory at the canonical path is refused", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      expectOk(runEdit(vscode, "edit-dir"));
    });
  });

  test("a missing snippet directory is refused with the reason", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      expectOk(runEdit(vscode, "edit-nodir"));
    });
  });
});

// End-to-end proof with the real LuaSnip: snippets.lua enumerates the
// canonical directory, registers per-stem filetypes plus the static
// aliases, replaces on reload, drops deleted files, duplicates nothing,
// and reports invalid JSON without touching disk.
const LOADER = `
vim.opt.rtp:append(os.getenv("LAZYSNIP"))
local ls = require("luasnip")
ls.setup({})
local S = dofile(os.getenv("SNIPMOD"))
local notices = {}
vim.notify = function(msg, lvl) table.insert(notices, tostring(msg)) end
local dir = os.getenv("SNIPDIR")
local fails = 0
local function check(cond, label)
  if cond then print("ok   " .. label) else print("FAIL " .. label) fails = fails + 1 end
end
local function count(ft)
  local n = 0
  for _ in pairs(ls.get_snippets(ft) or {}) do n = n + 1 end
  return n
end
local function notified(pat)
  for _, n in ipairs(notices) do if n:match(pat) then return true end end
  return false
end
local scenario = os.getenv("SCENARIO")

if scenario == "load" then
  S.load()
  check(count("rust") == 1, "rust.json loads under rust")
  check(count("cpp") == 1, "cpp.json loads under cpp")
  check(count("c") == 1, "cpp.json alias loads under c")
  check(count("typescript") == 1, "typescript.json loads under typescript")
  check(count("typescriptreact") == 1, "typescript alias loads under typescriptreact")
  check(count("zig") == 0, "absent language has no snippets")
  -- Real expansion through LuaSnip's engine, not just registration.
  vim.cmd("enew!")
  vim.bo.filetype = "rust"
  ls.snip_expand(ls.get_snippets("rust")[1])
  local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
  check(lines[1] == "fn main() {", "snippet body expands: " .. vim.inspect(lines))
elseif scenario == "reload" then
  S.load()
  check(count("rust") == 1, "initial load")
  -- A file appearing by any path (GUI editor, git pull) loads on reload.
  local f = assert(io.open(dir .. "/zig.json", "w"))
  f:write('{"zt":{"prefix":"zt","body":["zig!"],"description":"z"}}\\n')
  f:close()
  S.reload()
  check(count("zig") == 1, "new file loads after reload")
  S.reload()
  check(count("zig") == 1, "repeated reload does not duplicate")
  check(count("rust") == 1, "other filetypes untouched by reload")
  os.remove(dir .. "/zig.json")
  S.reload()
  check(count("zig") == 0, "deleted file's snippets are removed")
  check(count("rust") == 1, "surviving filetype still intact")
elseif scenario == "invalid" then
  S.load()
  check(count("rust") == 1, "valid file still loads")
  local f = assert(io.open(dir .. "/bad.json", "w"))
  f:write("this is not json {{{\\n")
  f:close()
  S.reload()
  check(count("bad") == 0, "invalid file contributes no snippets")
  check(notified("bad%.json"), "invalid path notified: " .. table.concat(notices, "|"))
  check(count("rust") == 1, "other snippets survive the invalid file")
  -- A directory named *.json matches the glob but cannot be read; it
  -- must be reported without aborting every other file's load.
  vim.fn.mkdir(dir .. "/dirbad.json", "p")
  S.reload()
  check(count("rust") == 1, "unreadable entry does not abort other files")
  check(notified("dirbad"), "unreadable path notified: " .. table.concat(notices, "|"))
elseif scenario == "real" then
  -- Read-only proof against the repository's actual canonical directory:
  -- every tracked file loads under its stem filetype, the static aliases
  -- resolve, and a real expansion works.
  S.load()
  local aliases = { typescript = "typescriptreact", javascript = "javascriptreact", cpp = "c" }
  local stems = {}
  for _, p in ipairs(vim.fn.glob(dir .. "/*.json", false, true)) do
    local stem = vim.fn.fnamemodify(p, ":t:r")
    stems[#stems + 1] = stem
    check(count(stem) >= 1, "real file loads under stem: " .. stem)
    local alias = aliases[stem]
    if alias then check(count(alias) >= 1, "alias resolves: " .. stem .. " -> " .. alias) end
  end
  check(#stems >= 7, "all canonical files enumerated: " .. #stems)
  vim.cmd("enew!")
  vim.bo.filetype = "rust"
  ls.snip_expand(ls.get_snippets("rust")[1])
  local expanded = vim.api.nvim_buf_get_lines(0, 0, -1, false)
  check(expanded[1] ~= nil and expanded[1] ~= "", "real rust snippet expands: " .. vim.inspect(expanded[1]))
elseif scenario == "e2e" then
  -- Full user path: :SnippetEdit opens a new language, standard :write
  -- persists it, and :SnippetReload makes it expandable — no manifest,
  -- no registration step.
  local edit = dofile(os.getenv("EDITMOD"))
  check(edit.edit("zig") == true, "SnippetEdit opens absent language")
  vim.api.nvim_buf_set_lines(0, 0, -1, false, { '{"zt":{"prefix":"zt","body":["zig!"],"description":"z"}}' })
  vim.cmd("silent write")
  S.load()
  check(count("zig") == 1, "saved file loads")
  vim.cmd("enew!")
  vim.bo.filetype = "zig"
  ls.snip_expand(ls.get_snippets("zig")[1])
  check(vim.api.nvim_buf_get_lines(0, 0, 1, false)[1] == "zig!", "new language snippet expands")
elseif scenario == "friendly" then
  -- friendly-snippets loads through from_vscode.load's package.json
  -- manifest path — the same call init.lua makes. Our keyed session
  -- replacements must neither remove nor duplicate it.
  require("luasnip.loaders.from_vscode").load({ paths = { os.getenv("FBDIR") } })
  local before = count("rust")
  check(before == 1, "friendly-snippets snippet registered")
  S.load()
  check(count("rust") == before + 1, "ours adds without touching friendly: " .. count("rust"))
  S.reload()
  S.reload()
  check(count("rust") == before + 1, "friendly survives our reloads: " .. count("rust"))
else
  print("FAIL unknown scenario " .. scenario)
  fails = fails + 1
end
print(fails == 0 and "SCENARIO-OK" or "SCENARIO-FAIL")
os.exit(fails == 0 and 0 or 1)
`;

function runLoader(vscode: string, scenario: string, extraEnv: Record<string, string> = {}) {
  const root = dirname(vscode);
  const runner = join(root, "loader.lua");
  writeFileSync(runner, LOADER);
  const r = Bun.spawnSync([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
    env: {
      ...process.env,
      SNIPMOD: SNIP_LUA,
      EDITMOD: EDIT_LUA,
      LAZYSNIP: LAZYSNIP ?? "",
      SNIPDIR: vscode,
      DOTFILES_SNIPPETS_DIR: vscode,
      SCENARIO: scenario,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describeLoader("snippets.lua canonical-directory loader", () => {
  test("loads stems plus static aliases and expands a real snippet", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      const r = runLoader(vscode, "load");
      expect(r.err).toBe("");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("reload adds, replaces without duplicates, and removes deleted files", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      const r = runLoader(vscode, "reload");
      expect(r.err).toBe("");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("invalid JSON is notified by path and never touches disk or other snippets", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      const r = runLoader(vscode, "invalid");
      expect(r.err).toBe("");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(vscode, "bad.json"), "utf8")).toContain("not json");
    });
  });

  test("the real canonical directory loads every file, aliases, and expands", () => {
    // Read-only: the loader only enumerates; nothing in home/snippets/vscode
    // may change. Point SNIPDIR at the repository payload itself.
    const real = join(REPO, "home", "snippets", "vscode");
    const before = new Map(
      readdirSync(real).map((f) => [f, readFileSync(join(real, f))]),
    );
    const runner = join(tmpdir(), `loader-real-${process.pid}.lua`);
    writeFileSync(runner, LOADER);
    try {
      const r = Bun.spawnSync([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
        env: {
          ...process.env,
          SNIPMOD: SNIP_LUA,
          LAZYSNIP: LAZYSNIP ?? "",
          SNIPDIR: real,
          DOTFILES_SNIPPETS_DIR: real,
          SCENARIO: "real",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      // nvim --headless -l may emit blank lines on stderr; only real
      // diagnostics fail (same tolerance as expectOk).
      expect(r.stderr.toString().trim()).toBe("");
      expect(r.stdout.toString()).toContain("SCENARIO-OK");
    } finally {
      rmSync(runner, { force: true });
    }
    for (const [f, bytes] of before) {
      expect(readFileSync(join(real, f))).toEqual(bytes);
    }
    expect(readdirSync(real).sort()).toEqual([...before.keys()].sort());
  });

  test(":SnippetEdit -> :write -> reload expands a brand-new language", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      const r = runLoader(vscode, "e2e");
      expect(r.err.trim()).toBe("");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(vscode, "zig.json"), "utf8")).toContain('"zt"');
    });
  });

  test("friendly-snippets (from_vscode.load) coexists across our reloads", () => {
    withTemp((root) => {
      const vscode = makeVscode(root);
      // Mimic the friendly-snippets layout init.lua loads: a package.json
      // manifest plus per-language files under its own root.
      const fb = join(root, "friendly");
      mkdirSync(join(fb, "snippets"), { recursive: true });
      writeFileSync(
        join(fb, "package.json"),
        '{"contributes":{"snippets":[{"language":"rust","path":"snippets/rust.json"}]}}\n',
      );
      writeFileSync(
        join(fb, "snippets", "rust.json"),
        '{"ffn":{"prefix":"ffn","body":["friendly!"],"description":"f"}}\n',
      );
      const r = runLoader(vscode, "friendly", { FBDIR: fb });
      expect(r.err).toBe("");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });
});
