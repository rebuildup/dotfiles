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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

local function rawbytes(p)
  local f = assert(io.open(p, "rb"))
  local d = f:read("*a")
  f:close()
  return d
end
local function manifest_bytes()
  return rawbytes(root .. "/package.json")
end
local function leftovers()
  return vim.fn.glob(root .. "/package.json.*")
end

if scenario == "edit-new" then
  check(M.edit("zig", root) == true, "edit returns true")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 1, "zig.json created")
  check(registered("zig"), "zig registered in manifest")
  check(leftovers() == "", "no temp/backup/lock leftovers: " .. leftovers())
  M.edit("zig", root)
  local n = 0
  for _, e in ipairs(pkg().contributes.snippets) do
    if e.path == "./vscode/zig.json" then n = n + 1 end
  end
  check(n == 1, "second edit does not duplicate the entry")
elseif scenario == "edit-only" then
  check(M.edit("zig", root) == true, "edit returns true")
  check(registered("zig"), "zig registered")
elseif scenario == "iofail-open" or scenario == "iofail-throw" then
  -- Failure injection: every manifest write fails at open or throws.
  -- The manifest must stay byte-identical, no snippet file may appear,
  -- and a reason must be notified — a false "added" is the audited bug.
  local orig_open = io.open
  if scenario == "iofail-open" then
    io.open = function(p, m)
      if m == "wb" and tostring(p):match("package%.json") then return nil, "denied" end
      return orig_open(p, m)
    end
  else
    io.open = function(p, m)
      if m == "wb" and tostring(p):match("package%.json") then error("simulated disk full") end
      return orig_open(p, m)
    end
  end
  local before = manifest_bytes()
  check(M.edit("zig", root) == false, "edit refused on write failure")
  io.open = orig_open
  check(manifest_bytes() == before, "manifest byte-identical after failure")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file created")
  check(not registered("zig"), "nothing registered")
  check(#notices > 0 and notices[1]:match("package%.json"), "reason notified: " .. table.concat(notices, "|"))
  check(leftovers() == "", "no temp/backup/lock leftovers: " .. leftovers())
elseif scenario == "commitfail" then
  -- Failure injection at the atomic commit rename: the original
  -- manifest was never touched, so it must remain byte-identical.
  local orig_rename = vim.uv.fs_rename
  vim.uv.fs_rename = function(src, dst)
    if tostring(src):match("%.tmp%-") then return nil, "simulated commit failure" end
    return orig_rename(src, dst)
  end
  local before = manifest_bytes()
  check(M.edit("zig", root) == false, "edit refused on commit failure")
  vim.uv.fs_rename = orig_rename
  check(manifest_bytes() == before, "manifest byte-identical after commit failure")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file created")
  check(not registered("zig"), "nothing registered")
  check(#notices > 0 and notices[1]:match("commit rename failed"), "reason notified: " .. table.concat(notices, "|"))
  check(leftovers() == "", "no temp/backup/lock leftovers: " .. leftovers())
elseif scenario == "restorefail" then
  -- S5a: the commit lands but the committed bytes read back wrong AND
  -- the restore also cannot be verified. The original bytes must be
  -- preserved at the reported .bak path and the failure must name it.
  local orig_rename = vim.uv.fs_rename
  local orig_open = io.open
  local pkgpath = root .. "/package.json"
  local lie = false
  vim.uv.fs_rename = function(src, dst)
    local r = orig_rename(src, dst)
    if r and tostring(src):match("%.tmp%-") and tostring(dst) == pkgpath then lie = true end
    return r
  end
  io.open = function(p, m)
    if lie and m == "rb" and tostring(p) == pkgpath then
      return { read = function() return "GARBAGE" end, close = function() return true end }
    end
    return orig_open(p, m)
  end
  local before = manifest_bytes()
  check(M.edit("zig", root) == false, "edit refused on unverifiable commit")
  vim.uv.fs_rename = orig_rename
  io.open = orig_open
  local msg = table.concat(notices, "|")
  check(msg:match("preserved at"), "preserved location reported: " .. msg)
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file created")
  -- The .bak sibling still holds the original bytes.
  local bak = vim.fn.glob(root .. "/package.json.bak-*")
  check(bak ~= "", "backup file still present")
  if bak ~= "" then
    check(rawbytes(bak) == before, "backup holds original bytes")
  end
  check(leftovers():match("%.lock$") == nil, "lock released: " .. leftovers())
elseif scenario == "lock-refuse" then
  -- A live lock held by another writer must refuse, not overwrite.
  local lock = root .. "/package.json.lock"
  local lf = assert(io.open(lock, "w")); lf:write("other\\n"); lf:close()
  local before = manifest_bytes()
  check(M.edit("zig", root) == false, "edit refused while locked")
  check(manifest_bytes() == before, "manifest untouched while locked")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file created")
  check(#notices > 0 and notices[1]:match("locked"), "lock reason notified: " .. table.concat(notices, "|"))
  os.remove(lock)
  check(M.edit("zig", root) == true, "edit succeeds after lock release")
  check(registered("zig"), "zig registered after release")
elseif scenario == "stale-lock" then
  -- A lock older than the stale threshold is abandoned work, not a
  -- live writer: it is broken and the edit proceeds.
  local lock = root .. "/package.json.lock"
  local lf = assert(io.open(lock, "w")); lf:write("dead\\n"); lf:close()
  vim.uv.fs_utime(lock, 1, os.time() - 120)
  check(M.edit("zig", root) == true, "edit proceeds past stale lock")
  check(registered("zig"), "zig registered")
elseif scenario == "ensure-all-failnotify" then
  vim.fn.writefile({ '{"ext":{}}' }, root .. "/vscode/ext.json")
  local orig_open = io.open
  io.open = function(p, m)
    if m == "wb" and tostring(p):match("package%.json") then return nil, "denied" end
    return orig_open(p, m)
  end
  check(M.ensure_all_registered(root) == 0, "nothing registered on write failure")
  io.open = orig_open
  check(not registered("ext"), "ext not registered")
  check(manifest_bytes() ~= "", "manifest still readable")
  local found = false
  for _, n in ipairs(notices) do if n:match("cannot register") then found = true end end
  check(found, "failure reason notified: " .. table.concat(notices, "|"))
elseif scenario == "snippet-writefail" then
  -- Registration succeeds but the snippet file write fails: the
  -- registration this call added must be rolled back — no dangling
  -- manifest entry and no partial file may be left behind.
  local orig_open = io.open
  io.open = function(p, m)
    if m == "wb" and tostring(p):match("vscode/zig%.json") then return nil, "denied" end
    return orig_open(p, m)
  end
  local before = manifest_bytes()
  check(M.edit("zig", root) == false, "edit refused when snippet write fails")
  io.open = orig_open
  check(manifest_bytes() == before, "manifest rolled back byte-identical")
  check(not registered("zig"), "no dangling registration left")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no partial snippet file left")
  check(#notices > 0 and notices[1]:match("cannot create"), "reason notified: " .. table.concat(notices, "|"))
  check(leftovers() == "", "no temp/backup/lock leftovers: " .. leftovers())
elseif scenario == "edit-badmanifest" then
  vim.fn.writefile({ "this is not json {{{" }, root .. "/package.json")
  local before = vim.fn.readfile(root .. "/package.json")
  check(M.edit("zig", root) == false, "edit refused")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no file created on refusal")
  check(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n") == table.concat(before, "\\n"), "manifest untouched")
  check(#notices > 0 and notices[1]:match("invalid JSON"), "reason notified: " .. table.concat(notices, "|"))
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

  test("manifest write open failure refuses before creation, manifest byte-identical", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "iofail-open");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("manifest write exception refuses before creation, manifest byte-identical", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "iofail-throw");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("commit rename failure leaves the manifest untouched", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "commitfail");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("unverifiable commit + failed restore reports the preserved backup path", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "restorefail");
      expect(r.out).toContain("SCENARIO-OK");
      // The on-disk manifest was restored to the original bytes; the
      // reported .bak still holds them as the preserved copy.
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      const bak = readdirSync(snippets).find((f) => f.startsWith("package.json.bak-"));
      expect(bak).toBeDefined();
      expect(readFileSync(join(snippets, bak!))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("a live manifest lock refuses instead of risking a lost update", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "lock-refuse");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("a stale manifest lock is broken and the edit proceeds", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "stale-lock");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("concurrent registrations serialize on the lock — no lost update", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "snippet-edit-")));
    try {
      const snippets = makeRoot(root);
      // Writer A holds the manifest lock; writer B (:SnippetEdit zig)
      // must wait, then read the manifest AFTER A's update lands.
      writeFileSync(join(snippets, "package.json.lock"), "other\n");
      const runner = join(root, "runner.lua");
      writeFileSync(runner, RUNNER);
      const proc = Bun.spawn([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
        env: { ...process.env, MOD: MODULE_LUA, ROOT: snippets, SCENARIO: "edit-only" },
        stdout: "pipe",
        stderr: "pipe",
      });
      await Bun.sleep(500);
      // Writer A completes its own registration while B waits.
      const pkg = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      pkg.contributes.snippets.push({ language: "rust", path: "./vscode/rust.json" });
      writeFileSync(join(snippets, "package.json"), JSON.stringify(pkg));
      rmSync(join(snippets, "package.json.lock"));
      const out = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      expect(out).toContain("SCENARIO-OK");
      const after = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      const paths = after.contributes.snippets.map((e: { path: string }) => e.path);
      expect(paths).toContain("./vscode/zig.json");
      expect(paths).toContain("./vscode/rust.json");
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ensure_all_registered notifies when registration cannot be written", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "ensure-all-failnotify");
      expect(r.out).toContain("SCENARIO-OK");
    });
  });

  test("snippet file write failure rolls back the registration — no dangling entry", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "snippet-writefail");
      expect(r.out).toContain("SCENARIO-OK");
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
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
