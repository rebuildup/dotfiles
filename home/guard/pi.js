import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function checkPiEvent(check, event, cwd) {
  if (!event || typeof event.toolName !== "string" || typeof cwd !== "string") {
    return "Workspace write blocked: invalid Pi tool event.";
  }
  const input = event.input ?? {};
  const toolName = event.toolName.toLowerCase();
  const text = ["edit", "apply_patch"].includes(toolName) && typeof input.input === "string" ? input.input : undefined;
  const patch = text?.startsWith("*** Begin Patch");
  const textTargets = [];
  if (text && !patch) {
    for (const match of text.matchAll(/^\[([^\]]+?)#[0-9A-Fa-f]{4}\][ \t]*$/gm)) textTargets.push(match[1]);
    for (const match of text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to|Edit File): (.+)$/gm)) textTargets.push(match[1].trimEnd());
    for (const match of text.matchAll(/^\s*MV\s+(.+?)\s*$/gm)) textTargets.push(match[1]);
  }
  const structuredTargets = [];
  if (input.paths !== undefined) {
    if (!Array.isArray(input.paths)) return "Workspace write blocked: edit paths are not a list.";
    for (const item of input.paths) {
      if (typeof item === "string" && item) structuredTargets.push(item);
      else if (item && typeof item.path === "string") {
        structuredTargets.push(item.path);
        if (typeof item.rename === "string") structuredTargets.push(item.rename);
      } else return "Workspace write blocked: edit path is not recognized.";
    }
  }
  const hasDirectPath = ["file_path", "filePath", "path", "notebook_path", "notebookPath", "destination", "source", "newPath", "oldPath"]
    .some(key => typeof input[key] === "string");
  const reason = patch
    ? check("apply_patch", { command: text }, cwd)
    : hasDirectPath
      ? check(event.toolName, input, cwd)
      : undefined;
  if (reason) return reason;
  for (const path of [...textTargets, ...structuredTargets]) {
    const pathReason = check("write", { file_path: path }, cwd);
    if (pathReason) return pathReason;
  }
  for (const edit of Array.isArray(input.edits) ? input.edits : []) {
    if (typeof edit?.rename !== "string") continue;
    const renameReason = check("write", { file_path: edit.rename }, cwd);
    if (renameReason) return renameReason;
  }
  if (!patch && !hasDirectPath && !textTargets.length && !structuredTargets.length) {
    return check(event.toolName, input, cwd);
  }
}

export default async function workspaceGuard(pi) {
  const { check } = await import(pathToFileURL(join(homedir(), ".config", "dotfiles", "agent-guard.mjs")).href);
  pi.on("tool_call", (event, ctx) => {
    const reason = checkPiEvent(check, event, ctx.cwd);
    if (reason) return { block: true, reason };
  });
}
