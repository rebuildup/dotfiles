import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { composeAgy, composeCodex, composeVibe } from "./agent-hooks";

test("Codex Windows guard command uses cmd.exe environment expansion", () => {
  const rule = JSON.parse(readFileSync(new URL("../home/guard/codex.json", import.meta.url), "utf8"));
  expect(rule.hooks.PreToolUse[0].hooks[0].commandWindows).toBe(
    'bun "%USERPROFILE%/.config/dotfiles/agent-guard.mjs" --hook',
  );
});

test("Codex replaces the previous Windows guard while preserving unrelated hooks", () => {
  const rule = JSON.parse(readFileSync(new URL("../home/guard/codex.json", import.meta.url), "utf8"));
  const managed = rule.hooks.PreToolUse[0];
  const previousGuard = {
    ...managed.hooks[0],
    commandWindows: 'bun "$env:USERPROFILE/.config/dotfiles/agent-guard.mjs" --hook',
  };
  const current = JSON.stringify({
    hooks: {
      PreToolUse: [{ ...managed, hooks: [previousGuard, { type: "command", command: "preserve" }] }],
      SessionStart: [{ hooks: [{ command: "Herdr" }] }],
    },
  });
  const result = composeCodex(current, JSON.stringify(rule));
  const parsed = JSON.parse(result);
  expect(parsed.hooks.PreToolUse).toHaveLength(2);
  expect(parsed.hooks.PreToolUse[0].hooks).toEqual([{ type: "command", command: "preserve" }]);
  expect(parsed.hooks.PreToolUse[1]).toEqual(managed);
  expect(parsed.hooks.SessionStart).toEqual([{ hooks: [{ command: "Herdr" }] }]);
  expect(result).toBe(composeCodex(result, JSON.stringify(rule)));
});

test("Codex keeps Herdr and other hook entries and appends guard exactly once", () => {
  const current = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "existing" }] }], SessionStart: [{ hooks: [{ command: "Herdr" }] }] } });
  const rule = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "guard" }] }] } });
  const result = composeCodex(current, rule);
  expect(JSON.parse(result).hooks.PreToolUse).toHaveLength(2);
  expect(JSON.parse(result).hooks.SessionStart).toEqual(JSON.parse(current).hooks.SessionStart);
  expect(composeCodex(result, rule)).toBe(result);
});

test("Vibe preserves existing TOML and appends guard exactly once", () => {
  const current = '[[hooks]]\nname = "existing"\ntype = "pre_tool"\ncommand = "existing"\n';
  const rule = '[[hooks]]\nname = "guard"\ntype = "pre_tool"\ncommand = "guard"\n';
  const result = composeVibe(current, rule);
  expect(result.startsWith(current.trimEnd())).toBe(true);
  expect(composeVibe(result, rule)).toBe(result);
});

test("Vibe replaces an empty static hooks array with the managed hook table", () => {
  const rule = '[[hooks]]\nname = "guard"\ntype = "pre_tool"\ncommand = "guard"\n';
  const result = composeVibe("hooks = []\n", rule);
  expect(Bun.TOML.parse(result)).toEqual(Bun.TOML.parse(rule));
  expect(composeVibe(result, rule)).toBe(result);
});

test("Antigravity keeps other named hooks and replaces only the managed rule", () => {
  const existing = JSON.stringify({ other: { enabled: true } });
  const rule = JSON.stringify({ "dotfiles-workspace-guard": { enabled: true } });
  const result = composeAgy(existing, rule);
  expect(JSON.parse(result).other.enabled).toBe(true);
  expect(composeAgy(result, rule)).toBe(result);
  const conflict = JSON.stringify({ "dotfiles-workspace-guard": { enabled: false } });
  expect(() => composeAgy(conflict, rule)).toThrow("differs from dotfiles");
});
