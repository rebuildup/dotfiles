import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, protectedPath } from "./agent-guard.mjs";

test("protected Windows paths, WSL mount and home", () => {
  const home = "C:\\Users\\example";
  for (const path of ["C:\\junk.txt", "D:\\some\\file", "/mnt/d/file", "C:\\Users\\example\\junk.txt", "C:\\Users\\example\\Desktop\\file", "C:\\Users\\example\\OneDrive - School\\Desktop\\file"]) {
    assert.equal(protectedPath(path, process.cwd(), home), true, path);
  }
  assert.equal(protectedPath("C:\\Users\\example\\work\\repo\\src\\file", process.cwd(), home), false);
});

test("ordinary source and scratch writes; direct escape and patch targets", () => {
  const scratch = resolve(dirname(fileURLToPath(import.meta.url)), "../..", ".tmp", "runs");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "agent-guard-"));
  try {
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(home);
    mkdirSync(repo);
    mkdirSync(join(home, "Desktop"));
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
    if (process.platform !== "win32") {
      symlinkSync(join(home, "Desktop"), join(repo, "link"));
      assert.ok(check("Write", { file_path: "link/escape" }, repo, home));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
