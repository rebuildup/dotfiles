import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { check, protectedPath } from "./agent-guard.mjs";
import { checkPiEvent } from "./pi.js";

const guardPath = fileURLToPath(new URL("./agent-guard.mjs", import.meta.url));

test("protected Windows paths, WSL mount and home", () => {
  const home = "C:\\Users\\example";
  for (const path of ["C:\\junk.txt", "D:\\some\\file", "/mnt/d/file", "C:\\Users\\example\\junk.txt", "C:\\Users\\example\\Desktop\\file", "C:\\Users\\example\\OneDrive - School\\Desktop\\file"]) {
    assert.equal(protectedPath(path, process.cwd(), home), true, path);
  }
  assert.equal(protectedPath(join(tmpdir(), "scratch.txt"), process.cwd(), home), true);
  assert.equal(protectedPath("C:\\Users\\example\\work\\repo\\src\\file", process.cwd(), home), false);
  if (process.platform === "win32") {
    assert.equal(protectedPath("C:\\Users\\example\\work\\repo\\.tmp\\scratch.txt", process.cwd(), home), false);
  } else {
    for (const path of ["/tmp/scratch.txt", "/private/tmp/scratch.txt", "/var/tmp/scratch.txt"]) {
      assert.equal(protectedPath(path, process.cwd(), home), true, path);
    }
    const macHome = `/Users/${"example"}`;
    assert.equal(protectedPath(`${macHome}/.tmp/scratch.txt`, process.cwd(), macHome), false);
  }
});

test("ordinary source and scratch writes; direct escape and patch targets", () => {
  const scratch = resolve(dirname(fileURLToPath(import.meta.url)), "../..", ".tmp", "runs");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "agent-guard-"));
  try {
    const home = join(root, "home");
    const repo = join(root, "repo");
    const otherRepo = join(root, "other-repo");
    mkdirSync(home);
    mkdirSync(repo);
    mkdirSync(otherRepo);
    mkdirSync(join(home, "Desktop"));
    // Keep fixture roots independent of the surrounding dotfiles worktree repo.
    for (const dir of [home, repo, otherRepo]) execFileSync("git", ["init", "-q", dir], { stdio: "ignore", windowsHide: true });
    assert.equal(check("Write", { file_path: "src/test.ts" }, repo, home), undefined);
    assert.equal(check("write", { filePath: ".tmp/runs/one/test.txt" }, repo, home), undefined);
    assert.ok(check("Edit", { file_path: "../outside" }, repo, home));
    assert.ok(check("apply_patch", { command: "*** Begin Patch\n*** Add File: ../outside\n+x\n*** End Patch" }, repo, home));
    assert.ok(check("Bash", { command: "echo hi > \"D:\\test.txt\"" }, repo, home));
    assert.ok(check("shell", { command: "touch ~/Desktop/file" }, repo, home));
    assert.ok(check("bash", { command: "echo hi > ~/junk.txt" }, repo, home));
    assert.ok(check("file_system.write_file", { path: "../outside" }, repo, home));
    assert.ok(check("file_system.bash", { command: "touch ~/Desktop/file" }, repo, home));
    assert.ok(check("Write", { file_path: "other/file" }, home, home));
    assert.equal(check("bash", { command: "git status" }, repo, home), undefined);
    assert.equal(check("bash", { command: "cat ~/Desktop/file" }, repo, home), undefined);
    // Shell destinations must stay inside the project and avoid OS temp,
    // while read-only controls and benign redirections are not rejected.
    assert.ok(check("bash", { command: "touch ../outside.txt" }, repo, home));
    assert.ok(check("bash", { command: "touch out.txt", workdir: otherRepo }, repo, home));
    assert.ok(check("write", { file_path: "out.txt", workdir: otherRepo }, repo, home));
    assert.equal(check("bash", { command: "cp ~/Desktop/report.txt ./report.txt" }, repo, home), undefined);
    assert.equal(check("bash", { command: "cp -t src ~/Desktop/report.txt" }, repo, home), undefined);
    assert.equal(check("pwsh", { command: 'Copy-Item -Path "$HOME\\Desktop\\report.txt" -Destination "src\\report.txt"' }, repo, home), undefined);
    assert.equal(check("copy_file", { source: join(home, "Desktop", "report.txt"), destination: "src/report.txt" }, repo, home), undefined);
    assert.ok(check("move_file", { source: join(home, "Desktop", "report.txt"), destination: "src/report.txt" }, repo, home));
    assert.ok(check("bash", { command: "mv ~/Desktop/report.txt ./report.txt" }, repo, home));
    assert.ok(check("bash", { command: "echo hi > ../outside.txt" }, repo, home));
    assert.ok(check("bash", { command: "echo hi > \"../outside file.txt\"" }, repo, home));
    assert.ok(check("bash", { command: "mkdir ~/junk" }, repo, home));
    assert.ok(check("bash", { command: "touch /tmp/guard-probe.txt" }, repo, home));
    assert.ok(check("bash", { command: "echo hi > /tmp/guard-probe.txt" }, repo, home));
    assert.ok(check("pwsh", { command: "Set-Content -Path $HOME/junk.txt -Value x" }, repo, home));
    assert.ok(check("NotebookEdit", { notebook_path: "../outside.ipynb" }, repo, home));
    assert.ok(check("NotebookEdit", { notebook_path: "/tmp/outside.ipynb" }, repo, home));
    assert.equal(check("NotebookEdit", { notebook_path: "notebooks/demo.ipynb" }, repo, home), undefined);
    assert.equal(check("shell", { command: "touch src/ok.txt" }, repo, home), undefined);
    assert.equal(check("bash", { command: "echo hi > out.txt" }, repo, home), undefined);
    assert.equal(check("bash", { command: "echo hi > /dev/null" }, repo, home), undefined);
    assert.equal(check("bash", { command: "rg -o foo src/test.ts" }, repo, home), undefined);
    assert.equal(check("bash", { command: "echo hi 2>&1" }, repo, home), undefined);
    assert.equal(check("bash", { command: "go build -o bin/app ." }, repo, home), undefined);
    assert.ok(check("bash", { command: "go build -o ../outside-app ." }, repo, home));
    // DSH tools: Windows pwsh shell and its str_replace_editor file tool.
    assert.ok(check("pwsh", { command: "Set-Content -Path $HOME/junk.txt -Value x" }, repo, home));
    assert.ok(check("pwsh", { command: "Write-Output x > C:\\junk.txt" }, repo, home));
    assert.ok(check("pwsh", { command: "echo hi > ~/Desktop/file" }, repo, home));
    assert.ok(check("pwsh", { command: "echo hi > out.txt", workdir: home }, repo, home));
    assert.equal(check("pwsh", { command: "git status" }, repo, home), undefined);
    assert.equal(check("pwsh", { command: "Get-Content $HOME/Desktop/file" }, repo, home), undefined);
    assert.equal(check("str_replace_editor", { command: "view", path: "C:\\Users\\example\\Desktop\\file" }, repo, home), undefined);
    assert.equal(check("str_replace_editor", { command: "view", path: "C:\\junk.txt" }, repo, home), undefined);
    assert.ok(check("str_replace_editor", { command: "create", path: join(home, "junk.txt"), file_text: "x" }, repo, home));
    assert.ok(check("str_replace_editor", { command: "str_replace", path: join(home, "Desktop", "file"), old_str: "a", new_str: "b" }, repo, home));
    assert.ok(check("str_replace_editor", { command: "insert", path: "../outside", insert_line: 0, new_str: "x" }, repo, home));
    assert.ok(check("str_replace_editor", { command: "create" }, repo, home));
    assert.ok(check("str_replace_editor", { command: "create", path: "C:\\junk.txt" }, repo, home));
    assert.equal(check("str_replace_editor", { command: "create", path: "src/new.ts", file_text: "x" }, repo, home), undefined);
    assert.equal(check("str_replace_editor", { command: "str_replace", path: join(repo, "src", "test.ts"), old_str: "a", new_str: "b" }, repo, home), undefined);
    assert.equal(check("write", { file_path: "src/new.ts", content: "x" }, repo, home), undefined);
    assert.equal(check("edit", { file_path: join(repo, "src", "test.ts"), old_string: "a", new_string: "b" }, repo, home), undefined);
    assert.ok(check("write", { file_path: "C:\\junk.txt", content: "x" }, repo, home));
    if (process.platform !== "win32") {
      symlinkSync(join(home, "Desktop"), join(repo, "link"));
      assert.ok(check("Write", { file_path: "link/escape" }, repo, home));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("hook CLI preserves exit 2 and supports DSH structured deny", () => {
  const event = (toolName, toolInput) => JSON.stringify({
    hook_event_name: "PreToolUse",
    cwd: process.cwd(),
    tool_name: toolName,
    tool_input: toolInput,
  });
  const blocked = { file_path: "C:\\Users\\example\\Desktop\\file" };
  const standard = spawnSync(process.execPath, [guardPath, "--hook"], {
    input: event("Write", blocked), encoding: "utf8", windowsHide: true,
  });
  assert.equal(standard.status, 2);
  assert.match(standard.stderr, /Workspace write blocked/);
  assert.equal(standard.stdout, "");

  const dsh = spawnSync(process.execPath, [guardPath, "--hook", "--dsh"], {
    input: event("write", blocked), encoding: "utf8", windowsHide: true,
  });
  assert.equal(dsh.status, 0);
  assert.deepEqual(JSON.parse(dsh.stdout), {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: standard.stderr.trim(),
    },
  });

  const allowed = spawnSync(process.execPath, [guardPath, "--hook", "--dsh"], {
    input: event("write", { file_path: "allowed.txt" }), encoding: "utf8", windowsHide: true,
  });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout.trim(), "");
});

test("hook CLI decodes split UTF-8 before evaluating paths", async () => {
  const scratch = resolve(dirname(guardPath), "../..", ".tmp", "runs");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "agent-guard-utf8-"));
  try {
    const repo = join(root, "café-repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo], { stdio: "ignore", windowsHide: true });
    const payload = Buffer.from(JSON.stringify({
      hook_event_name: "PreToolUse",
      cwd: repo,
      tool_name: "Write",
      tool_input: { file_path: join(repo, "allowed.txt") },
    }), "utf8");
    const accent = Buffer.from("café");
    const first = payload.indexOf(accent);
    const second = payload.indexOf(accent, first + accent.length);
    assert.ok(second > first, "cwd and absolute target each contain a Unicode path segment");
    const split = second + accent.indexOf(Buffer.from("é")) + 1;
    const child = spawn(process.execPath, [guardPath, "--hook"], { windowsHide: true });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
    child.stdin.write(payload.subarray(0, split));
    await new Promise(resolve => setTimeout(resolve, 25));
    child.stdin.end(payload.subarray(split));
    const status = await new Promise(resolve => child.on("close", resolve));
    assert.equal(status, 0, Buffer.concat(stderr).toString("utf8"));
    assert.equal(Buffer.concat(stdout).toString("utf8"), "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Pi adapts apply_patch payloads and checks nested rename destinations", () => {
  const scratch = resolve(dirname(guardPath), "../..", ".tmp", "runs");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "agent-guard-pi-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo], { stdio: "ignore", windowsHide: true });
    const allowed = { toolName: "edit", input: { input: "*** Begin Patch\n*** Add File: src/new.txt\n+hello\n*** End Patch\n" } };
    const blocked = { toolName: "edit", input: { input: "*** Begin Patch\n*** Add File: ../outside.txt\n+hello\n*** End Patch\n" } };
    assert.equal(checkPiEvent(check, allowed, repo), undefined);
    assert.ok(checkPiEvent(check, blocked, repo));
    assert.equal(checkPiEvent(check, { toolName: "edit", input: { input: "[src/file.ts#ABCD]\nPUT 1.=1:\n+const x = 1;\n" } }, repo), undefined);
    assert.ok(checkPiEvent(check, { toolName: "edit", input: { input: "[src/file.ts#ABCD]\nPUT 1.=1:\n+x\nMV ../outside.ts\n" } }, repo));
    assert.equal(checkPiEvent(check, { toolName: "edit", input: { paths: ["src/one.ts", "src/two.ts"] } }, repo), undefined);
    assert.ok(checkPiEvent(check, { toolName: "edit", input: { paths: ["src/one.ts", "../outside.ts"] } }, repo));
    assert.ok(checkPiEvent(check, { toolName: "edit", input: { input: "*** Edit File: ../outside.ts\n*** Find\nx\n*** Replace\ny\n" } }, repo));
    assert.ok(checkPiEvent(check, { toolName: "edit", input: { input: "unrecognized edit payload" } }, repo));
    assert.ok(checkPiEvent(check, { toolName: "edit", input: { path: "src/file.txt", edits: [{ rename: "../outside.txt" }] } }, repo));
    assert.equal(checkPiEvent(check, { toolName: "edit", input: { path: "src/file.txt", edits: [{ rename: "src/renamed.txt" }] } }, repo), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
