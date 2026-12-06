#!/usr/bin/env bun
// guard-sync.ts — dotfiles-side adoption of the guard rules contract (ADR-0025).
//
//   guard-sync.ts sync      fetch the latest official aude-skills release rules,
//                           materialize them under the guard config dir, write
//                           config.json, and run `guard setup`
//   guard-sync.ts check     verify the effective config, adopted common rules,
//                           and hook state without touching the network
//   guard-sync.ts uninstall run `guard setup --uninstall`, then remove the
//                           generated config artifacts (restore path)
//
// The guard config directory resolution mirrors guard's own order:
//   $GUARD_CONFIG_DIR -> $XDG_CONFIG_HOME/guard -> OS default
// (Windows: %APPDATA%\guard -> %USERPROFILE%\.config\guard).
// All guard subprocesses run with GIT_CONFIG_GLOBAL pointing at the user-local
// git config so `guard setup` never writes core.hooksPath into the managed
// ~/.gitconfig symlink target.

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PERSONAL_RULES_ROOT = join(REPO_ROOT, "rules");
const ACADEMIES_REPO = "https://github.com/rebuildup/aude-skills.git";
const ACADEMIES_OWNER_REPO = "rebuildup/aude-skills";

const CONFIG_FILE = "config.json";
const MANIFEST_FILE = "common-rules.json";
const COMMON_DIR = "common";

export interface CommonRulesManifest {
  source_repo: string;
  release_tag: string;
  commit_sha: string;
  rules_sha256: string;
  rule_file_count: number;
  synced_at: string;
}

export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GUARD_CONFIG_DIR;
  if (override) return override;
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "guard");
  if (process.platform === "win32") {
    if (env.APPDATA) return join(env.APPDATA, "guard");
    if (env.USERPROFILE) return join(env.USERPROFILE, ".config", "guard");
    return join(homedir(), ".config", "guard");
  }
  return join(env.HOME ?? homedir(), ".config", "guard");
}

function gitLocalConfig(env: NodeJS.ProcessEnv = process.env): string {
  return env.DOTFILES_GIT_LOCAL_CONFIG ?? join(env.HOME ?? homedir(), ".gitconfig.local");
}

function guardEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_CONFIG_GLOBAL: gitLocalConfig(env) };
}

function run(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([cmd, ...args], {
    env,
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function guardOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform === "win32") {
    return run("where", ["guard"], env).code === 0;
  }
  return run("sh", ["-c", "command -v guard"], env).code === 0;
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  walk(dir);
  return out.sort();
}

function listRuleFiles(dir: string): string[] {
  return listFilesRecursive(dir).filter((f) => f.endsWith(".json"));
}

export function hashRulesDir(dir: string): { sha256: string; ruleFileCount: number } {
  const files = listFilesRecursive(dir);
  const hash = createHash("sha256");
  let ruleFileCount = 0;
  for (const file of files) {
    const rel = relative(dir, file).split(sep).join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
    if (file.endsWith(".json")) ruleFileCount += 1;
  }
  return { sha256: hash.digest("hex"), ruleFileCount };
}

function expectedConfigJson(personalRoot: string): string {
  return `${JSON.stringify({ rules: ["rules/common", personalRoot] }, null, 2)}\n`;
}

function writeFileAtomic(path: string, content: string | Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function latestReleaseTag(): string {
  const res = run("gh", ["api", `repos/${ACADEMIES_OWNER_REPO}/releases/latest`, "--jq", ".tag_name"]);
  if (res.code !== 0) {
    throw new Error(`failed to resolve latest aude-skills release: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  const tag = res.stdout.trim();
  if (!tag) throw new Error("latest aude-skills release returned an empty tag");
  return tag;
}

function fetchRulesSource(repo: string, ref: string | undefined): { rulesDir: string; commitSha: string; cleanup: () => void } {
  const work = join(tmpdir(), `guard-sync-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  const cloneDir = join(work, "src");
  const args = ["clone", "--depth", "1"];
  if (ref) args.push("--branch", ref);
  args.push(repo, cloneDir);
  const clone = run("git", args);
  if (clone.code !== 0) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(`failed to fetch rules source ${repo}${ref ? `@${ref}` : ""}: ${clone.stderr.trim()}`);
  }
  const sha = run("git", ["-C", cloneDir, "rev-parse", "HEAD"]).stdout.trim();
  const rulesDir = join(cloneDir, "rules");
  if (!existsSync(rulesDir) || !statSync(rulesDir).isDirectory()) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(`rules source ${repo}${ref ? `@${ref}` : ""} has no rules/ directory`);
  }
  return { rulesDir, commitSha: sha, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

function validateCandidateRules(rulesDir: string): void {
  const files = listRuleFiles(rulesDir);
  if (files.length === 0) {
    throw new Error(`candidate rules contain no .json rule files: ${rulesDir}`);
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    let parsed: { schema_version?: unknown };
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error(`candidate rule ${file} is not valid JSON: ${e}`);
    }
    if (parsed.schema_version !== 1) {
      throw new Error(`candidate rule ${file} has unsupported schema_version: ${JSON.stringify(parsed.schema_version)}`);
    }
  }
}

export function sync(env: NodeJS.ProcessEnv = process.env): number {
  const configDir = resolveConfigDir(env);
  if (!guardOnPath(env)) {
    console.log("skip    guard rules sync: guard binary not on PATH (unmanaged environment)");
    return 0;
  }

  const rulesRoot = join(configDir, "rules");
  const commonDir = join(rulesRoot, COMMON_DIR);
  const manifestPath = join(configDir, MANIFEST_FILE);
  mkdirSync(rulesRoot, { recursive: true });

  const repo = env.DOTFILES_GUARD_RULES_REPO ?? ACADEMIES_REPO;
  const ref = env.DOTFILES_GUARD_RULES_REF ?? (repo === ACADEMIES_REPO ? latestReleaseTag() : undefined);
  const releaseTag = ref ?? "";
  const { rulesDir, commitSha, cleanup } = fetchRulesSource(repo, ref);
  try {
    validateCandidateRules(rulesDir);
    const { sha256, ruleFileCount } = hashRulesDir(rulesDir);

    const staging = join(rulesRoot, `.common-staging-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
      cpSync(join(rulesDir, entry.name), join(staging, entry.name), { recursive: true });
    }

    // Validate the staged catalog through guard itself before it can replace
    // the last known-good adoption.
    const probeConfig = join(configDir, ".catalog-probe");
    rmSync(probeConfig, { recursive: true, force: true });
    mkdirSync(probeConfig, { recursive: true });
    const probeRules = join(probeConfig, "rules");
    mkdirSync(probeRules, { recursive: true });
    cpSync(staging, join(probeRules, COMMON_DIR), { recursive: true });
    writeFileAtomic(join(probeConfig, CONFIG_FILE), expectedConfigJson(PERSONAL_RULES_ROOT));
    const probe = run(
      "guard",
      ["status"],
      guardEnv({ ...env, GUARD_CONFIG_DIR: probeConfig }),
      REPO_ROOT,
    );
    rmSync(probeConfig, { recursive: true, force: true });
    const probeOut = probe.stdout + probe.stderr;
    if (probeOut.includes("catalog: load failed") || probeOut.includes("catalog: 0 rule(s)") || !/catalog: [1-9]\d* rule\(s\)/.test(probeOut)) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error(`guard rejected the candidate common rules catalog:\n${probeOut}`);
    }

    const previous = join(rulesRoot, `.common-previous-${process.pid}`);
    rmSync(previous, { recursive: true, force: true });
    if (existsSync(commonDir)) renameSync(commonDir, previous);
    try {
      renameSync(staging, commonDir);
    } catch (e) {
      if (existsSync(previous)) renameSync(previous, commonDir);
      throw e;
    }
    rmSync(previous, { recursive: true, force: true });

    const manifest: CommonRulesManifest = {
      source_repo: repo,
      release_tag: releaseTag,
      commit_sha: commitSha,
      rules_sha256: sha256,
      rule_file_count: ruleFileCount,
      synced_at: new Date().toISOString(),
    };
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileAtomic(join(configDir, CONFIG_FILE), expectedConfigJson(PERSONAL_RULES_ROOT));

    const setup = run("guard", ["setup"], guardEnv(env));
    if (setup.code !== 0) {
      throw new Error(`guard setup failed: ${setup.stderr.trim() || setup.stdout.trim()}`);
    }
    console.log(`ok      guard rules synced from ${repo} (${releaseTag || commitSha.slice(0, 12)})`);
    return 0;
  } finally {
    cleanup();
  }
}

export function check(env: NodeJS.ProcessEnv = process.env): number {
  const configDir = resolveConfigDir(env);
  const configPath = join(configDir, CONFIG_FILE);
  const manifestPath = join(configDir, MANIFEST_FILE);
  const commonDir = join(configDir, "rules", COMMON_DIR);

  if (!existsSync(configPath) && !existsSync(manifestPath)) {
    if (!guardOnPath(env)) {
      console.log("skip    guard rules check: guard not adopted and binary not on PATH");
      return 0;
    }
    console.error("fail    guard config.json missing; run script/guard-sync.ts sync");
    return 1;
  }

  let status = 0;
  const expected = expectedConfigJson(PERSONAL_RULES_ROOT);
  if (!existsSync(configPath) || readFileSync(configPath, "utf8") !== expected) {
    console.error(`fail    ${configPath} does not match the expected guard config`);
    status = 1;
  }
  if (!existsSync(join(PERSONAL_RULES_ROOT))) {
    console.error(`fail    personal rules root missing: ${PERSONAL_RULES_ROOT}`);
    status = 1;
  }
  if (!existsSync(manifestPath)) {
    console.error(`fail    ${manifestPath} missing; common rules were never adopted`);
    status = 1;
  } else {
    let manifest: CommonRulesManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (e) {
      console.error(`fail    ${manifestPath} is invalid JSON: ${e}`);
      return 1;
    }
    if (!existsSync(commonDir)) {
      console.error(`fail    adopted common rules directory missing: ${commonDir}`);
      status = 1;
    } else {
      const { sha256, ruleFileCount } = hashRulesDir(commonDir);
      if (sha256 !== manifest.rules_sha256 || ruleFileCount !== manifest.rule_file_count) {
        console.error(`fail    ${commonDir} content does not match ${manifestPath} (drift or partial sync)`);
        status = 1;
      }
      if (ruleFileCount === 0) {
        console.error("fail    adopted common rules contain zero rule files (empty catalog is not compliant)");
        status = 1;
      }
    }
    console.log(`info    common rules adopted from ${manifest.source_repo} ${manifest.release_tag} @ ${manifest.commit_sha.slice(0, 12)}`);
  }

  if (!guardOnPath(env)) {
    console.error("fail    guard config exists but guard binary is not on PATH");
    return 1;
  }
  const doctor = run("guard", ["doctor"], guardEnv(env));
  process.stdout.write(doctor.stdout);
  process.stderr.write(doctor.stderr);
  if (doctor.code !== 0) {
    console.error("fail    guard doctor reported failures");
    status = 1;
  }
  return status;
}

export function uninstall(env: NodeJS.ProcessEnv = process.env): number {
  const configDir = resolveConfigDir(env);
  if (!guardOnPath(env)) {
    console.log("skip    guard uninstall: guard binary not on PATH");
    return 0;
  }
  const un = run("guard", ["setup", "--uninstall"], guardEnv(env));
  process.stdout.write(un.stdout);
  process.stderr.write(un.stderr);
  if (un.code !== 0) {
    console.error("fail    guard setup --uninstall failed");
    return 1;
  }
  for (const path of [
    join(configDir, CONFIG_FILE),
    join(configDir, MANIFEST_FILE),
    join(configDir, "rules", COMMON_DIR),
  ]) {
    rmSync(path, { recursive: true, force: true });
  }
  console.log("ok      guard adoption artifacts removed");
  return 0;
}

function usage(): never {
  console.error("usage: guard-sync.ts <sync|check|uninstall>");
  process.exit(2);
}

if (import.meta.main) {
  const command = process.argv[2];
  const env = process.env;
  let code: number;
  switch (command) {
    case "sync":
      code = sync(env);
      break;
    case "check":
      code = check(env);
      break;
    case "uninstall":
      code = uninstall(env);
      break;
    default:
      usage();
  }
  process.exit(code);
}
