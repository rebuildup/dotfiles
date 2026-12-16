import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export default async function workspaceGuard(pi) {
  const { check } = await import(pathToFileURL(join(homedir(), ".config", "dotfiles", "agent-guard.mjs")).href);
  pi.on("tool_call", (event, ctx) => {
    const reason = check(event.toolName, event.input, ctx.cwd);
    if (reason) return { block: true, reason };
  });
}
