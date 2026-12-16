import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function checkPiEvent(check, event, cwd) {
  if (!event || typeof event.toolName !== "string" || typeof cwd !== "string") {
    return "Workspace write blocked: invalid Pi tool event.";
  }
  const input = event.input ?? {};
  const patch = event.toolName.toLowerCase() === "edit" && typeof input.input === "string"
    ? input.input
    : undefined;
  const reason = patch?.startsWith("*** Begin Patch")
    ? check("apply_patch", { command: patch }, cwd)
    : check(event.toolName, input, cwd);
  if (reason) return reason;
  for (const edit of Array.isArray(input.edits) ? input.edits : []) {
    if (typeof edit?.rename !== "string") continue;
    const renameReason = check("write", { file_path: edit.rename }, cwd);
    if (renameReason) return renameReason;
  }
}

export default async function workspaceGuard(pi) {
  const { check } = await import(pathToFileURL(join(homedir(), ".config", "dotfiles", "agent-guard.mjs")).href);
  pi.on("tool_call", (event, ctx) => {
    const reason = checkPiEvent(check, event, ctx.cwd);
    if (reason) return { block: true, reason };
  });
}
