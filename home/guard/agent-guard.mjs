import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, relative, sep, win32 } from "node:path";

// Early tool guard, not a filesystem sandbox. No inspection by executing the
// proposed command. The underlying harness/OS sandbox owns indirect writes.
function physical(path) {
  try {
    return realpathSync(path);
  } catch {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error("unresolved link");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const parent = dirname(path);
    if (parent === path) return path;
    return join(physical(parent), relative(parent, path));
  }
}
const within = (root, path) => {
  const r = relative(root, path);
  return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep));
};
const normalized = (path) => path.replaceAll("\\", "/").toLowerCase().replace(/\/+$/, "");
function expanded(value, home) {
  return value.replace(/^~(?=[\\/]|$)|\$\{?HOME\}?|%USERPROFILE%|\$env:USERPROFILE/gi, home)
    .replace(/%HOMEDRIVE%%HOMEPATH%/gi, home);
}
export function protectedPath(value, cwd, home = homedir(), env = process.env) {
  const raw = expanded(value, home);
  // Recognize Windows paths even in a WSL shell. Reject ambiguous drive-relative
  // and device paths rather than pretending they are local relative filenames.
  const win = /^[a-z]:|^\\\\/i.test(raw);
  if (win && !win32.isAbsolute(raw)) return true;
  if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(raw)) return true;
  const mount = /^\/mnt\/[a-z](?:\/|$)/i.test(raw);
  const lexical = win ? win32.normalize(raw) : mount ? raw : resolve(cwd, raw);
  const candidates = [lexical];
  if (!(mount && process.platform === "win32") && (!win || process.platform === "win32")) {
    try { candidates.push(physical(lexical)); } catch { return true; }
  }
  const h = normalized(home);
  const desktops = [join(home, "Desktop"), ...[env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial, env.XDG_DESKTOP_DIR].filter(Boolean).map(p => p === env.XDG_DESKTOP_DIR ? expanded(p, home) : join(p, "Desktop"))].map(normalized);
  return candidates.some(path => {
    const p = normalized(path);
    if (/^d:(?:\/|$)|^\/mnt\/d(?:\/|$)/.test(p)) return true;
    if (/^[a-z]:\/?[^/]*$|^\/mnt\/[a-z](?:\/[^/]*)?$/.test(p)) return true;
    if (p === h || p.startsWith(h + "/") && !p.slice(h.length + 1).includes("/")) return true;
    if (desktops.some(d => p === d || p.startsWith(d + "/"))) return true;
    return /^(?:[a-z]:|\/mnt\/[a-z])\/users\/[^/]+(?:\/(?:onedrive[^/]*\/)?desktop(?:\/|$)|\/[^/]+$|$)/.test(p);
  });
}
function projectRoot(cwd) {
  try {
    return physical(execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000, windowsHide: true
    }).trim());
  } catch {
    return physical(cwd);
  }
}
const denied = "Workspace write blocked. Use the authorized project and its .tmp directory; do not write to drive roots, D:, Desktop, or the user home root.";
export function check(tool, input, cwd, home = homedir()) {
  if (!input || typeof input !== "object") return;
  const name = tool.toLowerCase().replace(/^file_system\./, "");
  const workdir = typeof input.workdir === "string" ? resolve(cwd, input.workdir) : cwd;
  const paths = [];
  if (/^(?:write|edit|multiedit|multi_edit|write_file|edit_file|create_file|delete_file|move_file|copy_file|rename)$/.test(name)) {
    for (const key of ["file_path", "filePath", "path", "destination", "source", "newPath", "oldPath"]) {
      if (typeof input[key] === "string") paths.push(input[key]);
    }
    if (paths.length === 0) return "Workspace write blocked: missing target path.";
  }
  if (name === "str_replace_editor") {
    if (input.command === "view") return;
    if (typeof input.path === "string") paths.push(input.path);
    else return "Workspace write blocked: missing target path.";
  }
  if (name === "apply_patch" || name === "patch") {
    const patch = input.command ?? input.patchText ?? input.patch;
    if (typeof patch !== "string") return "Workspace write blocked: missing patch.";
    for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) paths.push(match[1].trimEnd());
    if (!paths.length) return "Workspace write blocked: patch targets not recognized.";
  }
  if (paths.length) {
    try {
      const root = projectRoot(cwd);
      if (dirname(root) === root || protectedPath(join(root, ".guard-probe"), cwd, home)) return denied;
      for (const path of paths) {
        const target = expanded(path, home);
        if (process.platform !== 'win32' && /^[a-z]:|^\\\\/i.test(target)) return denied;
        if (protectedPath(target, workdir, home) || !within(root, physical(resolve(workdir, target)))) return denied;
      }
    } catch { return denied; }
  }
  if (/^(bash|shell|powershell|pwsh|exec_command|process_start)$/.test(name)) {
    const command = input.command;
    if (typeof command !== "string") return "Workspace write blocked: missing command.";
    // Only an early check for explicit destinations. Do not treat token matching
    // as a parser for a shell, script, tool, or arbitrary subprocess.
    const writes = /(^|[\s;&|])(?:mkdir|md|touch|cp|copy|mv|move|rm|del|ren|tee|install|new-item|set-content|add-content|out-file|copy-item|move-item|remove-item|expand-archive|git\s+clone|git\s+worktree\s+add)\b|(?:^|[^<])>|--output\b|(?:^|\s)-o\s/i;
    if (writes.test(command)) {
      if (protectedPath(join(workdir, '.guard-probe'), cwd, home)) return denied;
      const tokens = command.match(/"[^"\r\n]*"|'[^'\r\n]*'|[^\s;&|<>"']+/g) ?? [];
      for (const token of tokens) {
        const path = token.replace(/^["']|["']$/g, "").replace(/^[^=]+=/, "");
        if (/^(?:[a-z]:|[\\/]|~(?:[\\/]|$)|\.{1,2}[\\/]|%USERPROFILE%|\$\{?HOME\}?|\$env:USERPROFILE)/i.test(path)
          && protectedPath(path, workdir, home)) return denied;
      }
    }
  }
}
if (process.argv[2] === "--hook" || process.argv[2] === "--agy") {
  const agy = process.argv[2] === "--agy";
  const dsh = process.argv.slice(2).includes("--dsh");
  const deny = (reason) => {
    if (agy) console.log(JSON.stringify({ decision: "deny", reason }));
    else if (dsh) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
    else { console.error(reason); process.exitCode = 2; }
  };
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk.toString();
    const event = JSON.parse(raw);
    if (agy) {
      if (event.hookEventName !== "PreToolUse" || typeof event.cwd !== "string" || typeof event.toolCall?.name !== "string") throw new Error("invalid Antigravity hook event");
      const args = event.toolCall.args;
      const name = event.toolCall.name;
      const reason = check(name === "run_command" ? "shell" : name, { ...args, path: args?.Path, command: args?.CommandLine }, event.cwd || homedir());
      console.log(JSON.stringify(reason ? { decision: "deny", reason } : { decision: "allow" }));
    } else {
      if (!["PreToolUse", "pre_tool"].includes(event.hook_event_name) || typeof event.tool_name !== "string" || typeof event.cwd !== "string") throw new Error("invalid hook event");
      const reason = check(event.tool_name, event.tool_input, event.cwd);
      if (reason) {
        if (event.hook_event_name === "pre_tool") console.log(JSON.stringify({ decision: "deny", reason }));
        else deny(reason);
      }
    }
  } catch {
    deny("Workspace write guard could not evaluate the tool call.");
  }
}
