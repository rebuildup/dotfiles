#!/usr/bin/env bun
// guard-sync.ts — dotfiles-side adoption of the guard rules contract (ADR-0026).
//
//   guard-sync.ts sync       fetch the latest official aude-skills release rules,
//                            publish them as an immutable generation, switch
//                            config.json atomically, and run `guard setup`
//   guard-sync.ts check      verify the effective config, adopted common rules
//                            generation, hook read-back, and guard doctor
//                            without touching the network
//   guard-sync.ts uninstall  run `guard setup --uninstall`, then remove only
//                            the generated guard artifacts (restore path)
//
// Adoption state is explicit, never inferred from PATH presence alone:
//   managed   — adoption established; missing binary/config or sync failure
//               is an error
//   pending   — adoption not yet possible (binary not provisioned, upstream
//               catalog unpublished, first fetch failed); converge records a
//               pending skip, not success
//   unmanaged — per-run opt-out via GUARD_SYNC_UNMANAGED=1
//
// Every mutating command ends with a structured result line:
//   GUARD_SYNC_RESULT {"status":"ok|pending|error|unmanaged|busy", ...}
// so converge can distinguish outcomes without parsing human text.
//
// The guard config directory resolution mirrors guard's own order:
//   $GUARD_CONFIG_DIR -> $XDG_CONFIG_HOME/guard -> OS default
// (Windows: %APPDATA%\guard -> %USERPROFILE%\.config\guard).
// `guard setup` runs with GIT_CONFIG_GLOBAL pointing at the user-local git
// config so it never writes core.hooksPath into the managed ~/.gitconfig
// symlink target; read-back verification uses the normal Git environment so
// include/XDG resolution is what users actually get.

import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PERSONAL_RULES_ROOT = join(REPO_ROOT, "rules");
const ACADEMIES_REPO = "https://github.com/rebuildup/aude-skills.git";
const ACADEMIES_OWNER_REPO = "rebuildup/aude-skills";
const RELEASES_API = `https://api.github.com/repos/${ACADEMIES_OWNER_REPO}/releases/latest`;

const CONFIG_FILE = "config.json";
const MANIFEST_FILE = "common-rules.json";
const STATE_FILE = "state.json";
const LOCK_DIR = "sync.lock";
const GEN_ROOT = join("rules", "common-generations");
const HOOKS_DIR = "hooks";
const ENFORCING_HOOK = "pre-commit";

export type AdoptionState = "managed" | "pending";
export type SyncStatus = "ok" | "pending" | "error" | "unmanaged" | "busy";

export interface CommonRulesManifest {
  schema_version: 1;
  source_repo: string;
  release_tag: string;
  commit_sha: string;
  rules_sha256: string;
  rule_file_count: number;
  active_generation: string;
  previous_generation: string | null;
  synced_at: string;
}

export interface AdoptionRecord {
  schema_version: 1;
  adoption: AdoptionState;
  reason: string | null;
  updated_at: string;
}

export interface SyncResult {
  status?: SyncStatus;
  changed?: boolean;
  reason?: string;
  release_tag?: string;
  commit_sha?: string;
}

/** Full shape check for a persisted manifest: a record that parses but lacks
 * the fields every consumer dereferences is invalid, not merely stale. */
export function isValidManifest(manifest: unknown): manifest is CommonRulesManifest {
  if (typeof manifest !== "object" || manifest === null) return false;
  const m = manifest as Partial<CommonRulesManifest>;
  return (
    m.schema_version === 1 &&
    typeof m.source_repo === "string" &&
    typeof m.release_tag === "string" &&
    typeof m.commit_sha === "string" &&
    typeof m.rules_sha256 === "string" &&
    typeof m.rule_file_count === "number" &&
    Number.isInteger(m.rule_file_count) &&
    m.rule_file_count > 0 &&
    typeof m.active_generation === "string" &&
    m.active_generation.length > 0 &&
    (m.previous_generation === null || typeof m.previous_generation === "string") &&
    typeof m.synced_at === "string"
  );
}

export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GUARD_CONFIG_DIR;
  if (override) return resolve(override);
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg) return resolve(join(xdg, "guard"));
  if (process.platform === "win32") {
    if (env.APPDATA) return resolve(join(env.APPDATA, "guard"));
    if (env.USERPROFILE) return resolve(join(env.USERPROFILE, ".config", "guard"));
    return resolve(join(homedir(), ".config", "guard"));
  }
  return resolve(join(env.HOME ?? homedir(), ".config", "guard"));
}

/** An exported-but-empty XDG_CONFIG_HOME makes guard resolve a relative
 * `guard` directory while this wrapper falls back to $HOME/.config; the two
 * processes would use different configs, so the setting is rejected. */
function incompatibleXdg(env: NodeJS.ProcessEnv): boolean {
  return env.XDG_CONFIG_HOME === "";
}

function gitLocalConfig(env: NodeJS.ProcessEnv = process.env): string {
  return env.DOTFILES_GIT_LOCAL_CONFIG ?? join(env.HOME ?? homedir(), ".gitconfig.local");
}

function guardEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_CONFIG_GLOBAL: gitLocalConfig(env) };
}

/** Environment for read-back: what normal Git (no overrides) actually sees. */
function plainGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.GIT_CONFIG_GLOBAL;
  delete out.GIT_CONFIG_SYSTEM;
  delete out.GIT_CONFIG_NOSYSTEM;
  return out;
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

function commandOnPath(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform === "win32") {
    return run("where", [cmd], env).code === 0;
  }
  return run("sh", ["-c", `command -v ${cmd}`], env).code === 0;
}

function guardOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  return commandOnPath("guard", env);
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

function writeFileAtomic(path: string, content: string | Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function writeJsonAtomic(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function expectedConfigJson(genRel: string, minRules: number): string {
  return `${JSON.stringify(
    {
      rules: [genRel, PERSONAL_RULES_ROOT],
      required: [{ path: genRel, min_rules: minRules }],
    },
    null,
    2,
  )}\n`;
}

// ---------------------------------------------------------------------------
// Adoption state (explicit managed/pending; unmanaged is per-run only)
// ---------------------------------------------------------------------------

function statePath(configDir: string): string {
  return join(configDir, STATE_FILE);
}

export function readAdoptionState(configDir: string): AdoptionRecord {
  const parsed = readJson<Partial<AdoptionRecord>>(statePath(configDir));
  if (parsed && (parsed.adoption === "managed" || parsed.adoption === "pending")) {
    return {
      schema_version: 1,
      adoption: parsed.adoption,
      reason: typeof parsed.reason === "string" ? parsed.reason : null,
      updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
    };
  }
  return { schema_version: 1, adoption: "pending", reason: null, updated_at: "" };
}

function writeAdoptionState(configDir: string, adoption: AdoptionState, reason: string | null): void {
  mkdirSync(configDir, { recursive: true });
  writeJsonAtomic(statePath(configDir), {
    schema_version: 1,
    adoption,
    reason,
    updated_at: new Date().toISOString(),
  } satisfies AdoptionRecord);
}

// ---------------------------------------------------------------------------
// Sync lock: mkdir is atomic; an owner token inside proves which run holds
// it, a heartbeat keeps the mtime fresh while the holder lives, and a stale
// lock is stolen rename-then-delete only after re-verifying it is still the
// inspected instance. Release removes the lock only while the token matches,
// so a former owner never unlinks a successor's lock.
// ---------------------------------------------------------------------------

const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 60 * 1000;
const LOCK_WAIT_MS = 10 * 1000;
const LOCK_POLL_MS = 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function acquireLock(configDir: string): Promise<(() => void) | null> {
  const lockDir = join(configDir, LOCK_DIR);
  const ownerPath = join(lockDir, "owner");
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;

  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(ownerPath, token);
      const heartbeat = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(lockDir, now, now);
        } catch {
          // lock already gone; nothing to refresh
        }
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref?.();
      return () => {
        clearInterval(heartbeat);
        try {
          if (readFileSync(ownerPath, "utf8").trim() === token) {
            rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {
          // vanished or not ours: never unlink another owner's lock
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }

    // Lock held: steal it only when it is provably abandoned.
    let stole = false;
    try {
      const age = Date.now() - statSync(lockDir).mtimeMs;
      if (age > LOCK_STALE_MS) {
        const inspected = (() => {
          try {
            return readFileSync(ownerPath, "utf8");
          } catch {
            return null;
          }
        })();
        // Re-verify immediately before the rename: a holder that refreshed
        // or a successor that acquired leaves a fresh mtime and aborts.
        if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) {
          const trash = `${lockDir}.stale-${process.pid}-${Date.now()}`;
          try {
            renameSync(lockDir, trash);
          } catch {
            // another reclaimer won the rename
          }
          if (existsSync(trash)) {
            let moved: string | null = null;
            try {
              moved = readFileSync(join(trash, "owner"), "utf8");
            } catch {
              moved = null;
            }
            if (moved === inspected) {
              rmSync(trash, { recursive: true, force: true });
              stole = true;
            } else {
              // The renamed directory is not the instance we inspected;
              // put it back rather than destroy a live owner's lock.
              try {
                renameSync(trash, lockDir);
              } catch {
                // best effort; the trash copy expires with tmp cleanup
              }
            }
          }
        }
      }
    } catch {
      stole = false;
    }
    if (stole) continue;
    if (Date.now() > deadline) return null;
    await sleep(LOCK_POLL_MS);
  }
}

// ---------------------------------------------------------------------------
// Upstream resolution: unauthenticated public endpoints only. `gh` auth is
// never required; DOTFILES_GUARD_RULES_REPO/REF remain as test/override hooks.
// ---------------------------------------------------------------------------

async function latestReleaseTag(): Promise<string> {
  const res = await fetch(RELEASES_API, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "dotfiles-guard-sync",
    },
  });
  if (!res.ok) {
    throw new Error(`aude-skills latest-release lookup failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { tag_name?: string };
  const tag = body.tag_name?.trim() ?? "";
  if (!tag) throw new Error("aude-skills latest release returned an empty tag");
  return tag;
}

function fetchRulesSource(
  repo: string,
  ref: string | undefined,
): { rulesDir: string; commitSha: string; cleanup: () => void } {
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
    throw new PendingSync("upstream rules catalog is not published yet (no rules/ directory)");
  }
  return { rulesDir, commitSha: sha, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

class PendingSync extends Error {}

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
      throw new Error(
        `candidate rule ${file} has unsupported schema_version: ${JSON.stringify(parsed.schema_version)}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Generations: content-addressed immutable rule sets. config.json switches
// atomically; the previous generation is retained so in-flight commits that
// already resolved the old config keep a complete catalog.
// ---------------------------------------------------------------------------

function sanitizeGenName(tag: string, sha256: string): string {
  const safe = tag.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "ref";
  return `${safe}-${sha256.slice(0, 12)}`;
}

function generationDir(configDir: string, gen: string): string {
  return join(configDir, GEN_ROOT, gen);
}

function generationContentDir(configDir: string, gen: string): string {
  return join(generationDir(configDir, gen), "rules");
}

function generationRel(gen: string): string {
  return join(GEN_ROOT, gen).split(sep).join("/");
}

function publishGeneration(configDir: string, gen: string, rulesDir: string): void {
  const target = generationDir(configDir, gen);
  let trash: string | null = null;
  if (existsSync(target)) {
    // Immutable generations are content-addressed, but verify before reuse:
    // a corrupted or partially published directory must not serve.
    const existing = generationContentDir(configDir, gen);
    const want = hashRulesDir(rulesDir);
    const have = existsSync(existing) ? hashRulesDir(existing) : null;
    if (have && have.sha256 === want.sha256 && have.ruleFileCount === want.ruleFileCount) return;
    // Move the stale generation aside before installing its replacement so a
    // reader resolving the path never observes a missing directory.
    trash = join(configDir, GEN_ROOT, `.stale-${gen}-${process.pid}`);
    rmSync(trash, { recursive: true, force: true });
    renameSync(target, trash);
  }
  const staging = join(configDir, GEN_ROOT, `.staging-${gen}-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(rulesDir, join(staging, "rules"), { recursive: true });
  renameSync(staging, target);
  if (trash) rmSync(trash, { recursive: true, force: true });
}

function garbageCollectGenerations(configDir: string, keep: Set<string>): void {
  const root = join(configDir, GEN_ROOT);
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (keep.has(entry.name)) continue;
    rmSync(join(root, entry.name), { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Guard-side probe: exit status only, never display text. A temp config marks
// the candidate generation as a required root at its real rule count, and a
// second run inflates min_rules to prove `guard check` actually evaluates the
// requirement (deny path) instead of passing vacuously.
// ---------------------------------------------------------------------------

function probeCatalog(env: NodeJS.ProcessEnv, contentDir: string, ruleFileCount: number): void {
  const probeRoot = mkdtempSync(join(tmpdir(), "guard-sync-probe-"));
  try {
    const probeConfig = join(probeRoot, "config");
    const probeRepo = join(probeRoot, "repo");
    mkdirSync(probeConfig, { recursive: true });
    mkdirSync(probeRepo, { recursive: true });
    // Inherited repo-selection variables would redirect the probe's git
    // commands (and guard's own git reads) at another repository — guard-sync
    // can run inside a pre-commit hook environment where GIT_DIR /
    // GIT_INDEX_FILE point at the audited repository. `current_dir` alone
    // does not override them, so scrub them for every probe command.
    const probeEnv: NodeJS.ProcessEnv = { ...env };
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_COMMON_DIR",
    ]) {
      delete probeEnv[key];
    }

    const init = run("git", ["init", "-q"], probeEnv, probeRepo);
    if (init.code !== 0) throw new Error(`probe repo init failed: ${init.stderr.trim()}`);

    // The probe repo must satisfy guard's repository ignore contracts
    // (AG-TMP-001 requires a tracked `.gitignore` with a `.tmp/` rule,
    // AG-SEC-001 the `.env` rule): guard 0.1.4 audits these fail-closed on
    // every repository, and an empty throwaway repo would be rejected for
    // its missing contract file rather than probed for catalog validity.
    // This provisions the contract; it does not weaken any rule.
    const probeGitignore = join(probeRepo, ".gitignore");
    writeFileSync(probeGitignore, ".tmp/\n.env\n");
    const add = run("git", ["add", ".gitignore"], probeEnv, probeRepo);
    if (add.code !== 0) throw new Error(`probe repo .gitignore staging failed: ${add.stderr.trim()}`);

    const writeProbe = (minRules: number) => {
      writeJsonAtomic(join(probeConfig, CONFIG_FILE), {
        // Probe both roots: a rule ID duplicated across the common catalog
        // and the personal rules must fail before the live config switches.
        // The inflated required floor stays scoped to the common root.
        rules: [contentDir, PERSONAL_RULES_ROOT],
        required: [{ path: contentDir, min_rules: minRules }],
      });
    };
    probeEnv.GUARD_CONFIG_DIR = probeConfig;

    writeProbe(ruleFileCount);
    const pass = run("guard", ["check"], probeEnv, probeRepo);
    if (pass.code !== 0) {
      throw new Error(
        `guard rejected the candidate common rules catalog (exit ${pass.code}):\n${pass.stdout}${pass.stderr}`,
      );
    }
    writeProbe(ruleFileCount + 1);
    const deny = run("guard", ["check"], probeEnv, probeRepo);
    if (deny.code === 0) {
      throw new Error("guard check passed with an inflated required min_rules; probe is not sensitive");
    }
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Hook read-back through normal Git: include/XDG/global resolution as users
// see it, with no GIT_CONFIG_* overrides.
// ---------------------------------------------------------------------------

interface HooksPathReadback {
  kind: "guard" | "foreign" | "unset" | "error";
  origin?: string;
  value?: string;
}

function normalizeGitPath(p: string): string {
  // Git reports the hooksPath verbatim; on macOS /tmp is a symlink to
  // /private/tmp, so compare canonical paths. Case is preserved: folding it
  // would make distinct directories collide on case-sensitive filesystems.
  let canonical = p;
  try {
    canonical = realpathSync(p);
  } catch {
    // path may not exist yet; fall back to lexical resolution
  }
  return resolve(canonical).replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Case-insensitive filesystems canonicalize casing through realpath; on
 * case-sensitive ones the lexical path is already exact. */
function sameFsPath(a: string, b: string): boolean {
  const na = normalizeGitPath(a);
  const nb = normalizeGitPath(b);
  if (na === nb) return true;
  try {
    return realpathSync(na) === realpathSync(nb);
  } catch {
    return false;
  }
}

function readbackHooksPath(env: NodeJS.ProcessEnv, configDir: string): HooksPathReadback {
  // --includes is required: `git config --get` does not expand include.path
  // directives unless asked, while real Git operations always do. The
  // dotfiles layout keeps core.hooksPath in ~/.gitconfig.local, reached only
  // through the ~/.gitconfig include.
  const res = run(
    "git",
    ["config", "--global", "--includes", "--show-origin", "--get", "core.hooksPath"],
    plainGitEnv(env),
  );
  if (res.code === 1) return { kind: "unset" };
  if (res.code !== 0) return { kind: "error" };
  const line = res.stdout.trim();
  const tab = line.indexOf("\t");
  const origin = tab >= 0 ? line.slice(0, tab) : "";
  const value = tab >= 0 ? line.slice(tab + 1) : line;
  const expected = join(configDir, HOOKS_DIR);
  return sameFsPath(value, expected)
    ? { kind: "guard", origin, value }
    : { kind: "foreign", origin, value };
}

function hookFilesPresent(configDir: string): boolean {
  const hooksDir = join(configDir, HOOKS_DIR);
  return existsSync(join(hooksDir, ENFORCING_HOOK));
}

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------

function finish(status: SyncStatus, result: Omit<SyncResult, "status">): number {
  const payload: SyncResult = { status, ...result };
  console.log(`GUARD_SYNC_RESULT ${JSON.stringify(payload)}`);
  return status === "error" ? 1 : 0;
}

export async function sync(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  // The unmanaged opt-out and incompatible-environment checks run before any
  // filesystem touch so every outcome stays inside the structured result.
  if (env.GUARD_SYNC_UNMANAGED === "1") {
    console.log("skip    guard rules sync: GUARD_SYNC_UNMANAGED=1 (unmanaged environment)");
    return finish("unmanaged", { reason: "GUARD_SYNC_UNMANAGED=1" });
  }
  if (incompatibleXdg(env)) {
    const reason = "XDG_CONFIG_HOME is set but empty; guard and this wrapper would resolve different config directories";
    console.error(`fail    ${reason}`);
    return finish("error", { reason });
  }

  const configDir = resolveConfigDir(env);
  try {
    mkdirSync(configDir, { recursive: true });
  } catch (e) {
    const reason = `config directory unavailable: ${e instanceof Error ? e.message : e}`;
    console.error(`fail    ${reason}`);
    return finish("error", { reason });
  }

  const releaseLock = await acquireLock(configDir);
  if (!releaseLock) {
    console.log("skip    guard rules sync: another sync holds the lock");
    return finish("busy", { reason: "sync lock held by a live process" });
  }

  const prior = readAdoptionState(configDir);
  const setState = (adoption: AdoptionState, reason: string | null) =>
    writeAdoptionState(configDir, adoption, reason);

  try {
    // 1. Resolve the latest official release without gh/auth.
    const repo = env.DOTFILES_GUARD_RULES_REPO ?? ACADEMIES_REPO;
    let ref: string | undefined = env.DOTFILES_GUARD_RULES_REF;
    let releaseTag = "";
    if (repo === ACADEMIES_REPO && !ref) {
      try {
        releaseTag = await latestReleaseTag();
        ref = releaseTag;
      } catch (e) {
        const reason = `latest release lookup failed: ${e instanceof Error ? e.message : e}`;
        if (prior.adoption === "managed") {
          setState("managed", reason);
          console.error(`fail    ${reason}`);
          return finish("error", { reason });
        }
        setState("pending", reason);
        console.log(`pending guard rules sync: ${reason}`);
        return finish("pending", { reason });
      }
    }

    // 2. Binary gate uses explicit state, not PATH presence alone.
    if (!guardOnPath(env)) {
      const reason = "guard binary not on PATH (provisioning pending)";
      if (prior.adoption === "managed") {
        setState("managed", reason);
        console.error(`fail    ${reason}; managed adoption requires the guard binary`);
        return finish("error", { reason });
      }
      setState("pending", reason);
      console.log(`pending guard rules sync: ${reason}`);
      return finish("pending", { reason });
    }

    const manifestPath = join(configDir, MANIFEST_FILE);
    const manifest = readJson<CommonRulesManifest>(manifestPath);
    const validManifest = manifest && isValidManifest(manifest) ? manifest : null;

    // 3. Fast path: an already-managed adoption whose generation matches the
    //    resolved release and whose on-disk content verifies skips fetch,
    //    republish, and hook rewrite. A pending adoption never takes this
    //    path: setup/read-back may have succeeded while doctor failed, and
    //    only a full sync re-runs the complete verification before managed.
    if (
      prior.adoption === "managed" &&
      validManifest &&
      releaseTag &&
      validManifest.release_tag === releaseTag
    ) {
      const gen = validManifest.active_generation;
      const contentDir = generationContentDir(configDir, gen);
      if (existsSync(contentDir)) {
        const { sha256, ruleFileCount } = hashRulesDir(contentDir);
        const configOk =
          existsSync(join(configDir, CONFIG_FILE)) &&
          readFileSync(join(configDir, CONFIG_FILE), "utf8") ===
            expectedConfigJson(generationRel(gen), validManifest.rule_file_count);
        if (
          sha256 === validManifest.rules_sha256 &&
          ruleFileCount === validManifest.rule_file_count &&
          ruleFileCount > 0 &&
          configOk &&
          hookFilesPresent(configDir)
        ) {
          const rb = readbackHooksPath(env, configDir);
          if (rb.kind === "guard") {
            setState("managed", null);
            console.log(`ok      guard rules already adopted (${releaseTag}); no changes`);
            return finish("ok", { changed: false, release_tag: releaseTag, commit_sha: validManifest.commit_sha });
          }
          if (rb.kind === "foreign") {
            const reason = `global core.hooksPath is owned by a foreign value (${rb.origin}: ${rb.value}); refusing to overwrite`;
            setState("managed", reason);
            console.error(`fail    ${reason}`);
            return finish("error", { reason });
          }
          // unset/error: fall through and re-run setup below via full sync.
        }
      }
    }

    // 4. Full sync: fetch, validate, publish generation, probe, switch.
    let fetched: ReturnType<typeof fetchRulesSource>;
    try {
      fetched = fetchRulesSource(repo, ref);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      // A managed machine keeps its last complete adoption but the sync
      // itself failed: that is an error, including an unpublished upstream
      // catalog. Pending is reserved for adoptions not yet established.
      if (prior.adoption === "managed") {
        setState("managed", reason);
        console.error(`fail    ${reason}; last complete adoption retained`);
        return finish("error", { reason });
      }
      setState("pending", reason);
      console.log(`pending guard rules sync: ${reason}`);
      return finish("pending", { reason });
    }
    const { rulesDir, commitSha, cleanup } = fetched;
    try {
      validateCandidateRules(rulesDir);
      const { sha256, ruleFileCount } = hashRulesDir(rulesDir);
      if (ruleFileCount === 0) {
        throw new Error(`candidate rules contain zero rule files: ${rulesDir}`);
      }
      const gen = sanitizeGenName(releaseTag || ref || "ref", sha256);
      publishGeneration(configDir, gen, rulesDir);

      // Probe through guard exit status before the generation can serve.
      // The probe config is isolated, so roots must be absolute paths.
      probeCatalog(env, generationContentDir(configDir, gen), ruleFileCount);

      const prevActive = validManifest?.active_generation ?? null;
      const nextManifest: CommonRulesManifest = {
        schema_version: 1,
        source_repo: repo,
        release_tag: releaseTag,
        commit_sha: commitSha,
        rules_sha256: sha256,
        rule_file_count: ruleFileCount,
        active_generation: gen,
        // Reapplying the active generation keeps the previous one: in-flight
        // commits may still resolve it. A real switch retains the generation
        // that was active before the switch.
        previous_generation: prevActive === gen ? (validManifest?.previous_generation ?? null) : prevActive,
        synced_at: new Date().toISOString(),
      };
      const nextConfig = expectedConfigJson(generationRel(gen), ruleFileCount);
      const configPath = join(configDir, CONFIG_FILE);

      // Refuse a foreign effective hooksPath before setup writes anything;
      // setup only sees GIT_CONFIG_GLOBAL and would miss an XDG-scoped value.
      const preRb = readbackHooksPath(env, configDir);
      if (preRb.kind === "foreign") {
        throw new Error(
          `global core.hooksPath is owned by a foreign value (${preRb.origin}: ${preRb.value}); refusing to overwrite`,
        );
      }

      // The live pair switches before setup/doctor so those verify the new
      // adoption end to end; on failure the previous pair is restored so the
      // last complete adoption keeps serving.
      writeJsonAtomic(manifestPath, nextManifest);
      writeFileAtomic(configPath, nextConfig);

      const setup = run("guard", ["setup"], guardEnv(env));
      if (setup.code !== 0) {
        throw new Error(`guard setup failed: ${setup.stderr.trim() || setup.stdout.trim()}`);
      }

      const rb = readbackHooksPath(env, configDir);
      if (rb.kind === "foreign") {
        throw new Error(
          `global core.hooksPath is owned by a foreign value (${rb.origin}: ${rb.value}); refusing to overwrite`,
        );
      }
      if (rb.kind !== "guard" || !hookFilesPresent(configDir)) {
        throw new Error(
          `hook read-back failed after guard setup (kind=${rb.kind}${rb.value ? ` value=${rb.value}` : ""})`,
        );
      }

      const doctor = run("guard", ["doctor"], guardEnv(env), REPO_ROOT);
      process.stdout.write(doctor.stdout);
      process.stderr.write(doctor.stderr);
      if (doctor.code !== 0) {
        throw new Error("guard doctor reported failures after adoption");
      }

      const keep = new Set(
        [gen, nextManifest.previous_generation].filter((g): g is string => Boolean(g)),
      );
      garbageCollectGenerations(configDir, keep);

      setState("managed", null);
      console.log(
        `ok      guard rules synced from ${repo} (${releaseTag || commitSha.slice(0, 12)}) generation ${gen}`,
      );
      return finish(
        "ok",
        { changed: true, release_tag: releaseTag || undefined, commit_sha: commitSha },
      );
    } catch (e) {
      // Restore the previous live pair on a refresh failure so check never
      // sees a manifest/config mismatch and readers keep the old generation.
      try {
        if (validManifest) {
          writeJsonAtomic(manifestPath, validManifest);
          writeFileAtomic(
            join(configDir, CONFIG_FILE),
            expectedConfigJson(generationRel(validManifest.active_generation), validManifest.rule_file_count),
          );
        }
      } catch {
        // best effort; check() reports any residual mismatch
      }
      if (e instanceof PendingSync && prior.adoption !== "managed") {
        setState("pending", e.message);
        console.log(`pending guard rules sync: ${e.message}`);
        return finish("pending", { reason: e.message });
      }
      const reason = e instanceof Error ? e.message : String(e);
      if (prior.adoption === "managed") {
        setState("managed", reason);
        console.error(`fail    ${reason}; last complete adoption retained`);
        return finish("error", { reason });
      }
      // First adoption failing on invalid upstream content is a real defect,
      // not a pending condition; fetch/lookup failures above already handled.
      setState("pending", reason);
      console.error(`fail    ${reason}`);
      return finish("error", { reason });
    } finally {
      cleanup();
    }
  } finally {
    releaseLock();
  }
}

// ---------------------------------------------------------------------------
// check: no network. Verifies config, manifest, generation content hash,
// required floor, hook read-back, and guard doctor.
// ---------------------------------------------------------------------------

export function check(env: NodeJS.ProcessEnv = process.env): number {
  if (env.GUARD_SYNC_UNMANAGED === "1") {
    console.log("skip    guard rules check: GUARD_SYNC_UNMANAGED=1 (unmanaged environment)");
    return 0;
  }
  if (incompatibleXdg(env)) {
    console.error("fail    XDG_CONFIG_HOME is set but empty; guard and this wrapper would resolve different config directories");
    return 1;
  }

  const configDir = resolveConfigDir(env);
  const configPath = join(configDir, CONFIG_FILE);
  const manifestPath = join(configDir, MANIFEST_FILE);
  const state = readAdoptionState(configDir);

  if (!existsSync(configPath) && !existsSync(manifestPath)) {
    // An established managed adoption that lost its artifacts is a failure,
    // not an unmanaged skip — even when the binary is also gone.
    if (state.adoption === "managed") {
      console.error("fail    managed guard adoption is missing config.json/common-rules.json; run script/guard-sync.ts sync");
      return 1;
    }
    if (!guardOnPath(env)) {
      console.log("skip    guard rules check: guard not adopted and binary not on PATH");
      return 0;
    }
    // A recorded pending adoption (upstream catalog unpublished, first fetch
    // failed) is a legitimate not-yet-established state, not a defect — mirror
    // the no-binary skip instead of failing until upstream publishes rules/.
    // A missing state file means sync never ran, so the fail below still
    // prompts it.
    if (state.adoption === "pending" && existsSync(statePath(configDir))) {
      console.log(`skip    guard rules check: adoption pending (${state.reason ?? "not yet established"})`);
      return 0;
    }
    console.error("fail    guard config.json missing; run script/guard-sync.ts sync");
    return 1;
  }

  let status = 0;
  const manifest = readJson<CommonRulesManifest>(manifestPath);
  if (!manifest || !isValidManifest(manifest)) {
    console.error(`fail    ${manifestPath} missing or invalid; common rules were never adopted`);
    return 1;
  }

  const gen = manifest.active_generation;
  const genContent = generationContentDir(configDir, gen);
  const genRel = generationRel(gen);
  const expected = expectedConfigJson(genRel, manifest.rule_file_count);
  if (!existsSync(configPath) || readFileSync(configPath, "utf8") !== expected) {
    console.error(`fail    ${configPath} does not match the adopted generation ${gen}`);
    status = 1;
  }
  if (!existsSync(join(PERSONAL_RULES_ROOT)) || listRuleFiles(PERSONAL_RULES_ROOT).length === 0) {
    console.error(`fail    personal rules root missing or empty: ${PERSONAL_RULES_ROOT}`);
    status = 1;
  }
  if (!existsSync(genContent)) {
    console.error(`fail    adopted common rules generation missing: ${genContent}`);
    status = 1;
  } else {
    const { sha256, ruleFileCount } = hashRulesDir(genContent);
    if (sha256 !== manifest.rules_sha256 || ruleFileCount !== manifest.rule_file_count) {
      console.error(`fail    ${genContent} content does not match ${manifestPath} (drift or partial sync)`);
      status = 1;
    }
    if (ruleFileCount === 0) {
      console.error("fail    adopted common rules contain zero rule files (empty catalog is not compliant)");
      status = 1;
    }
  }
  console.log(
    `info    common rules adopted from ${manifest.source_repo} ${manifest.release_tag} @ ${manifest.commit_sha.slice(0, 12)} generation ${gen}`,
  );

  const rb = readbackHooksPath(env, configDir);
  if (rb.kind === "foreign") {
    console.error(`fail    global core.hooksPath is owned by a foreign value (${rb.origin}: ${rb.value})`);
    status = 1;
  } else if (rb.kind !== "guard") {
    console.error(`fail    global core.hooksPath does not resolve to the guard hooks dir (kind=${rb.kind})`);
    status = 1;
  } else if (!hookFilesPresent(configDir)) {
    console.error("fail    guard hooksPath is set but the pre-commit shim is missing");
    status = 1;
  } else {
    console.log(`ok      core.hooksPath -> ${rb.value} (${rb.origin})`);
  }

  if (!guardOnPath(env)) {
    console.error("fail    guard config exists but guard binary is not on PATH");
    return 1;
  }
  const doctor = run("guard", ["doctor"], guardEnv(env), REPO_ROOT);
  process.stdout.write(doctor.stdout);
  process.stderr.write(doctor.stderr);
  if (doctor.code !== 0) {
    console.error("fail    guard doctor reported failures");
    status = 1;
  }
  if (state.adoption === "pending") {
    console.log(`info    adoption state: pending (${state.reason ?? "not yet established"})`);
  }
  return status;
}

// ---------------------------------------------------------------------------
// uninstall: guard-owned hook removal first, then only generated artifacts.
// Foreign files under the config dir are preserved. A missing binary with
// hook remnants is a failure, not a silent success.
// ---------------------------------------------------------------------------

export async function uninstall(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const configDir = resolveConfigDir(env);
  // Serialize with sync: without the lock a waiting sync can reinstall the
  // adoption after uninstall reports success.
  const releaseLock = await acquireLock(configDir);
  if (!releaseLock) {
    console.error("fail    another guard-sync holds the lock; retry uninstall after it finishes");
    return 1;
  }
  try {
    return await uninstallLocked(env, configDir);
  } finally {
    releaseLock();
  }
}

async function uninstallLocked(env: NodeJS.ProcessEnv, configDir: string): Promise<number> {
  const binaryPresent = guardOnPath(env);
  const rb = readbackHooksPath(env, configDir);
  const remnants = rb.kind === "guard" || hookFilesPresent(configDir);

  if (!binaryPresent) {
    if (remnants) {
      console.error(
        "fail    guard binary is not on PATH and hook remnants remain; " +
          "restore core.hooksPath manually or reinstall guard before uninstalling",
      );
      return 1;
    }
    console.log("skip    guard uninstall: binary absent and no hook remnants; removing artifacts only");
  } else {
    const un = run("guard", ["setup", "--uninstall"], guardEnv(env));
    process.stdout.write(un.stdout);
    process.stderr.write(un.stderr);
    if (un.code !== 0) {
      console.error("fail    guard setup --uninstall failed");
      return 1;
    }
    const after = readbackHooksPath(env, configDir);
    if (after.kind === "guard") {
      console.error("fail    core.hooksPath still resolves to the guard hooks dir after uninstall");
      return 1;
    }
  }

  // config.json is removed only when it is provably this CLI's output:
  // byte-identical to the adopted generation's expected content, or — with
  // no manifest — referencing our generations root. Anything else is a
  // user-owned file and is preserved for manual cleanup.
  const configPath = join(configDir, CONFIG_FILE);
  const manifestPath = join(configDir, MANIFEST_FILE);
  const manifest = readJson<CommonRulesManifest>(manifestPath);
  let configOwned = !existsSync(configPath);
  if (!configOwned) {
    const content = readFileSync(configPath, "utf8");
    if (manifest && isValidManifest(manifest)) {
      configOwned =
        content ===
        expectedConfigJson(generationRel(manifest.active_generation), manifest.rule_file_count);
    } else {
      try {
        const parsed = JSON.parse(content) as { rules?: unknown };
        configOwned =
          Array.isArray(parsed.rules) &&
          parsed.rules.some(
            (r) => typeof r === "string" && r.includes("rules/common-generations"),
          );
      } catch {
        configOwned = false;
      }
    }
  }
  if (!configOwned) {
    console.warn(
      `warn    ${configPath} does not match a known guard-sync generation; preserved — remove it manually if it is stale`,
    );
  }

  for (const path of [
    ...(configOwned ? [configPath] : []),
    join(configDir, MANIFEST_FILE),
    join(configDir, STATE_FILE),
    join(configDir, GEN_ROOT),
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
  if (command === "sync") {
    process.exit(await sync(env));
  }
  let code: number;
  switch (command) {
    case "check":
      code = check(env);
      break;
    case "uninstall":
      code = await uninstall(env);
      break;
    default:
      usage();
  }
  process.exit(code);
}
