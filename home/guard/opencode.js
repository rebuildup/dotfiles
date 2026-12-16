import { Plugin } from "@opencode/plugin";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export default Plugin.define({
  id: "dotfiles.workspace-guard",
  async setup(ctx) {
    const { check } = await import(pathToFileURL(join(homedir(), ".config", "dotfiles", "agent-guard.mjs")).href);
    await ctx.tool.hook("execute.before", (event) => {
      const reason = check(event.tool, event.input, ctx.location.directory);
      if (reason) throw new Error(reason);
    });
  },
});
