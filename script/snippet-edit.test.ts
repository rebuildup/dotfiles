#!/usr/bin/env bun
/**
 * Contract tests for :SnippetEdit / :SnippetReload (dotfiles#360 re-audit
 * rounds 6-7): script/snippet-sync.py is the SINGLE updater of
 * home/snippets/package.json and the vscode/ files — snippet_edit.lua is
 * a thin adapter that resolves Python + the script and invokes the normal
 * command. The edit transaction (register + create under the OS-level
 * manifest lock, rolled back together) and every failure-injection case
 * are exercised end-to-end through the real adapter in headless nvim.
 *
 * Everything runs against throwaway directories through
 * `nvim --headless -u NONE -l` with SNIPPET_SYNC_SOURCE pointing at the
 * fixture; the real HOME, repo manifest, and deployment are never
 * touched. Skipped when nvim is not on PATH.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(realpathSync(import.meta.path)));
const MODULE_LUA = join(REPO, "home", "vimfiles", "nvim", "lua", "dotfiles", "snippet_edit.lua");
const SYNC_PY = join(REPO, "script", "snippet-sync.py");
const NVIM = Bun.which("nvim");
const LAZYSNIP = join(process.env.LOCALAPPDATA ?? "", "nvim-data", "lazy", "LuaSnip");
const PYTHON = Bun.which("python3") ?? Bun.which("python");

const describeNvim = NVIM && PYTHON && existsSync(MODULE_LUA) && existsSync(SYNC_PY) ? describe : describe.skip;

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
local warns = 0
vim.notify = function(msg, lvl)
  table.insert(notices, tostring(msg))
  if lvl == vim.log.levels.WARN then warns = warns + 1 end
end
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
local function manifest_bytes()
  local f = assert(io.open(root .. "/package.json", "rb"))
  local d = f:read("*a")
  f:close()
  return d
end
local function leftovers()
  local bad = {}
  for _, f in ipairs(vim.fn.glob(root .. "/package.json.*", false, true)) do
    local n = vim.fn.fnamemodify(f, ":t")
    -- package.json.lock persists by design (OS-level lock); temp,
    -- backup and restore siblings must never survive a transaction.
    if not n:match("%.lock$") then bad[#bad + 1] = n end
  end
  return table.concat(bad, ",")
end
local function notified(pat)
  for _, n in ipairs(notices) do if n:match(pat) then return true end end
  return false
end

if scenario == "edit-new" or scenario == "edit-only" then
  check(M.edit("zig") == true, "edit returns true")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 1, "zig.json created")
  check(table.concat(vim.fn.readfile(root .. "/vscode/zig.json"), "") == "{}", "snippet body is the empty template")
  check(registered("zig"), "zig registered in manifest")
  check(leftovers() == "", "no temp/backup leftovers: " .. leftovers())
  M.edit("zig")
  local n = 0
  for _, e in ipairs(pkg().contributes.snippets) do
    if e.path == "./vscode/zig.json" then n = n + 1 end
  end
  check(n == 1, "second edit does not duplicate the entry")
elseif scenario == "edit-badmanifest" then
  vim.fn.writefile({ "this is not json {{{" }, root .. "/package.json")
  local before = vim.fn.readfile(root .. "/package.json")
  check(M.edit("zig") == false, "edit refused")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no file created on refusal")
  check(table.concat(vim.fn.readfile(root .. "/package.json"), "\\n") == table.concat(before, "\\n"), "manifest untouched")
  check(notified("manifest"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "edit-badlang" then
  check(M.edit("bad lang!") == false, "invalid language refused")
  check(vim.fn.filereadable(root .. "/vscode/bad lang!.json") == 0, "no file created")
  check(notified("invalid language"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "edit-existing-unregistered" then
  vim.fn.writefile({ '{"manual":{}}' }, root .. "/vscode/manual.json")
  check(M.edit("manual") == true, "edit returns true")
  check(vim.fn.readfile(root .. "/vscode/manual.json")[1] == '{"manual":{}}', "existing content preserved")
  check(registered("manual"), "existing file got registered")
elseif scenario == "ensure-all" then
  vim.fn.writefile({ '{"ext":{}}' }, root .. "/vscode/ext.json")
  local added = M.ensure_all_registered()
  check(added == 1, "one new file registered, got " .. added)
  check(registered("ext"), "external file registered")
  check(M.ensure_all_registered() == 0, "second pass adds nothing")
elseif scenario == "ensure-all-failnotify" then
  vim.fn.writefile({ '{"ext":{}}' }, root .. "/vscode/ext.json")
  local before = manifest_bytes()
  check(M.ensure_all_registered() == 0, "nothing registered on write failure")
  check(not registered("ext"), "ext not registered")
  check(manifest_bytes() == before, "manifest byte-identical after failure")
  check(warns > 0 and notified("manifest"), "WARN reason notified: " .. table.concat(notices, "|"))
elseif scenario == "commitfail" or scenario == "writefail" or scenario == "partial" then
  -- Failure injection lives in snippet-sync.py (SNIPPET_SYNC_TEST_* env):
  -- the whole edit transaction must roll back — manifest byte-identical,
  -- no snippet file, no dangling registration, reason notified.
  local before = manifest_bytes()
  check(M.edit("zig") == false, "edit refused on injected failure")
  check(manifest_bytes() == before, "manifest byte-identical after failure")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no snippet file left")
  check(not registered("zig"), "no dangling registration left")
  check(notified("snippet"), "reason notified: " .. table.concat(notices, "|"))
  check(leftovers() == "", "no temp/backup leftovers: " .. leftovers())
elseif scenario == "nopython" then
  check(M.edit("zig") == false, "edit refused without Python")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no file created")
  check(manifest_bytes() ~= "", "manifest untouched")
  check(notified("Python"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "noscript" then
  check(M.edit("zig") == false, "edit refused without the sync script")
  check(vim.fn.filereadable(root .. "/vscode/zig.json") == 0, "no file created")
  check(notified("not readable"), "reason notified: " .. table.concat(notices, "|"))
elseif scenario == "e2e-zig" then
  -- zig.json already exists with real snippet content (written by the
  -- test): edit must register it WITHOUT touching the body.
  check(M.edit("zig") == true, "edit returns true")
  check(registered("zig"), "zig registered")
  check(vim.fn.readfile(root .. "/vscode/zig.json")[1]:match('"zt"') ~= nil, "snippet body preserved")
else
  print("FAIL unknown scenario " .. scenario)
  fails = fails + 1
end
print(fails == 0 and "SCENARIO-OK" or "SCENARIO-FAIL")
os.exit(fails == 0 and 0 or 1)
`;

function run(root: string, scenario: string, extraEnv: Record<string, string> = {}) {
  const runner = join(root, "runner.lua");
  writeFileSync(runner, RUNNER);
  const snippets = root.endsWith("snippets") ? root : join(root, "snippets");
  const env: Record<string, string> = {
    ...process.env,
    MOD: MODULE_LUA,
    ROOT: snippets,
    SCENARIO: scenario,
    // The adapter's only payload selector: the fixture's vscode dir.
    SNIPPET_SYNC_SOURCE: join(snippets, "vscode"),
  };
  // SNIPPET_SYNC_SCRIPT is deliberately unset unless a scenario overrides
  // it: the adapter must find the script through module-path derivation
  // (the real deployment path).
  delete env.SNIPPET_SYNC_SCRIPT;
  Object.assign(env, extraEnv);
  const r = Bun.spawnSync([NVIM!, "--headless", "-u", "NONE", "-l", runner], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function expectScenarioOk(r: { out: string; err: string }) {
  expect(r.err).toBe("");
  expect(r.out).toContain("SCENARIO-OK");
}

describeNvim("snippet_edit.lua adapter contract", () => {
  test("edit registers a new language and creates the file via snippet-sync.py", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "edit-new");
      expectScenarioOk(r);
      const pkg = JSON.parse(readFileSync(join(snippets, "package.json"), "utf8"));
      expect(pkg.contributes.snippets).toContainEqual({ language: "zig", path: "./vscode/zig.json" });
    });
  });

  test("unregistrable manifest refuses before any file or registration change", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "edit-badmanifest");
      expectScenarioOk(r);
      // The scenario corrupts the manifest itself; the contract is that
      // edit leaves those exact bytes alone and creates nothing.
      expect(readFileSync(join(snippets, "package.json"), "utf8")).toBe("this is not json {{{\n");
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("manifest commit failure rolls back byte-identical, no leftovers", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "commitfail", { SNIPPET_SYNC_TEST_MANIFEST_COMMIT_FAIL: "1" });
      expectScenarioOk(r);
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("snippet write failure rolls back the registration — no dangling entry", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "writefail", { SNIPPET_SYNC_TEST_SNIPPET_WRITE_FAIL: "1" });
      expectScenarioOk(r);
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("partial snippet write is cleaned up and the registration rolled back", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "partial", { SNIPPET_SYNC_TEST_SNIPPET_PARTIAL: "1" });
      expectScenarioOk(r);
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("missing Python refuses before any change, with the reason", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      // No interpreter on PATH and no override: the adapter must refuse
      // before snippet-sync.py can touch anything.
      const r = run(snippets, "nopython", { PATH: join(root, "empty-path"), SNIPPET_SYNC_PYTHON: "" });
      expectScenarioOk(r);
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("missing sync script refuses before any change, with the reason", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const manifest = readFileSync(join(snippets, "package.json"));
      const r = run(snippets, "noscript", { SNIPPET_SYNC_SCRIPT: join(root, "no-such-script.py") });
      expectScenarioOk(r);
      expect(readFileSync(join(snippets, "package.json"))).toEqual(manifest);
      expect(existsSync(join(snippets, "vscode", "zig.json"))).toBe(false);
    });
  });

  test("ensure_all_registered covers files that appeared by other paths", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "ensure-all");
      expectScenarioOk(r);
    });
  });

  test("ensure_all_registered notifies WARN when registration cannot be written", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "ensure-all-failnotify", { SNIPPET_SYNC_TEST_MANIFEST_COMMIT_FAIL: "1" });
      expectScenarioOk(r);
    });
  });

  test("invalid language is refused before file creation", () => {
    withTemp((root) => {
      makeRoot(root);
      const r = run(join(root, "snippets"), "edit-badlang");
      expectScenarioOk(r);
    });
  });

  test("editing an existing unregistered file completes its registration", () => {
    withTemp((root) => {
      const snippets = makeRoot(root);
      const r = run(snippets, "edit-existing-unregistered");
      expectScenarioOk(r);
    });
  });
});

// End-to-end proof with the real LuaSnip from_vscode loader: an
// unregistered snippet file is invisible, and the same file becomes
// loadable once :SnippetEdit's registration lands in the manifest — the
// exact :SnippetEdit -> :SnippetReload path with no deploy command.
const describeLoader = NVIM && PYTHON && existsSync(LAZYSNIP) ? describe : describe.skip;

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

      // The fixed :SnippetEdit path registers the existing file without
      // touching its body — no separate deploy command involved.
      const r = run(snippets, "e2e-zig");
      expectScenarioOk(r);
      expect(loadZig(snippets)).toContain("zig-snippet-count=1");
    });
  });
});
