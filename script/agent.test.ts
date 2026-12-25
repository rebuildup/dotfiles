#!/usr/bin/env bun
/**
 * Mock tests for script/agent.ts (Bun port of script/test-agent).
 *
 * No network, no real secrets: the harness binaries are replaced by stubs
 * that dump their argv and environment, and script/with-secrets is replaced
 * by a stub that injects a fake Infisical `dev` secret set.
 *
 * Run: bun test script/agent.test.ts
 */

import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkCommand } from "./omp/destructive-guard.ts";
import {
  GEMINI_MODEL_ID,
  GEMINI_PROVIDER_ID,
  isGeminiQuota429,
} from "./agent/opencodeGeminiFreeTier/model.ts";

const REPO = dirname(dirname(realpathSync(import.meta.path)));
const LAUNCHER = join(REPO, "script", "agent.ts");
const REAL_CONFIG = join(REPO, "config", "agents.toml");
const RETIRED_CONFIG = join(REPO, "script", "test-fixtures", "contract", "retired-routes.toml");
const OMP_GUARD = realpathSync(join(REPO, "script", "omp", "destructive-guard.ts"));
const OMP_OVERLAY = realpathSync(join(REPO, "script", "omp", "worker-overlay.yml"));
const OMP_WORKER_ARGV = [
  "--tools",
  "read,bash,edit,write",
  "--no-lsp",
  "--no-pty",
  "--no-title",
  "--trusted-extension",
  OMP_GUARD,
  "--config",
  OMP_OVERLAY,
];

// shortcut names derived from the routes, exactly like the launcher does
const REAL_SHORTCUTS = Object.keys(
  (Bun.TOML.parse(readFileSync(REAL_CONFIG, "utf8")) as { routes: Record<string, unknown> })
    .routes,
)
  .map((key) => {
    const dot = key.indexOf(".");
    return `${key.slice(0, dot)}-${key.slice(dot + 1)}`;
  })
  .sort();

const HARNESSES = ["claude", "opencode", "omp", "dsh", "vibe", "devin", "codex", "grok"];

const FAKE_HARNESS = `#!/usr/bin/env bash
set -euo pipefail
{
  printf 'ARGV\\n'
  for arg in "$@"; do printf '%s\\n' "$arg"; done
  printf 'ARGV-END\\n'
  env | sort
} > "\${AGENT_TEST_OUT:?}"
`;

// Fake OpenCode client and private TCP server for launcher tests.
const FAKE_OPENCODE = [
  "#!/usr/bin/env bun",
  "import { Buffer } from 'node:buffer';",
  "import { writeFileSync } from 'node:fs';",
  "const args = process.argv.slice(2);",
  "if (args[0] === 'serve') {",
  "  const portIndex = args.indexOf('--port');",
  "  const port = Number(args[portIndex + 1]);",
  "  const password = process.env['OPENCODE_PASSWORD'] ?? '';",
  "  const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');",
  "  if (process.env['AGENT_TEST_OPENCODE_SERVER_MODE'] === 'exit') process.exit(23);",
  "  const started = process.env['AGENT_TEST_OPENCODE_SERVER_STARTED']!;",
  "  const stopped = process.env['AGENT_TEST_OPENCODE_SERVER_STOPPED']!;",
  "  const server = Bun.serve({",
  "    hostname: '127.0.0.1',",
  "    port,",
  "    fetch(request) {",
  "      if (request.headers.get('authorization') !== authorization) return new Response('unauthorized', { status: 401 });",
  "      return Response.json({ ready: true });",
  "    },",
  "  });",
  "  writeFileSync(started, JSON.stringify({ password, participant: process.env['MACE_PARTICIPANT_ID'] ?? null }));",
  "  process.on('SIGTERM', () => {",
  "    writeFileSync(stopped, 'stopped');",
  "    void server.stop(false);",
  "  });",
  "} else {",
  "  const lines = ['ARGV', ...args, 'ARGV-END', ...Object.entries(process.env).map(([name, value]) => name + '=' + value).sort()];",
  "  writeFileSync(process.env['AGENT_TEST_OUT']!, lines.join(String.fromCharCode(10)) + String.fromCharCode(10));",
  "}",
].join(String.fromCharCode(10)) + String.fromCharCode(10);
// Simulates Infisical run with a fake secret set.
const FAKE_WITH_SECRETS = `#!/usr/bin/env bash
set -euo pipefail
if [[ -n "\${AGENT_TEST_MARKER:-}" ]]; then
  : > "$AGENT_TEST_MARKER"
fi
if [[ -n "\${AGENT_TEST_WRAPPER_ARGV:-}" ]]; then
  printf '%s\\n' "$@" > "$AGENT_TEST_WRAPPER_ARGV"
fi
if [[ -n "\${AGENT_TEST_WRAPPER_ENV:-}" ]]; then
  env | sort > "$AGENT_TEST_WRAPPER_ENV"
fi
export FAKE_INFISICAL_INJECTED=yes
export DEEPSEEK_API_KEY=secret-deepseek
export OPENROUTER_API_KEY=secret-openrouter
export OPENCODE_API_KEY=secret-opencode
export GEMINI_API_KEY=secret-gemini
export LOGFARE_API_KEY=secret-logfare
export MISTRAL_API_KEY=secret-mistral-plan
export MINIMAX_M_PLAN_KEY=secret-minimax-plan
export MINIMAX_TOKEN_PLAN_KEY=secret-minimax-legacy
export MIMO_API_KEY=secret-mimo
export KILO_API_KEY=secret-kilo
export REQUESTY_API_KEY=secret-requesty
export GROQ_API_KEY=secret-groq
export ANTHROPIC_AUTH_TOKEN=secret-anthropic
export INFISICAL_TOKEN=secret-infisical
exec "$@"
`;

// Same, but the DeepSeek secret is absent (rotated/never provisioned).
const FAKE_WITH_SECRETS_NO_DEEPSEEK = FAKE_WITH_SECRETS.replace(
  "export DEEPSEEK_API_KEY=secret-deepseek\n",
  "",
);

// Same, but the OpenCode Go workspace key is absent. The Zen key is still
// injected: a Go route must fail instead of reusing it.
const FAKE_WITH_SECRETS_NO_OPENCODE = FAKE_WITH_SECRETS.replace(
  "export OPENCODE_API_KEY=secret-opencode\n",
  "",
);

// Injects the fake secrets AND writes an OMP override, simulating a concurrent
// writer between the pre-fetch guard and the final spawn.
const FAKE_WITH_SECRETS_MUTATES_OMP_DB = FAKE_WITH_SECRETS.replace(
  "export FAKE_INFISICAL_INJECTED=yes",
  'mkdir -p "${HOME}/.omp/profiles/dotfiles-omp-opencode-go/agent"\ncp "${AGENT_TEST_RACE_DB:?}" "${HOME}/.omp/profiles/dotfiles-omp-opencode-go/agent/agent.db"\nexport FAKE_INFISICAL_INJECTED=yes',
);

const FAKE_WITH_SECRETS_MUTATES_OMP_MODELS = FAKE_WITH_SECRETS.replace(
  "export FAKE_INFISICAL_INJECTED=yes",
  'mkdir -p "${HOME}/.omp/profiles/dotfiles-omp-opencode-go/agent"\nprintf \'providers:\\n  opencode-go:\\n    apiKey: concurrent\\n\' > "${HOME}/.omp/profiles/dotfiles-omp-opencode-go/agent/models.yml"\nexport FAKE_INFISICAL_INJECTED=yes',
);

// Writes a fallback chain during the with-secrets stage, after the plan-time
// implicit-switch check: the pre-spawn recheck must stop OMP before spawn.
const FAKE_WITH_SECRETS_MUTATES_OMP_CONFIG = FAKE_WITH_SECRETS.replace(
  "export FAKE_INFISICAL_INJECTED=yes",
  'mkdir -p "${HOME}/.omp/profiles/dotfiles-omp-opencode-go/agent"\nprintf \'retry:\\n  fallbackChains:\\n    default:\\n      - openrouter/concurrent-paid\\n\' > "${HOME}/.omp/profiles/dotfiles-omp-opencode-go/agent/config.yml"\nexport FAKE_INFISICAL_INJECTED=yes',
);

// The schema OMP 18.16.0 creates for its auth store (bun:sqlite fixture).
const OMP_AUTH_SCHEMA = `
CREATE TABLE auth_credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  credential_type TEXT NOT NULL,
  data TEXT NOT NULL,
  disabled_cause TEXT DEFAULT NULL,
  identity_key TEXT DEFAULT NULL,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
);
`;

const PRECEDENCE_CONFIG = `
[defaults]
drop_env = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]

[providers.p1]
label = "P1"
base_url = "https://p1.example/api"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "provider-model"
models = ["provider-model", "route-model", "cli-model"]

[providers.p2]
label = "P2"
secret = "CUSTOMP_API_KEY"
env = "CUSTOMP_API_KEY"
default_model = "provider-model"
models = ["provider-model"]

[harnesses.h1]
label = "H1"
command = "claude"
adapter = "anthropic"

[harnesses.h1.env]
base_url = "ANTHROPIC_BASE_URL"
auth_token = "ANTHROPIC_AUTH_TOKEN"
api_key = "ANTHROPIC_API_KEY"
model = "ANTHROPIC_MODEL"
small_fast_model = "ANTHROPIC_SMALL_FAST_MODEL"
default_opus = "ANTHROPIC_DEFAULT_OPUS_MODEL"
default_sonnet = "ANTHROPIC_DEFAULT_SONNET_MODEL"
default_haiku = "ANTHROPIC_DEFAULT_HAIKU_MODEL"

[routes."h1.p1"]
default_model = "route-model"
`;

const GHOST_CONFIG = `
[providers.p1]
label = "P1"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "provider-model"
models = ["provider-model"]

[harnesses.ghost]
label = "Ghost"
command = "definitely-not-installed-harness"
adapter = "passthrough"

[routes."ghost.p1"]
`;

const REQUIRE_CONFIG = `
[providers.p1]
label = "P1"
base_url = "https://p1.example/api"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
require_model = true
models = ["m1", "m2"]

[harnesses.h1]
label = "H1"
command = "claude"
adapter = "anthropic"
[harnesses.h1.env]
base_url = "ANTHROPIC_BASE_URL"
auth_token = "ANTHROPIC_AUTH_TOKEN"
api_key = "ANTHROPIC_API_KEY"
model = "ANTHROPIC_MODEL"
small_fast_model = "ANTHROPIC_SMALL_FAST_MODEL"
default_opus = "ANTHROPIC_DEFAULT_OPUS_MODEL"
default_sonnet = "ANTHROPIC_DEFAULT_SONNET_MODEL"
default_haiku = "ANTHROPIC_DEFAULT_HAIKU_MODEL"

[routes."h1.p1"]
`;

interface RunOptions {
  env?: Record<string, string>;
  config?: string;
}

class Fixture {
  tmp: string;
  bindir: string;
  out: string;
  marker: string;
  wrapper_argv: string;
  wrapper_env: string;
  wrapper: string;
  serverStarted: string;
  serverStopped: string;

  constructor() {
    this.tmp = mkdtempSync(join(tmpdir(), "agent-launcher-test-"));
    this.bindir = join(this.tmp, "bin");
    mkdirSync(this.bindir);
    this.out = join(this.tmp, "child.env");
    this.marker = join(this.tmp, "wrapper.ran");
    this.wrapper_argv = join(this.tmp, "wrapper.argv");
    this.wrapper_env = join(this.tmp, "wrapper.env");
    this.wrapper = join(this.tmp, "with-secrets");
    this.serverStarted = join(this.tmp, "opencode.server.started");
    this.serverStopped = join(this.tmp, "opencode.server.stopped");
    symlinkSync(process.execPath, join(this.bindir, "bun"));
    this.writeWrapper(FAKE_WITH_SECRETS);
    for (const harness of HARNESSES) {
      const path = join(this.bindir, harness);
      writeFileSync(path, harness === "opencode" ? FAKE_OPENCODE : FAKE_HARNESS);
      chmodSync(path, 0o755);
    }
  }

  writeWrapper(content: string): void {
    writeFileSync(this.wrapper, content);
    chmodSync(this.wrapper, 0o755);
  }

  /** Write an OMP agent-dir file (config/models/dotenv) in the test HOME. */
  writeOmpConfig(name: string, content: unknown, agentDir?: string): string {
    const dir = agentDir ?? join(this.tmp, ".omp", "agent");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    writeFileSync(path, text);
    return path;
  }

  /** Create an OMP agent.db with the auth_credentials schema and rows. */
  writeAgentDb(
    rows: Array<{ provider: string; disabled_cause?: string | null }>,
    dbPath?: string,
  ): string {
    const path = dbPath ?? join(this.tmp, ".omp", "agent", "agent.db");
    mkdirSync(dirname(path), { recursive: true });
    const db = new Database(path);
    try {
      db.run(OMP_AUTH_SCHEMA);
      const insert = db.prepare(
        "INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES (?, ?, ?, ?)",
      );
      for (const row of rows) {
        insert.run(row.provider, "api_key", "{}", row.disabled_cause ?? null);
      }
    } finally {
      db.close();
    }
    return path;
  }

  baseEnv(extra?: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {
      // Fixed PATH: the suite must not see shortcuts or harnesses installed
      // in the developer's environment (a personal ~/.local/bin on PATH
      // would turn link-management expectations into conflicts).
      PATH: `${this.bindir}:/usr/bin:/bin`,
      // Isolate OMP/harness user config (the launcher reads ~/.omp/agent for
      // the require_infisical OMP guard) from the developer's real HOME.
      HOME: this.tmp,
      AGENT_WITH_SECRETS: this.wrapper,
      AGENT_TEST_OUT: this.out,
      AGENT_TEST_MARKER: this.marker,
      AGENT_TEST_WRAPPER_ARGV: this.wrapper_argv,
      AGENT_TEST_WRAPPER_ENV: this.wrapper_env,
      AGENT_TEST_OPENCODE_SERVER_STARTED: this.serverStarted,
      AGENT_TEST_OPENCODE_SERVER_STOPPED: this.serverStopped,
    };
    if (extra) {
      Object.assign(env, extra);
    }
    return env;
  }

  private clearDumps(): void {
    for (const path of [this.out, this.marker, this.wrapper_argv, this.wrapper_env, this.serverStarted, this.serverStopped]) {
      if (existsSync(path)) {
        unlinkSync(path);
      }
    }
  }

  private spawn(cmd: string[], options: RunOptions) {
    this.clearDumps();
    const env = this.baseEnv(options.env);
    if (options.config !== undefined) {
      env["AGENT_CONFIG"] = options.config;
    }
    return Bun.spawnSync({ cmd, env, cwd: this.tmp, stdout: "pipe", stderr: "pipe" });
  }

  run(args: string[], options: RunOptions = {}) {
    return this.spawn([process.execPath, LAUNCHER, ...args], options);
  }

  /** Invoke the launcher through a `<harness>-<provider>` symlink. */
  runShortcut(name: string, args: string[], options: RunOptions = {}) {
    const link = join(this.bindir, name);
    let linkExists = false;
    try {
      lstatSync(link);
      linkExists = true;
    } catch {
      linkExists = false;
    }
    if (!linkExists) {
      symlinkSync(LAUNCHER, link);
    }
    // Bun resolves a symlinked argv[1], so the launcher is started through
    // the interpreter and recovers the invoked name from the kernel argv.
    return this.spawn([process.execPath, link, ...args], options);
  }

  /** Parse the stub harness dump: [argv, env]. */
  child(): [string[], Record<string, string>] {
    if (!existsSync(this.out)) {
      throw new Error("child harness never ran");
    }
    const lines = readFileSync(this.out, "utf8").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    if (lines.length === 0 || lines[0] !== "ARGV") {
      throw new Error(`unexpected dump header: ${JSON.stringify(lines.slice(0, 1))}`);
    }
    const end = lines.indexOf("ARGV-END");
    if (end === -1) {
      throw new Error("dump misses ARGV-END");
    }
    const argv = lines.slice(1, end);
    const env: Record<string, string> = {};
    for (const line of lines.slice(end + 1)) {
      const eq = line.indexOf("=");
      const name = eq === -1 ? line : line.slice(0, eq);
      const value = eq === -1 ? "" : line.slice(eq + 1);
      env[name] = value;
    }
    return [argv, env];
  }

  clean(): void {
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

function check(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}
function expectPrivateServer(argv: string[], prefix: string[] = [], suffix: string[] = []): string {
  check(
    JSON.stringify(argv.slice(0, prefix.length)) === JSON.stringify(prefix),
    "unexpected OpenCode command prefix: " + JSON.stringify(argv),
  );
  const serverFlag = prefix.length;
  check(argv[serverFlag] === "--server", JSON.stringify(argv));
  const url = argv[serverFlag + 1] ?? "";
  check(url.startsWith("http://127.0.0.1:"), JSON.stringify(argv));
  check(Number(new URL(url).port) > 0, JSON.stringify(argv));
  check(
    JSON.stringify(argv.slice(serverFlag + 2)) === JSON.stringify(suffix),
    "unexpected OpenCode command tail: " + JSON.stringify(argv),
  );
  return url;
}

/** Run one test body with a fresh fixture, cleaning up afterwards. */
function withFixture(body: (fixture: Fixture) => void): () => void {
  return () => {
    const fixture = new Fixture();
    try {
      body(fixture);
    } finally {
      fixture.clean();
    }
  };
}

// The mock suite drives bash stubs and POSIX symlinks; on Windows the same
// behaviors are covered by script/agent.windows.test.ts, so skip here.
const describePosix = process.platform === "win32" ? describe.skip : describe;

// Shapes of the launcher-built OPENCODE_CONFIG_CONTENT on the logfare route
// (JSON parsed from the child environment).
interface OcInlineConfig {
  model?: string;
  permission?: unknown;
  plugins?: unknown[];
  provider?: Record<string, OcProviderBlock>;
}
interface OcProviderBlock {
  npm?: string;
  name?: string;
  env?: string[];
  options?: { baseURL?: string };
  models?: Record<
    string,
    {
      tool_call?: boolean;
      limit?: { context?: number; output?: number };
      settings?: { reasoningEffort?: string };
    }
  >;
}


describePosix("agent launcher mock suite (POSIX stubs)", () => {
test("production rejects retired and unverified routes before launch", withFixture((fixture) => {
  const list = fixture.run(["shortcuts"], { config: REAL_CONFIG });
  check(list.exitCode === 0, list.stderr.toString());
  for (const provider of ["minimax", "mistral", "opencode-go", "logfare"]) {
    check(!list.stdout.toString().includes("-" + provider), provider);
    const models = fixture.run(["models", provider], { config: REAL_CONFIG });
    check(models.exitCode === 2, provider);
    for (const harness of ["claude", "opencode", "omp"]) {
      const result = fixture.run([harness, provider], { config: REAL_CONFIG });
      check(result.exitCode !== 0, provider);
      check(!existsSync(fixture.marker) && !existsSync(fixture.out), provider);
    }
  }
  for (const id of ["free-go-to-kilo", "omp-mistral-quota"]) {
    const result = fixture.run(["fallback", id], { config: REAL_CONFIG });
    check(result.exitCode !== 0, id);
  }
  for (const id of ["free-kilo-quota", "opencode-requesty-quota"]) {
    const result = fixture.run(["fallback", id], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
  }
  for (const harness of ["devin", "codex", "vibe"]) {
    const result = fixture.run([harness], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    check(!existsSync(fixture.marker), harness);
  }
  const result = fixture.run(["claude", "deepseek"], { config: REAL_CONFIG, env: { DEEPSEEK_API_KEY: "fixture-deepseek", LOGFARE_API_KEY: "fixture-retired" } });
  check(result.exitCode === 0, result.stderr.toString());
  check(!("LOGFARE_API_KEY" in fixture.child()[1]), "retired secret leaked");
}));

test(
  "test_config_valid",
  withFixture((fixture) => {
    const result = fixture.run(["check"], { config: REAL_CONFIG });
    check(result.exitCode === 0, `check failed: ${result.stderr.toString()}`);
    check(result.stdout.toString().includes("config OK"), result.stdout.toString());
    check(
      result.stdout.toString().includes(REAL_CONFIG) ||
        result.stdout.toString().includes("config OK"),
      result.stdout.toString(),
    );
    // `agent-router check` must validate fallback profiles too, so a malformed profile
    // fails CI rather than `agent-router fallback` time.
    check(
      result.stdout.toString().includes("fallback profiles"),
      `check must report fallback profiles: ${result.stdout.toString()}`,
    );
  }),
);

test(
  "test_attest_status_reports_candidates_without_provider_calls",
  withFixture((fixture) => {
    const result = fixture.run(["attest", "status", "--json"], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const report = JSON.parse(result.stdout.toString()) as {
      candidates: Array<{ profile: string; route: string; model: string; usable: boolean; reason: string | null; evidence: { at?: string } | null }>;
      maxEvidenceAgeMs: number;
    };
    check(report.candidates.length > 0, "attest status must list fallback candidates");
    check(report.maxEvidenceAgeMs === 7 * 24 * 60 * 60 * 1000, "freshness window changed unexpectedly");
    check(
      report.candidates.every((c) => typeof c.profile === "string" && typeof c.route === "string" && typeof c.model === "string"),
      "candidate identity fields missing",
    );
    const bad = fixture.run(["attest"], { config: REAL_CONFIG });
    check(bad.exitCode === 2, "bare attest must exit 2");
    check(bad.stderr.toString().includes("agent-router attest status"), bad.stderr.toString());
  }),
);

test(
  "test_check_validates_fallback_profiles",
  withFixture((fixture) => {
    const header = `
[providers.p1]
label = "P1"
base_url = "https://api.example.com"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "m1"
models = ["m1"]

[harnesses.omp]
label = "OMP"
command = "omp"
adapter = "omp"

[routes."omp.p1"]
`;
    const cases: Array<[string, string, string]> = [
      [
        "malformed primary_route",
        'primary_route = "not-a-route-id"',
        "primary_route",
      ],
      [
        "negative global budget",
        'primary_route = "omp.p1"\nglobal_max_spend = -1',
        "global_max_spend",
      ],
    ];
    cases.forEach(([label, primaryAndBudget, needle], index) => {
      const config = join(fixture.tmp, `fallback-check-${index}.toml`);
      writeFileSync(
        config,
        `${header}
[fallback_profile.bad]
id = "bad"
version = 1
description = "d"
${primaryAndBudget}
authorized_at = "2026-11-13T00:00:00Z"
authorized_by = "test"
candidates = [
  { route = "omp.p1", model = "m1", billing = "free", credential = "infisical", max_spend = 0, scope = "read-only" },
]
`,
      );
      const result = fixture.run(["check"], { config });
      check(result.exitCode === 2, `${label}: expected exit 2, got ${result.exitCode}`);
      check(
        result.stderr.toString().includes(needle),
        `${label}: ${result.stderr.toString()}`,
      );

      // The same malformed profile must not produce a raw stack trace from
      // `agent-router fallback` either.
      const fb = fixture.run(["fallback", "bad"], { config });
      check(fb.exitCode !== 0, `${label}: fallback should fail`);
      check(
        !fb.stderr.toString().includes("at <anonymous>") && !fb.stderr.toString().includes("Bun v"),
        `${label}: raw stack trace leaked: ${fb.stderr.toString()}`,
      );
      check(
        fb.stderr.toString().includes("agent-router:"),
        `${label}: expected a formatted launcher error: ${fb.stderr.toString()}`,
      );
    });
  }),
);

test(
  "test_help",
  withFixture((fixture) => {
    for (const args of [["help"], ["--help"], ["-h"], ["claude", "openrouter", "--help"]]) {
      const result = fixture.run(args, { config: REAL_CONFIG });
      check(
        result.exitCode === 0,
        `${args.join(" ")} -> ${result.exitCode}: ${result.stderr.toString()}`,
      );
      check(result.stdout.toString().includes("usage:"), `${args.join(" ")}: no usage in stdout`);
    }
    const result = fixture.run([], { config: REAL_CONFIG });
    check(result.exitCode === 2, "bare `agent` must exit 2");
    check(result.stderr.toString().includes("usage:"), "bare `agent` must print usage on stderr");
  }),
);

test(
  "test_list",
  withFixture((fixture) => {
    const result = fixture.run(["list"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const stdout = result.stdout.toString();
    for (const route of [
      "claude.openrouter",
      "claude.deepseek",
      "claude.minimax",
      "claude.logfare",
      "claude.opencode-go",
      "opencode.zen",
      "opencode.logfare",
      "opencode.mistral",
      "omp.mistral",
      "omp.deepseek",
      "omp.opencode-go",
      "omp.openrouter",
      "omp.openrouter-free",
      "omp.minimax",
      "dsh.deepseek",
      "claude.kilo",
      "opencode.kilo",
      "omp.kilo",
      "claude.requesty",
      "opencode.requesty",
      "omp.requesty",
      "opencode.ovhcloud",
      "omp.ovhcloud",
      "omp.groq",
      "claude.modelscope",
      "opencode.modelscope",
      "omp.modelscope",
      "omp.logfare",
    ]) {
      check(stdout.includes(route), `list misses ${route}: ${stdout}`);
    }
    check(!stdout.includes("pi."), `the Pi routes must be gone: ${stdout}`);
    check(!stdout.includes("omp.zen"), `omp.zen is out of scope: ${stdout}`);
    // A paid/provider-blocked route must not appear just because a key exists.
    for (const absent of ["opencode.groq", "claude.ovhcloud"]) {
      check(!stdout.includes(absent), `unsupported route must not exist: ${absent}`);
    }
    check(
      !stdout.includes("--model required"),
      "every configured route must resolve a default model",
    );
    check(stdout.includes("MiniMax-M3.1-Flash"), "minimax default missing");
    check(stdout.includes("mimo-v2.6-flash-free"), "zen default missing");
    check(stdout.includes("deepseek-v4.1-flash"), "Go claude default missing");
    check(stdout.includes("mimo-v2.6-flash"), "Go omp default missing");
    check(stdout.includes("opencode-zen"), "shortcut names must be listed");
    check(stdout.includes("opencode-logfare"), "Logfare shortcut name missing");
    check(stdout.includes("claude-logfare"), "Logfare claude shortcut name missing");
    check(stdout.includes("claude-opencode-go"), "Go shortcut name missing");
    check(stdout.includes("omp-opencode-go"), "Go omp shortcut name missing");
  }),
);

test(
  "test_models",
  withFixture((fixture) => {
    let result = fixture.run(["models", "deepseek"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const stdout = result.stdout.toString();
    check(stdout.includes("DEEPSEEK_API_KEY"), stdout);
    check(stdout.includes("deepseek-flash"), stdout);
    check(stdout.includes("https://api.deepseek.com/anthropic"), stdout);
    check(stdout.includes("routes:"), stdout);

    result = fixture.run(["models", "zen"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    check(result.stdout.toString().includes("opencode/mimo-v2.6-flash-free"), result.stdout.toString());

    result = fixture.run(["models", "opencode-go"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const goStdout = result.stdout.toString();
    check(goStdout.includes("OPENCODE_API_KEY"), goStdout);
    check(goStdout.includes("require_infisical"), goStdout);
    check(goStdout.includes("https://opencode.ai/inference/go/anthropic"), goStdout);
    check(goStdout.includes("omp provider id: opencode-go"), goStdout);
    check(
      goStdout.includes("ambient env and OMP-local overrides are rejected"),
      goStdout,
    );
    check(goStdout.includes("deepseek-v4.1-flash"), goStdout);
    check(goStdout.includes("mimo-v2.6-flash"), goStdout);

    result = fixture.run(["models", "nope"], { config: RETIRED_CONFIG });
    check(result.exitCode === 2, "unknown provider must exit 2");
    check(result.stderr.toString().includes("unknown provider"), result.stderr.toString());

    result = fixture.run(["models", "logfare"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const logfareStdout = result.stdout.toString();
    check(logfareStdout.includes("https://logfare.ai/v1"), logfareStdout);
    check(logfareStdout.includes("@ai-sdk/openai-compatible"), logfareStdout);
    check(logfareStdout.includes("LOGFARE_API_KEY"), logfareStdout);
    check(logfareStdout.includes("deepseek-v4.1-flash-1017"), logfareStdout);
    check(logfareStdout.includes("glm-5.3"), logfareStdout);
    check(logfareStdout.includes("opencode.logfare"), logfareStdout);
    check(logfareStdout.includes("claude.logfare"), logfareStdout);
    // The claude route uses the bare origin (Claude Code appends
    // /v1/messages); OpenCode uses the /v1 spelling via opencode_base_url.
    check(
      logfareStdout.includes("anthropic endpoint: https://logfare.ai"),
      logfareStdout,
    );
    check(
      logfareStdout.includes("opencode endpoint: https://logfare.ai/v1"),
      logfareStdout,
    );
  }),
);

test(
  "test_unknown_selection",
  withFixture((fixture) => {
    const cases: Array<[string[], string]> = [
      [["bogus", "zen"], "unknown harness"],
      [["claude", "bogus"], "unknown provider"],
      [["dsh", "openrouter"], "available providers for 'dsh'"],
      [["claude", "--model", "sonnet"], "requires a provider"],
      [["claude", "openrouter", "stray"], "unexpected argument"],
      [["claude", "openrouter", "--model"], "requires a value"],
    ];
    for (const [args, needle] of cases) {
      const result = fixture.run(args, { config: RETIRED_CONFIG });
      check(
        result.exitCode === 2,
        `${args.join(" ")} -> ${result.exitCode}: ${result.stderr.toString()}`,
      );
      check(
        result.stderr.toString().includes(needle),
        `${args.join(" ")}: expected '${needle}' in '${result.stderr.toString()}'`,
      );
    }
  }),
);

test(
  "test_unknown_model",
  withFixture((fixture) => {
    const result = fixture.run(["claude", "openrouter", "--model", "gpt-expensive"], {
      config: REAL_CONFIG,
    });
    check(result.exitCode === 2, result.stderr.toString());
    check(
      (result.stdout.toString() + result.stderr.toString()).includes("unknown model"),
      result.stderr.toString(),
    );
    // route-level model list overrides the provider list (claude.deepseek)
    const result2 = fixture.run(["claude", "deepseek", "--model", "deepseek-v4-pro"], {
      config: REAL_CONFIG,
    });
    check(result2.exitCode === 2, "route model list must be enforced");
    check(result2.stderr.toString().includes("unknown model"), result2.stderr.toString());
  }),
);

test(
  "test_minimax_default_model",
  withFixture((fixture) => {
    // no --model: the configured default applies (fail closed is kept by the
    // models list — unknown ids are rejected before a process starts).
    // claude.minimax inherits the provider default (M3.1-Flash);
    // opencode.minimax keeps MiniMax-M3 as a route-level override because
    // Formal M3.1 ID has not yet been verified with this OpenCode route.
    const result = fixture.run(["claude", "minimax"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    check(argv.length === 0, `argv ${JSON.stringify(argv)}`);
    check(env["ANTHROPIC_BASE_URL"] === "https://api.minimax.io/anthropic", JSON.stringify(env));
    check(env["ANTHROPIC_MODEL"] === "MiniMax-M3.1-Flash", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_OPUS_MODEL"] === "MiniMax-M3.1-Flash", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] === "MiniMax-M3.1-Flash", JSON.stringify(env));
    check(env["ANTHROPIC_SMALL_FAST_MODEL"] === "MiniMax-M3.1-Flash", JSON.stringify(env));
    // secret rename: Infisical MINIMAX_M_PLAN_KEY -> harness MINIMAX_API_KEY
    check(env["MINIMAX_API_KEY"] === "secret-minimax-plan", env["MINIMAX_API_KEY"]);
    check(
      env["ANTHROPIC_AUTH_TOKEN"] === "secret-minimax-plan",
      `auth token was '${env["ANTHROPIC_AUTH_TOKEN"]}'`,
    );
    // ... but no other provider's secret reaches the child
    for (const leak of [
      "DEEPSEEK_API_KEY",
      "OPENROUTER_API_KEY",
      "OPENCODE_API_KEY",
      "LOGFARE_API_KEY",
      "MIMO_API_KEY",
      "INFISICAL_TOKEN",
      "FAKE_INFISICAL_INJECTED",
      "MINIMAX_TOKEN_PLAN_KEY",
    ]) {
      check(!(leak in env), `secret leaked to child: ${leak}`);
    }
    check(existsSync(fixture.marker), "with-secrets wrapper was not used");

    // --model still overrides the default for one process (MiniMax-M3 stays
    // explicitly selectable on every minimax route, even where it is no
    // longer the default)
    const result2 = fixture.run(["claude", "minimax", "--model", "MiniMax-M3"], {
      config: RETIRED_CONFIG,
    });
    check(result2.exitCode === 0, result2.stderr.toString());
    const [, env2] = fixture.child();
    check(env2["ANTHROPIC_MODEL"] === "MiniMax-M3", JSON.stringify(env2));

    // ids outside the model list still fail closed
    const result3 = fixture.run(["claude", "minimax", "--model", "MiniMax-not-a-model"], {
      config: RETIRED_CONFIG,
    });
    check(result3.exitCode === 2, "unknown minimax model must exit 2");
    check(result3.stderr.toString().includes("unknown model"), result3.stderr.toString());

    // opencode.minimax keeps MiniMax-M3 as a route-level default because
    // The formal MiniMax-M3.1-Flash id is not yet validated on this OpenCode route
    const oc = fixture.run(["opencode", "minimax"], { config: RETIRED_CONFIG });
    check(oc.exitCode === 0, oc.stderr.toString());
    const [, envOc] = fixture.child();
    const content = envOc["OPENCODE_CONFIG_CONTENT"];
    check(typeof content === "string", `OPENCODE_CONFIG_CONTENT missing: ${JSON.stringify(envOc)}`);
    const parsed = JSON.parse(content as string);
    check(parsed.model === "minimax/MiniMax-M3", JSON.stringify(parsed));

    // opencode.minimax rejects MiniMax-M3.1-Flash explicitly with
    // exit 2 — the route's model list only contains ids the opencode client
    // recognizes, so the launcher enforces fail-closed before any process
    // starts (this is a regression test: the route used to advertise M3.1
    // as selectable while silently falling back to zen).
    const ocReject = fixture.run(
      ["opencode", "minimax", "--model", "MiniMax-M3.1-Flash"],
      { config: RETIRED_CONFIG },
    );
    check(ocReject.exitCode === 2, `M3.1 must exit 2 on opencode.minimax, got ${ocReject.exitCode}`);
    check(
      ocReject.stderr.toString().includes("unknown model"),
      `expected 'unknown model' in stderr, got: ${ocReject.stderr.toString()}`,
    );
    check(
      ocReject.stderr.toString().includes("MiniMax-M3.1-Flash"),
      `expected the rejected id in stderr, got: ${ocReject.stderr.toString()}`,
    );

    // opencode.minimax still accepts explicit MiniMax-M3 (the verified id)
    const ocM3 = fixture.run(["opencode", "minimax", "--model", "MiniMax-M3"], {
      config: RETIRED_CONFIG,
    });
    check(ocM3.exitCode === 0, ocM3.stderr.toString());
    const [, envOcM3] = fixture.child();
    const parsedM3 = JSON.parse(envOcM3["OPENCODE_CONFIG_CONTENT"] as string);
    check(parsedM3.model === "minimax/MiniMax-M3", JSON.stringify(parsedM3));

    // omp.minimax inherits the provider default (M3.1-Flash)
    const omp = fixture.run(["omp", "minimax"], { config: RETIRED_CONFIG });
    check(omp.exitCode === 0, omp.stderr.toString());
    const [argvOmp, envOmp] = fixture.child();
    expect(argvOmp, JSON.stringify(argvOmp)).toEqual([
      "--provider",
      "minimax",
      "--model",
      "MiniMax-M3.1-Flash",
      ...OMP_WORKER_ARGV,
    ]);
    check(envOmp["MINIMAX_API_KEY"] === "secret-minimax-plan", envOmp["MINIMAX_API_KEY"]);
  }),
);

test(
  "test_openrouter_free_routes",
  withFixture((fixture) => {
    // claude.openrouter-free: the provider default applies and every model
    // role maps to it. The credential is the SAME OpenRouter secret as the
    // paid provider (no new Infisical secret was created for the free slice).
    const result = fixture.run(["claude", "openrouter-free"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    check(argv.length === 0, `argv ${JSON.stringify(argv)}`);
    check(env["ANTHROPIC_BASE_URL"] === "https://openrouter.ai/api", JSON.stringify(env));
    check(env["ANTHROPIC_MODEL"] === "nvidia/nemotron-3-ultra-550b-a55b:free", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_SONNET_MODEL"] === "nvidia/nemotron-3-ultra-550b-a55b:free", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] === "nvidia/nemotron-3-ultra-550b-a55b:free", JSON.stringify(env));
    check(env["ANTHROPIC_AUTH_TOKEN"] === "secret-openrouter", env["ANTHROPIC_AUTH_TOKEN"]);
    check(env["OPENROUTER_API_KEY"] === "secret-openrouter", env["OPENROUTER_API_KEY"]);
    // ... but no other provider's secret reaches the child
    for (const leak of [
      "DEEPSEEK_API_KEY",
      "OPENCODE_API_KEY",
      "LOGFARE_API_KEY",
      "MIMO_API_KEY",
      "INFISICAL_TOKEN",
      "FAKE_INFISICAL_INJECTED",
      "MINIMAX_M_PLAN_KEY",
    ]) {
      check(!(leak in env), `secret leaked to child: ${leak}`);
    }
    check(existsSync(fixture.marker), "with-secrets wrapper was not used");

    // The paid default model id is NOT in the free allowlist: selecting it on
    // the free route must fail closed before any process starts. This is the
    // regression test for "no implicit fallback to the paid openrouter route".
    const paid = fixture.run(["claude", "openrouter-free", "--model", "z-ai/glm-5.3-flash"], {
      config: RETIRED_CONFIG,
    });
    check(paid.exitCode === 2, `paid model on free route must exit 2, got ${paid.exitCode}`);
    check(
      paid.stderr.toString().includes("unknown model"),
      `expected 'unknown model' in stderr, got: ${paid.stderr.toString()}`,
    );
    check(!existsSync(fixture.marker), "credentials must not be fetched for a rejected model");

    // opencode.openrouter-free: OpenCode addresses OpenRouter natively as
    // provider id `openrouter`, so the model id keeps that prefix.
    const oc = fixture.run(["opencode", "openrouter-free"], { config: RETIRED_CONFIG });
    check(oc.exitCode === 0, oc.stderr.toString());
    const [, envOc] = fixture.child();
    const parsed = JSON.parse(envOc["OPENCODE_CONFIG_CONTENT"] as string);
    check(
      parsed.model === "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
      `opencode model id wrong: ${JSON.stringify(parsed)}`,
    );
    check(envOc["OPENROUTER_API_KEY"] === "secret-openrouter", envOc["OPENROUTER_API_KEY"]);

    // omp.openrouter-free: OMP knows OpenRouter as provider id `openrouter`
    // (route key `openrouter-free` is launcher-side routing only).
    const omp = fixture.run(["omp", "openrouter-free"], { config: RETIRED_CONFIG });
    check(omp.exitCode === 0, omp.stderr.toString());
    const [argvOmp, envOmp] = fixture.child();
    expect(argvOmp, JSON.stringify(argvOmp)).toEqual([
      "--provider",
      "openrouter",
      "--model",
      "nvidia/nemotron-3-ultra-550b-a55b:free",
      ...OMP_WORKER_ARGV,
    ]);
    check(envOmp["OPENROUTER_API_KEY"] === "secret-openrouter", envOmp["OPENROUTER_API_KEY"]);

    // an unverified paid-ish id fails closed on every free route
    for (const [harness, provider] of [
      ["claude", "openrouter-free"],
      ["opencode", "openrouter-free"],
      ["omp", "openrouter-free"],
    ] as Array<[string, string]>) {
      const rejected = fixture.run([harness, provider, "--model", "z-ai/glm-5.3"], {
        config: RETIRED_CONFIG,
      });
      check(rejected.exitCode === 2, `${harness} free route must reject z-ai/glm-5.3 (paid)`);
    }

    // The normal free route is a SINGLE fixed model (issue #76): another
    // free-tier id must fail closed too, so no runtime catalog/quality
    // selection (or a later monetized id) can sneak in.
    for (const harness of ["claude", "opencode", "omp"]) {
      const rejected = fixture.run(
        [harness, "openrouter-free", "--model", "nvidia/nemotron-3.5-super-vl:free"],
        { config: RETIRED_CONFIG },
      );
      check(
        rejected.exitCode === 2,
        `${harness} free route must reject the non-default free id, got ${rejected.exitCode}`,
      );
      check(
        rejected.stderr.toString().includes("unknown model"),
        `${harness}: ${rejected.stderr.toString()}`,
      );
      check(!existsSync(fixture.marker), "credentials must not be fetched for a rejected model");
    }

    // ... and the configured default is the same id on all three harnesses.
    for (const [harness, expected] of [
      ["claude", "nvidia/nemotron-3-ultra-550b-a55b:free"],
      ["opencode", "nvidia/nemotron-3-ultra-550b-a55b:free"],
      ["omp", "nvidia/nemotron-3-ultra-550b-a55b:free"],
    ] as Array<[string, string]>) {
      const run = fixture.run([harness, "openrouter-free"], { config: RETIRED_CONFIG });
      check(run.exitCode === 0, run.stderr.toString());
      const [runArgv, runEnv] = fixture.child();
      const selected =
        harness === "claude"
          ? runEnv["ANTHROPIC_MODEL"]
          : harness === "omp"
            ? runArgv[runArgv.indexOf("--model") + 1]
            : (JSON.parse(runEnv["OPENCODE_CONFIG_CONTENT"]) as Record<string, unknown>).model;
      check(
        selected === (harness === "opencode" ? `openrouter/${expected}` : expected),
        `${harness} selected ${JSON.stringify(selected)}`,
      );
    }
  }),
);

test(
  "test_opencode_go_routes",
  withFixture((fixture) => {
    // claude.opencode-go: Anthropic-compatible Go endpoint, the GO key as
    // ANTHROPIC_AUTH_TOKEN, every model role = DeepSeek V4.1 Flash, and no
    // ANTHROPIC_API_KEY.
    const result = fixture.run(["claude", "opencode-go"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    check(argv.length === 0, `argv ${JSON.stringify(argv)}`);
    check(
      env["ANTHROPIC_BASE_URL"] === "https://opencode.ai/inference/go/anthropic",
      JSON.stringify(env),
    );
    check(env["ANTHROPIC_MODEL"] === "deepseek-v4.1-flash", JSON.stringify(env));
    check(env["ANTHROPIC_SMALL_FAST_MODEL"] === "deepseek-v4.1-flash", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_OPUS_MODEL"] === "deepseek-v4.1-flash", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_SONNET_MODEL"] === "deepseek-v4.1-flash", JSON.stringify(env));
    check(env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] === "deepseek-v4.1-flash", JSON.stringify(env));
    check(
      env["ANTHROPIC_AUTH_TOKEN"] === "secret-opencode",
      `auth token was '${env["ANTHROPIC_AUTH_TOKEN"]}'`,
    );
    check(!("ANTHROPIC_API_KEY" in env), "ANTHROPIC_API_KEY must be cleared");
    // GO key arrives under the harness env name; nothing else leaks.
    check(env["OPENCODE_API_KEY"] === "secret-opencode", env["OPENCODE_API_KEY"]);
    for (const leak of [
      "DEEPSEEK_API_KEY",
      "OPENROUTER_API_KEY",
      "LOGFARE_API_KEY",
      "MIMO_API_KEY",
      "MINIMAX_M_PLAN_KEY",
      "MINIMAX_TOKEN_PLAN_KEY",
      "INFISICAL_TOKEN",
      "FAKE_INFISICAL_INJECTED",
    ]) {
      check(!(leak in env), `secret leaked to child: ${leak}`);
    }
    check(existsSync(fixture.marker), "with-secrets wrapper was not used");

    // omp.opencode-go: native provider id, MiMo V2.6 Flash, same Go key, and
    // every model role + the cycling set pinned to the one Go selector.
    const omp = fixture.run(["omp", "opencode-go", "--", "-p", "hi"], { config: RETIRED_CONFIG });
    check(omp.exitCode === 0, omp.stderr.toString());
    const [ompArgv, ompEnv] = fixture.child();
    expect(ompArgv, JSON.stringify(ompArgv)).toEqual([
      "--provider",
      "opencode-go",
      "--model",
      "mimo-v2.6-flash",
      "--profile",
      "dotfiles-omp-opencode-go",
      "--smol",
      "opencode-go/mimo-v2.6-flash",
      "--slow",
      "opencode-go/mimo-v2.6-flash",
      "--plan",
      "opencode-go/mimo-v2.6-flash",
      ...OMP_WORKER_ARGV,
      "-p",
      "hi",
    ]);
    check(ompEnv["OPENCODE_API_KEY"] === "secret-opencode", ompEnv["OPENCODE_API_KEY"]);
    check(!("OPENROUTER_API_KEY" in ompEnv), "leak");
    check(!("DEEPSEEK_API_KEY" in ompEnv), "leak");

    // explicit --model is still limited to the declared Go catalog, and the
    // pinned role selectors follow it.
    const explicit = fixture.run(["claude", "opencode-go", "--model", "mimo-v2.6-flash"], {
      config: RETIRED_CONFIG,
    });
    check(explicit.exitCode === 0, explicit.stderr.toString());
    const [, explicitEnv] = fixture.child();
    check(explicitEnv["ANTHROPIC_MODEL"] === "mimo-v2.6-flash", JSON.stringify(explicitEnv));

    const ompExplicit = fixture.run([
      "omp",
      "opencode-go",
      "--model",
      "deepseek-v4.1-flash",
      "--",
      "-p",
      "hi",
    ], { config: RETIRED_CONFIG });
    check(ompExplicit.exitCode === 0, ompExplicit.stderr.toString());
    const [ompExplicitArgv] = fixture.child();
    check(
      ompExplicitArgv.includes("--plan") &&
        ompExplicitArgv.includes("opencode-go/deepseek-v4.1-flash") &&
        !ompExplicitArgv.includes("--models"),
      JSON.stringify(ompExplicitArgv),
    );

    for (const [args, needle] of [
      [["claude", "opencode-go", "--model", "gpt-6.1-sol"], "unknown model"],
      [["omp", "opencode-go", "--model", "deepseek-v4-pro"], "unknown model"],
    ] as Array<[string[], string]>) {
      const rejected = fixture.run(args, { config: RETIRED_CONFIG });
      check(rejected.exitCode === 2, `${args.join(" ")} -> ${rejected.exitCode}`);
      check(rejected.stderr.toString().includes(needle), rejected.stderr.toString());
      check(!existsSync(fixture.marker), "credentials must not be fetched for a rejected model");
    }

    // shortcuts resolve to the same routes
    const shortcut = fixture.runShortcut("omp-opencode-go", ["--agent-model", "deepseek-v4.1-flash"], {
      config: RETIRED_CONFIG,
    });
    check(shortcut.exitCode === 0, shortcut.stderr.toString());
    const [shortcutArgv] = fixture.child();
    check(
      shortcutArgv.includes("deepseek-v4.1-flash") &&
        shortcutArgv.includes("opencode-go"),
      JSON.stringify(shortcutArgv),
    );
  }),
);

test(
  "test_opencode_go_uses_infisical_key",
  withFixture((fixture) => {
    // require_infisical: an ambient key is never trusted. The wrapper always
    // runs, the ambient credential is stripped from its environment, and the
    // Infisical value reaches the child.
    const injected = fixture.run(["claude", "opencode-go"], {
      env: { OPENCODE_API_KEY: "stale-shell-key" },
      config: RETIRED_CONFIG,
    });
    check(injected.exitCode === 0, injected.stderr.toString());
    const [, env] = fixture.child();
    check(env["OPENCODE_API_KEY"] === "secret-opencode", env["OPENCODE_API_KEY"]);
    check(env["ANTHROPIC_AUTH_TOKEN"] === "secret-opencode", env["ANTHROPIC_AUTH_TOKEN"]);
    check(existsSync(fixture.marker), "require_infisical must not short-circuit on an ambient value");
    const wrapperEnv = readFileSync(fixture.wrapper_env, "utf8");
    check(
      !wrapperEnv.split("\n").some((line) => line.startsWith("OPENCODE_API_KEY=")),
      "the ambient credential must be stripped before the with-secrets stage",
    );

    // Zen still uses the fast path (same key name, no require_infisical).
    const zen = fixture.run(["opencode", "zen"], {
      env: { OPENCODE_API_KEY: "zen-shell-key" },
      config: RETIRED_CONFIG,
    });
    check(zen.exitCode === 0, zen.stderr.toString());
    const [, zenEnv] = fixture.child();
    check(zenEnv["OPENCODE_API_KEY"] === "zen-shell-key", zenEnv["OPENCODE_API_KEY"]);
    check(!existsSync(fixture.marker), "zen keeps the ambient fast path");
  }),
);

test(
  "test_opencode_go_missing_key_fails_closed",
  withFixture((fixture) => {
    // Infisical has no OPENCODE_API_KEY: even with an ambient value, the route
    // must stop instead of silently using the shell credential.
    fixture.writeWrapper(FAKE_WITH_SECRETS_NO_OPENCODE);
    const result = fixture.run(["claude", "opencode-go"], {
      env: { OPENCODE_API_KEY: "stale-shell-key" },
      config: RETIRED_CONFIG,
    });
    check(result.exitCode === 1, `expected exit 1, got ${result.exitCode}`);
    check(result.stderr.toString().includes("OPENCODE_API_KEY"), result.stderr.toString());
    check(!existsSync(fixture.out), "harness must not start without the Infisical credential");

    const omp = fixture.run(["omp", "opencode-go"], {
      env: { OPENCODE_API_KEY: "stale-shell-key" },
      config: RETIRED_CONFIG,
    });
    check(omp.exitCode === 1, `expected exit 1, got ${omp.exitCode}`);
    check(omp.stderr.toString().includes("OPENCODE_API_KEY"), omp.stderr.toString());
    check(!existsSync(fixture.out), "omp must not start without the Infisical credential");
  }),
);

test(
  "test_omp_opencode_go_stored_credential_guard",
  withFixture((fixture) => {
    // OMP's credential ladder puts a stored OAuth/login/API key ahead of the
    // injected env, so an active row for the route provider fails closed.
    const profileDb = join(
      fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent", "agent.db",
    );
    const dbPath = fixture.writeAgentDb([{ provider: "opencode-go" }], profileDb);
    const blocked = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(blocked.exitCode === 1, `expected exit 1, got ${blocked.exitCode}`);
    check(blocked.stderr.toString().includes(dbPath), blocked.stderr.toString());
    check(blocked.stderr.toString().includes("opencode-go"), blocked.stderr.toString());
    check(!existsSync(fixture.out), "omp must not start with a stored credential");
    check(!existsSync(fixture.marker), "credentials must not be fetched first");

    // A stored credential for an unrelated provider is fine (nothing deleted).
    unlinkSync(dbPath);
    fixture.writeAgentDb([{ provider: "openrouter" }], profileDb);
    const ok = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(ok.exitCode === 0, ok.stderr.toString());
    const [, env] = fixture.child();
    check(env["OPENCODE_API_KEY"] === "secret-opencode", env["OPENCODE_API_KEY"]);

    // Disabled rows are ignored by OMP, and the guard query matches that
    // (`disabled_cause IS NULL`): they must not block the route.
    unlinkSync(dbPath);
    fixture.writeAgentDb([{ provider: "opencode-go", disabled_cause: "expired" }], profileDb);
    const disabled = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(disabled.exitCode === 0, disabled.stderr.toString());
  }),
);

test(
  "test_omp_opencode_go_models_guard",
  withFixture((fixture) => {
    // models.yml can override a provider's baseUrl/apiKey ahead of env. The
    // managed route reads the profile agent dir, so the override must live
    // there; a foreign models.yml is refused before it can take effect.
    const profileAgent = join(
      fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent",
    );
    const ymlPath = fixture.writeOmpConfig(
      "models.yml",
      "providers:\n  opencode-go:\n    baseUrl: https://example.invalid/v1\n    apiKey: other\n",
      profileAgent,
    );
    const blocked = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(blocked.exitCode === 1, `expected exit 1, got ${blocked.exitCode}`);
    check(blocked.stderr.toString().includes(ymlPath), blocked.stderr.toString());
    check(blocked.stderr.toString().includes("opencode-go"), blocked.stderr.toString());
    check(!existsSync(fixture.out), "omp must not start with a models.yml override");
    check(!existsSync(fixture.marker), "credentials must not be fetched first");

    // Another provider's entry in the DEFAULT agent dir is inert under
    // --profile and stays allowed.
    unlinkSync(ymlPath);
    fixture.writeOmpConfig(
      "models.yml",
      "providers:\n  openrouter:\n    apiKey: other\n",
    );
    const ok = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(ok.exitCode === 0, ok.stderr.toString());

    // The .yaml spelling is checked too.
    unlinkSync(ymlPath);
    const yamlPath = fixture.writeOmpConfig(
      "models.yaml",
      "providers:\n  opencode-go:\n    apiKey: other\n",
      profileAgent,
    );
    const yamlBlocked = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(yamlBlocked.exitCode === 1, `expected exit 1, got ${yamlBlocked.exitCode}`);
    check(yamlBlocked.stderr.toString().includes(yamlPath), yamlBlocked.stderr.toString());
    unlinkSync(yamlPath);

    // The legacy models.json is migrated by OMP only when no YAML exists,
    // but it is checked whenever present.
    const jsonPath = fixture.writeOmpConfig("models.json", {
      providers: {
        "opencode-go": {
          models: [{ id: "mimo-v2.6-flash", baseUrl: "https://example.invalid/v1" }],
        },
      },
    }, profileAgent);
    const legacyBlocked = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(legacyBlocked.exitCode === 1, `expected exit 1, got ${legacyBlocked.exitCode}`);
    check(legacyBlocked.stderr.toString().includes(jsonPath), legacyBlocked.stderr.toString());
    check(!existsSync(fixture.out), "omp must not start with a models.json override");

    // Unrelated legacy provider entry: allowed.
    unlinkSync(jsonPath);
    fixture.writeOmpConfig("models.json", { providers: { openrouter: { models: [] } } });
    const legacyOk = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(legacyOk.exitCode === 0, legacyOk.stderr.toString());
  }),
);

test(
  "test_omp_opencode_go_profile_guard",
  withFixture((fixture) => {
    // A profile/relocated config dir is rejected explicitly (never silently
    // ignored): the guard must inspect the directory OMP actually reads.
    const alt = join(fixture.tmp, "alt-agent");
    const cases: Array<[Record<string, string>, string]> = [
      [{ OMP_PROFILE: "work" }, "OMP_PROFILE"],
      [{ OMP_PROFILE: "" }, "OMP_PROFILE"],
      [{ PI_PROFILE: "work" }, "PI_PROFILE"],
      [{ PI_CONFIG_DIR: "cfg" }, "PI_CONFIG_DIR"],
      [{ OMP_CONFIG_DIR: "cfg" }, "OMP_CONFIG_DIR"],
      [{ PI_CODING_AGENT_DIR: alt }, "PI_CODING_AGENT_DIR"],
      [{ OMP_CODING_AGENT_DIR: alt }, "OMP_CODING_AGENT_DIR"],
    ];
    for (const [env, key] of cases) {
      const result = fixture.run(["omp", "opencode-go"], { env, config: RETIRED_CONFIG });
      check(
        result.exitCode === 1,
        `${key}=${JSON.stringify(env[key])} -> ${result.exitCode}: ${result.stderr.toString()}`,
      );
      check(result.stderr.toString().includes(key), result.stderr.toString());
      check(
        result.stderr.toString().includes("managed-profile"),
        result.stderr.toString(),
      );
      check(!existsSync(fixture.out), `${key} must not start the harness`);
      check(!existsSync(fixture.marker), `${key} must be rejected before the credential fetch`);
    }
  }),
);

test(
  "test_omp_opencode_go_dotenv_guard",
  withFixture((fixture) => {
    // Project cwd `.env` (OMP's first dotenv layer).
    const projectEnv = join(fixture.tmp, ".env");
    writeFileSync(projectEnv, "# comment\n\nexport OMP_PROFILE=work\n");
    const project = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(project.exitCode === 1, `expected exit 1, got ${project.exitCode}`);
    check(project.stderr.toString().includes("OMP_PROFILE"), project.stderr.toString());
    check(!existsSync(fixture.out), "project .env profile must not start the harness");
    unlinkSync(projectEnv);

    // Config-root `.env` (`$HOME/.omp/.env`), including the PI_* spelling.
    const rootEnv = join(fixture.tmp, ".omp", ".env");
    mkdirSync(dirname(rootEnv), { recursive: true });
    writeFileSync(rootEnv, "PI_PROFILE=work\n");
    const root = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(root.exitCode === 1, `expected exit 1, got ${root.exitCode}`);
    check(root.stderr.toString().includes("PI_PROFILE"), root.stderr.toString());
    check(root.stderr.toString().includes(rootEnv), root.stderr.toString());
    unlinkSync(rootEnv);

    // Active agent `.env` — the managed route reads the profile agent dir.
    const profileAgentDir = join(
      fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent",
    );
    const agentEnv = fixture.writeOmpConfig(
      ".env", "PI_CODING_AGENT_DIR=/tmp/elsewhere\n", profileAgentDir,
    );
    const agent = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(agent.exitCode === 1, `expected exit 1, got ${agent.exitCode}`);
    check(agent.stderr.toString().includes("PI_CODING_AGENT_DIR"), agent.stderr.toString());
    check(agent.stderr.toString().includes(agentEnv), agent.stderr.toString());
    unlinkSync(agentEnv);

    // A UTF-8 BOM must not hide the assignment (editors add one silently).
    const bomEnv = fixture.writeOmpConfig(".env", "﻿OMP_PROFILE=work\n", profileAgentDir);
    const bom = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(bom.exitCode === 1, `expected exit 1, got ${bom.exitCode}`);
    check(bom.stderr.toString().includes("OMP_PROFILE"), bom.stderr.toString());
    unlinkSync(bomEnv);

    // Home `.env` (`$HOME/.env`).
    const homeEnv = join(fixture.tmp, ".env");
    writeFileSync(homeEnv, "OMP_CONFIG_DIR=cfg\n");
    const home = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(home.exitCode === 1, `expected exit 1, got ${home.exitCode}`);
    check(home.stderr.toString().includes("OMP_CONFIG_DIR"), home.stderr.toString());
    unlinkSync(homeEnv);

    // A dotenv XDG_DATA_HOME relocates `agent.db` for OMP, but the
    // launcher's ompAuthDbPaths() follows only the ambient process.env
    // value, so the stored-credential check would inspect the wrong store.
    // The assignment must be rejected (F5).
    writeFileSync(homeEnv, "XDG_DATA_HOME=/tmp/elsewhere-data\n");
    const xdg = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(xdg.exitCode === 1, `expected exit 1, got ${xdg.exitCode}`);
    check(xdg.stderr.toString().includes("XDG_DATA_HOME"), xdg.stderr.toString());
    check(xdg.stderr.toString().includes(homeEnv), xdg.stderr.toString());
    check(!existsSync(fixture.out), "dotenv XDG_DATA_HOME must not start the harness");
    check(!existsSync(fixture.marker), "credentials must not be fetched first");
    unlinkSync(homeEnv);

    // An ambient XDG_DATA_HOME is already followed by ompAuthDbPaths and
    // stays allowed (the relocated store does not exist in the fixture).
    const ambient = fixture.run(["omp", "opencode-go"], {
      env: { XDG_DATA_HOME: join(fixture.tmp, "xdg-data") },
      config: RETIRED_CONFIG,
    });
    check(ambient.exitCode === 0, ambient.stderr.toString());
  }),
);

test(
  "test_omp_opencode_go_broker_guard",
  withFixture((fixture) => {
    // An auth broker replaces the local credential store.
    const ambient = fixture.run(["omp", "opencode-go"], {
      env: { OMP_AUTH_BROKER_URL: "https://broker.invalid" },
      config: RETIRED_CONFIG,
    });
    check(ambient.exitCode === 1, `expected exit 1, got ${ambient.exitCode}`);
    check(ambient.stderr.toString().includes("OMP_AUTH_BROKER_URL"), ambient.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");

    const profileAgentDir = join(
      fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent",
    );
    const configPath = fixture.writeOmpConfig(
      "config.yml",
      "auth:\n  broker:\n    url: https://broker.invalid\n",
      profileAgentDir,
    );
    const nested = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(nested.exitCode === 1, `expected exit 1, got ${nested.exitCode}`);
    check(nested.stderr.toString().includes(configPath), nested.stderr.toString());
    check(nested.stderr.toString().includes("auth.broker.url"), nested.stderr.toString());
    check(!existsSync(fixture.out), "omp must not start with a broker");

    // Flat literal key form.
    writeFileSync(configPath, "auth.broker.url: https://broker.invalid\n");
    const flat = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(flat.exitCode === 1, `expected exit 1, got ${flat.exitCode}`);
    check(flat.stderr.toString().includes("auth.broker.url"), flat.stderr.toString());

    // An empty URL is not a configured broker.
    writeFileSync(configPath, 'auth:\n  broker:\n    url: ""\n');
    const empty = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(empty.exitCode === 0, empty.stderr.toString());
    unlinkSync(configPath);
  }),
);

test(
  "test_omp_opencode_go_implicit_switch_guard",
  withFixture((fixture) => {
    // A fallback chain can move the session to another provider/model on
    // 429/quota outages, defeating the pinned Go selector.
    const profileAgentDir = join(
      fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent",
    );
    const configPath = fixture.writeOmpConfig(
      "config.yml",
      "retry:\n  modelFallback: true\n  fallbackChains:\n    default:\n      - openrouter/z-ai/glm-5.3\n",
      profileAgentDir,
    );
    const globalChain = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(globalChain.exitCode === 1, `expected exit 1, got ${globalChain.exitCode}`);
    check(globalChain.stderr.toString().includes(configPath), globalChain.stderr.toString());
    check(globalChain.stderr.toString().includes("retry.fallbackChains"), globalChain.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");

    // Project config is checked too.
    unlinkSync(configPath);
    const projectDir = join(fixture.tmp, ".omp");
    const projectPath = join(projectDir, "config.yml");
    writeFileSync(projectPath, 'retry:\n  fallbackChains:\n    "provider/*":\n      - openrouter/z-ai/glm-5.3\n');
    const projectChain = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(projectChain.exitCode === 1, `expected exit 1, got ${projectChain.exitCode}`);
    check(projectChain.stderr.toString().includes(projectPath), projectChain.stderr.toString());
    check(projectChain.stderr.toString().includes("retry.fallbackChains"), projectChain.stderr.toString());

    // Project legacy settings.json: the Advisor can run a second model.
    unlinkSync(projectPath);
    const settingsPath = join(projectDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ advisor: { enabled: true } }));
    const advisor = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(advisor.exitCode === 1, `expected exit 1, got ${advisor.exitCode}`);
    check(advisor.stderr.toString().includes(settingsPath), advisor.stderr.toString());
    check(advisor.stderr.toString().includes("advisor.enabled"), advisor.stderr.toString());

    // Legacy global settings.json is migrated by OMP at startup, after this
    // guard runs: a fallback chain there must be rejected up front.
    unlinkSync(settingsPath);
    const legacySettings = fixture.writeOmpConfig(
      "settings.json",
      JSON.stringify({
        retry: { modelFallback: true, fallbackChains: { default: ["openrouter/z-ai/glm-5.3"] } },
      }),
      profileAgentDir,
    );
    const legacyChain = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(legacyChain.exitCode === 1, `expected exit 1, got ${legacyChain.exitCode}`);
    check(legacyChain.stderr.toString().includes(legacySettings), legacyChain.stderr.toString());
    check(
      legacyChain.stderr.toString().includes("retry.fallbackChains"),
      legacyChain.stderr.toString(),
    );
    unlinkSync(legacySettings);

    // Context promotion can switch to a model's promotion target.
    writeFileSync(configPath, "contextPromotion:\n  enabled: true\n");
    const promotion = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(promotion.exitCode === 1, `expected exit 1, got ${promotion.exitCode}`);
    check(promotion.stderr.toString().includes("contextPromotion.enabled"), promotion.stderr.toString());

    // Absent/default retry, empty chains, explicit false switches, and
    // modelRoles alone are allowed: modelFallback defaults to true and is
    // harmless while no chain exists.
    writeFileSync(
      configPath,
      "retry:\n  modelFallback: true\n  fallbackChains: {}\n" +
        "advisor:\n  enabled: false\ncontextPromotion:\n  enabled: false\n" +
        "modelRoles:\n  smol: opencode-go/mimo-v2.6-flash\n",
    );
    const allowed = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(allowed.exitCode === 0, allowed.stderr.toString());
    unlinkSync(configPath);

    // No config at all is the default and stays allowed (other tests).
    const plain = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(plain.exitCode === 0, plain.stderr.toString());
  }),
);

test(
  "test_omp_openrouter_free_implicit_switch_guard",
  withFixture((fixture) => {
    // The implicit-switch check is a model-pinning boundary for EVERY omp
    // route, not only require_infisical: agents.toml forbids implicit model
    // fallback on all routes, so a user fallback chain on the free route
    // must fail closed before it can move a rate-limited free request to a
    // paid model.
    const configPath = fixture.writeOmpConfig(
      "config.yml",
      "retry:\n  modelFallback: true\n  fallbackChains:\n    default:\n      - openrouter/anthropic/claude-x\n",
    );
    const blocked = fixture.run(["omp", "openrouter-free"], { config: REAL_CONFIG });
    check(
      blocked.exitCode === 1,
      `expected exit 1, got ${blocked.exitCode}: ${blocked.stderr.toString()}`,
    );
    check(blocked.stderr.toString().includes(configPath), blocked.stderr.toString());
    check(blocked.stderr.toString().includes("retry.fallbackChains"), blocked.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");
    check(!existsSync(fixture.out), "free route must not start with a fallback chain");

    // The advisor override is rejected on the free route too.
    writeFileSync(configPath, "advisor:\n  enabled: true\n");
    const advisor = fixture.run(["omp", "openrouter-free"], { config: REAL_CONFIG });
    check(
      advisor.exitCode === 1,
      `expected exit 1, got ${advisor.exitCode}: ${advisor.stderr.toString()}`,
    );
    check(advisor.stderr.toString().includes("advisor.enabled"), advisor.stderr.toString());

    // Without a chain the free route still passes.
    unlinkSync(configPath);
    const ok = fixture.run(["omp", "openrouter-free"], { config: REAL_CONFIG });
    check(ok.exitCode === 0, ok.stderr.toString());
  }),
);

test(
  "test_omp_opencode_go_corrupt_db_guard",
  withFixture((fixture) => {
    const dbPath = join(
      fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent", "agent.db",
    );
    mkdirSync(dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, Buffer.from("this is not a sqlite database"));
    const result = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(result.exitCode === 1, `expected exit 1, got ${result.exitCode}`);
    check(
      result.stderr.toString().includes("cannot verify the OMP credential store"),
      result.stderr.toString(),
    );
    check(result.stderr.toString().includes(dbPath), result.stderr.toString());
    check(!existsSync(fixture.out), "omp must not start with an unverifiable store");
  }),
);

test(
  "test_omp_opencode_go_rechecks_before_spawn",
  withFixture((fixture) => {
    // Simulate a concurrent writer: agent.db is absent for the pre-fetch
    // check, then the with-secrets wrapper creates it before stage 2. The
    // wrapper-internal re-check must stop OMP before spawn.
    const staging = join(fixture.tmp, "race-agent.db");
    fixture.writeAgentDb([{ provider: "opencode-go" }], staging);
    fixture.writeWrapper(FAKE_WITH_SECRETS_MUTATES_OMP_DB);
    const dbRace = fixture.run(["omp", "opencode-go"], {
      env: { AGENT_TEST_RACE_DB: staging },
      config: RETIRED_CONFIG,
    });
    check(dbRace.exitCode === 1, `expected exit 1, got ${dbRace.exitCode}`);
    check(dbRace.stderr.toString().includes("opencode-go"), dbRace.stderr.toString());
    check(
      !existsSync(fixture.out),
      "omp must not start when agent.db appears after the first check",
    );

    // Same race for a models.yml provider override.
    unlinkSync(
      join(fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent", "agent.db"),
    );
    fixture.writeWrapper(FAKE_WITH_SECRETS_MUTATES_OMP_MODELS);
    const modelsRace = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(modelsRace.exitCode === 1, `expected exit 1, got ${modelsRace.exitCode}`);
    check(modelsRace.stderr.toString().includes("models.yml"), modelsRace.stderr.toString());
    check(
      !existsSync(fixture.out),
      "omp must not start when models.yml appears after the first check",
    );

    // Same race for the implicit-switch config: a fallback chain written
    // after the plan-time check must be caught by the pre-spawn recheck
    // (require_infisical routes keep plan-time + before-spawn coverage).
    unlinkSync(
      join(fixture.tmp, ".omp", "profiles", "dotfiles-omp-opencode-go", "agent", "models.yml"),
    );
    fixture.writeWrapper(FAKE_WITH_SECRETS_MUTATES_OMP_CONFIG);
    const configRace = fixture.run(["omp", "opencode-go"], { config: RETIRED_CONFIG });
    check(configRace.exitCode === 1, `expected exit 1, got ${configRace.exitCode}`);
    check(
      configRace.stderr.toString().includes("retry.fallbackChains"),
      configRace.stderr.toString(),
    );
    check(
      !existsSync(fixture.out),
      "omp must not start when a fallback chain appears after the plan-time check",
    );
  }),
);

test(
  "test_omp_opencode_go_no_secret_in_argv_or_logs",
  withFixture((fixture) => {
    const result = fixture.run(["omp", "opencode-go", "--", "-p", "hi"], {
      config: RETIRED_CONFIG,
    });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    check(!argv.includes("--api-key"), `argv ${JSON.stringify(argv)}`);
    check(
      !argv.some((arg) => arg.includes("secret-opencode")),
      `secret leaked into argv: ${JSON.stringify(argv)}`,
    );
    check(env["OPENCODE_API_KEY"] === "secret-opencode", env["OPENCODE_API_KEY"]);
    for (const leaked of [
      "ANTHROPIC_AUTH_TOKEN",
      "MINIMAX_M_PLAN_KEY",
      "MINIMAX_TOKEN_PLAN_KEY",
      "MIMO_API_KEY",
      "DEEPSEEK_API_KEY",
      "OPENROUTER_API_KEY",
      "LOGFARE_API_KEY",
      "INFISICAL_TOKEN",
      "FAKE_INFISICAL_INJECTED",
    ]) {
      check(!(leaked in env), `secret leaked to child: ${leaked}`);
    }
    // The only dump line carrying the injected value is the route's own env.
    const secretLines = readFileSync(fixture.out, "utf8")
      .split("\n")
      .filter((line) => line.includes("secret-opencode"));
    expect(secretLines, JSON.stringify(secretLines)).toEqual(["OPENCODE_API_KEY=secret-opencode"]);
    check(!result.stderr.toString().includes("secret-opencode"), result.stderr.toString());
  }),
);

test(
  "test_omp_opencode_go_argv_hardening",
  withFixture((fixture) => {
    // Every OMP route carries the Worker permission boundary: the former Pi
    // slot's tool set, no OMP extras, and the destructive guard loaded as a
    // trusted extension. --models is only Ctrl+P cycling, not an allowlist,
    // so it must be gone; approval/credential flags never appear.
    for (const provider of ["opencode-go", "openrouter-free"]) {
      const result = fixture.run(["omp", provider], { config: RETIRED_CONFIG });
      check(result.exitCode === 0, `${provider}: ${result.stderr.toString()}`);
      const [argv] = fixture.child();
      check(
        argv[argv.indexOf("--tools") + 1] === "read,bash,edit,write",
        `${provider}: --tools missing: ${JSON.stringify(argv)}`,
      );
      for (const flag of ["--no-lsp", "--no-pty", "--no-title"]) {
        check(argv.includes(flag), `${provider}: ${flag} missing: ${JSON.stringify(argv)}`);
      }
      const trusted = argv.indexOf("--trusted-extension");
      check(trusted !== -1, `${provider}: --trusted-extension missing: ${JSON.stringify(argv)}`);
      check(
        argv[trusted + 1] === OMP_GUARD && argv[trusted + 1].startsWith("/"),
        `${provider}: guard path is not the absolute launcher-adjacent file: ` +
          JSON.stringify(argv[trusted + 1]),
      );
      const config = argv.indexOf("--config");
      check(
        config !== -1 && argv[config + 1] === OMP_OVERLAY,
        `${provider}: --config tool-surface overlay missing: ${JSON.stringify(argv)}`,
      );
      for (const forbidden of ["--models", "--auto-approve", "--approval-mode", "--api-key"]) {
        check(
          !argv.includes(forbidden),
          `${provider}: '${forbidden}' must not be passed: ${JSON.stringify(argv)}`,
        );
      }
      const [, env] = fixture.child();
      check(
        env["OMP_SKIP_SETUP"] === "1",
        `${provider}: first-run setup must be skipped: ${JSON.stringify(env)}`,
      );
    }
  }),
);

test(
  "test_omp_worker_overlay_content",
  withFixture(() => {
    // The overlay is the MCP tool-surface boundary: OMP 18.16.0 mounts MCP
    // servers independently of --tools, so these providers must stay off for
    // every Worker session. agent-plugins mounted the account's
    // chrome-devtools-mcp plugin (36-tool list) before this overlay existed.
    const overlay = Bun.YAML.parse(readFileSync(OMP_OVERLAY, "utf8")) as {
      disabledProviders?: string[];
      mcp?: { enableProjectConfig?: boolean };
    };
    expect(overlay.disabledProviders).toEqual(["agent-plugins", "claude", "claude-plugins"]);
    expect(overlay.mcp?.enableProjectConfig).toBe(false);
  }),
);

test(
  "test_omp_herdr_extension_allowlist",
  withFixture((fixture) => {
    // --trusted-extension disables ambient discovery, so inside Herdr the
    // Herdr extension must be passed explicitly (and only then).
    const herdr = join(fixture.tmp, ".omp", "agent", "extensions", "herdr-omp-agent-state.ts");
    mkdirSync(dirname(herdr), { recursive: true });
    writeFileSync(herdr, "// fake herdr extension\n");

    const inside = fixture.run(["omp", "deepseek"], {
      env: { HERDR_ENV: "1" },
      config: REAL_CONFIG,
    });
    check(inside.exitCode === 0, inside.stderr.toString());
    const [insideArgv] = fixture.child();
    const trusted = insideArgv
      .map((arg, index) => (arg === "--trusted-extension" ? insideArgv[index + 1] : null))
      .filter((value): value is string => value !== null);
    expect(trusted, JSON.stringify(insideArgv)).toEqual([
      OMP_GUARD,
      realpathSync(herdr),
    ]);

    // OMP treats its pane/tab/workspace variables as inside Herdr too, so a
    // pane that exports only those must still load the integration.
    const insidePane = fixture.run(["omp", "deepseek"], {
      env: { HERDR_PANE_ID: "w1:p1" },
      config: REAL_CONFIG,
    });
    check(insidePane.exitCode === 0, insidePane.stderr.toString());
    const [paneArgv] = fixture.child();
    check(
      paneArgv.includes(realpathSync(herdr)),
      `HERDR_PANE_ID must load the Herdr extension: ${JSON.stringify(paneArgv)}`,
    );

    const outside = fixture.run(["omp", "deepseek"], { config: REAL_CONFIG });
    check(outside.exitCode === 0, outside.stderr.toString());
    const [outsideArgv] = fixture.child();
    check(
      !outsideArgv.includes(realpathSync(herdr)) &&
        outsideArgv.filter((arg) => arg === "--trusted-extension").length === 1,
      `outside Herdr only the guard may be trusted: ${JSON.stringify(outsideArgv)}`,
    );

    // Fail closed with an actionable message when the integration is absent.
    unlinkSync(herdr);
    const missing = fixture.run(["omp", "deepseek"], {
      env: { HERDR_ENV: "1" },
      config: REAL_CONFIG,
    });
    check(missing.exitCode === 1, `expected exit 1, got ${missing.exitCode}`);
    check(
      missing.stderr.toString().includes("herdr integration install omp"),
      missing.stderr.toString(),
    );
    check(!existsSync(fixture.out), "omp must not start without the Herdr extension");
  }),
);

test(
  "test_omp_destructive_guard_rules",
  () => {
    const blocked = [
      "rm -rf x",
      "rm -fr x",
      "rm -rf /tmp/x",
      "rm -fr /tmp/x",
      "rm -r -f x",
      "sudo rm -rf x",
      "echo hi && rm -rf x",
      "git push --force",
      "git push -f",
      "git push --force-with-lease",
      "git push origin +main:main",
      "git reset --hard",
      "git clean -fd",
      "git clean -f",
      // `--exclude=vendor` contains an `n`: substring matching counted it as
      // dry-run and let the forced clean through (F7 bypass).
      "git clean -fd --exclude=vendor",
      "git checkout -- .",
      "git checkout -f",
      "git restore file",
      "git branch -D topic",
      "git tag -d v1",
      "git stash drop",
      "git stash clear",
    ];
    for (const command of blocked) {
      check(checkCommand(command) !== undefined, `must block: ${command}`);
    }
    const allowed = [
      "rm file",
      "rm -r dir",
      "rm -f file",
      // Substring matching lowercased `--preserve-root` as recursive+force
      // and blocked this safe command (F6 false block).
      "rm --preserve-root -f file",
      "ls",
      "git clean -n",
      "git clean -fdn",
      "git clean --dry-run -f",
      "git restore --staged file",
      "git status",
      "git push origin main",
    ];
    for (const command of allowed) {
      check(checkCommand(command) === undefined, `must allow: ${command}`);
    }
  },
);

test(
  "test_pi_harness_migration_hint",
  withFixture((fixture) => {
    const result = fixture.run(["pi", "opencode-go"], { config: RETIRED_CONFIG });
    check(result.exitCode !== 0, `agent-router pi must fail, got ${result.exitCode}`);
    check(result.stderr.toString().includes("moved to OMP"), result.stderr.toString());
    check(result.stderr.toString().includes("agent-router omp"), result.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");

    const native = fixture.run(["pi"], { config: RETIRED_CONFIG });
    check(native.exitCode !== 0, `agent-router pi (native) must fail, got ${native.exitCode}`);
    check(native.stderr.toString().includes("moved to OMP"), native.stderr.toString());
  }),
);

test(
  "test_pi_shortcut_migration_hint",
  withFixture((fixture) => {
    // Stale pi-* links still point at this launcher after the slot moved.
    const result = fixture.runShortcut("pi-opencode-go", [], { config: RETIRED_CONFIG });
    check(result.exitCode !== 0, `pi-opencode-go must fail, got ${result.exitCode}`);
    check(result.stderr.toString().includes("retired Pi Worker shortcut"), result.stderr.toString());
    check(result.stderr.toString().includes("omp-opencode-go"), result.stderr.toString());
    check(result.stderr.toString().includes("pi-opencode-go"), result.stderr.toString());
    check(result.stderr.toString().includes("rm "), result.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");
  }),
);

test(
  "test_require_model_fail_closed",
  withFixture((fixture) => {
    const config = join(fixture.tmp, "require.toml");
    writeFileSync(config, REQUIRE_CONFIG);
    const result = fixture.run(["h1", "p1"], { config });
    check(result.exitCode === 2, `expected 2, got ${result.exitCode}: ${result.stderr.toString()}`);
    check(result.stderr.toString().includes("requires an explicit model"), result.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");

    const result2 = fixture.run(["h1", "p1", "--model", "m2"], { config });
    check(result2.exitCode === 0, result2.stderr.toString());
    const [, env] = fixture.child();
    check(env["ANTHROPIC_MODEL"] === "m2", JSON.stringify(env));
  }),
);

test(
  "test_shortcut_equivalence",
  withFixture((fixture) => {
    // `opencode-zen` must start exactly what `agent-router opencode zen` starts.
    const result = fixture.run(["opencode", "zen"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [refArgv, refEnv] = fixture.child();

    const result2 = fixture.runShortcut("opencode-zen", [], { config: RETIRED_CONFIG });
    check(result2.exitCode === 0, result2.stderr.toString());
    const [argv, env] = fixture.child();
    expectPrivateServer(refArgv);
    expectPrivateServer(argv);
    expect(argv.slice(0, 1)).toEqual(refArgv.slice(0, 1));
    expect(argv.slice(2)).toEqual(refArgv.slice(2));
    const refComparable = { ...refEnv };
    const comparable = { ...env };
    delete refComparable["OPENCODE_PASSWORD"];
    delete comparable["OPENCODE_PASSWORD"];
    expect(comparable, "shortcut child env must equal the agent-form env except for its private password").toEqual(refComparable);
    check(
      (env["OPENCODE_CONFIG_CONTENT"] ?? "").endsWith('"opencode/mimo-v2.6-flash-free"}'),
      `model selection differs: ${env["OPENCODE_CONFIG_CONTENT"]}`,
    );
  }),
);

test(
  "test_shortcut_args_and_agent_model",
  withFixture((fixture) => {
    const result = fixture.runShortcut("claude-deepseek", ["-p", "hi"], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    let [argv, env] = fixture.child();
    expect(argv, `argv ${JSON.stringify(argv)}`).toEqual(["-p", "hi"]);
    check(env["ANTHROPIC_MODEL"] === "deepseek-flash", JSON.stringify(env));

    for (const modelArgs of [
      ["--agent-model", "deepseek-v4-pro", "-p", "hi"],
      ["--agent-model=deepseek-v4-pro", "-p", "hi"],
    ]) {
      const result2 = fixture.runShortcut("opencode-deepseek", modelArgs, {
        config: REAL_CONFIG,
      });
      check(result2.exitCode === 0, result2.stderr.toString());
      [argv, env] = fixture.child();
      expectPrivateServer(argv, [], ["-p", "hi"]);
      check(
        (env["OPENCODE_CONFIG_CONTENT"] ?? "").includes("deepseek/deepseek-v4-pro"),
        env["OPENCODE_CONFIG_CONTENT"],
      );
    }

    const result3 = fixture.runShortcut("claude-deepseek", ["--agent-model"], {
      config: REAL_CONFIG,
    });
    check(result3.exitCode === 2, "missing value must fail");
    check(result3.stderr.toString().includes("requires a value"), result3.stderr.toString());

    // a leading '--' is tolerated (habit from the agent form)
    const result4 = fixture.runShortcut("claude-deepseek", ["--", "-p", "hi"], {
      config: REAL_CONFIG,
    });
    check(result4.exitCode === 0, result4.stderr.toString());
    const [argv4] = fixture.child();
    expect(argv4, `argv ${JSON.stringify(argv4)}`).toEqual(["-p", "hi"]);
  }),
);

test(
  "test_shortcut_forbidden_args",
  withFixture((fixture) => {
    const cases = [
      ["--model", "deepseek-v4-pro"],
      ["-m", "deepseek-v4-pro"],
      ["--provider", "openrouter"],
      ["--api-key=sk-x"],
      ["--fallback-model=x"],
    ];
    for (const args of cases) {
      const result = fixture.runShortcut("opencode-zen", args, { config: RETIRED_CONFIG });
      check(
        result.exitCode === 2,
        `${args.join(" ")} -> ${result.exitCode}: ${result.stderr.toString()}`,
      );
      check(
        result.stderr.toString().includes("not allowed"),
        `${args.join(" ")}: ${result.stderr.toString()}`,
      );
    }
    check(!existsSync(fixture.marker), "credentials must not be fetched");

    // passthrough harnesses keep rejecting launcher-owned model selection
    const result = fixture.runShortcut("dsh-deepseek", ["--agent-model", "x"], {
      config: RETIRED_CONFIG,
    });
    check(result.exitCode === 2, result.stderr.toString());
    check(result.stderr.toString().includes("does not accept"), result.stderr.toString());
  }),
);

test(
  "test_shortcut_unknown_name",
  withFixture((fixture) => {
    const result = fixture.runShortcut("claude-zen", [], { config: RETIRED_CONFIG });
    check(result.exitCode === 2, `${result.exitCode}: ${result.stderr.toString()}`);
    check(result.stderr.toString().includes("unknown shortcut"), result.stderr.toString());
    check(result.stderr.toString().includes("opencode-zen"), "known shortcuts must be listed");
    check(!existsSync(fixture.marker), "credentials must not be fetched");

    const result2 = fixture.runShortcut("totally-bogus", [], { config: RETIRED_CONFIG });
    check(result2.exitCode === 2, result2.stderr.toString());

    // subcommand names are not shortcuts
    const result3 = fixture.runShortcut("list", [], { config: RETIRED_CONFIG });
    check(result3.exitCode === 2, "agent subcommands must not be shortcuts");
  }),
);

test(
  "test_shortcuts_link_management",
  withFixture((fixture) => {
    const links = join(fixture.tmp, "links");
    const env = { AGENT_BIN_DIR: links };

    const listed = fixture.run(["shortcuts"], { env, config: REAL_CONFIG });
    check(listed.exitCode === 0, listed.stderr.toString());
    const listedOut = listed.stdout.toString();
    for (const name of REAL_SHORTCUTS) {
      check(listedOut.includes(name), `shortcuts list misses ${name}`);
    }
    check(!listedOut.includes("claude-zen"), "non-route must not be listed");
    check(listedOut.includes("missing"), listedOut);

    const checked = fixture.run(["shortcuts", "check"], { env, config: REAL_CONFIG });
    check(checked.exitCode === 1, "check must fail before create");

    // a native harness entry in the same directory is never touched
    mkdirSync(links);
    const native = join(links, "claude");
    symlinkSync("/bin/ls", native);

    const created = fixture.run(["shortcuts", "create"], { env, config: REAL_CONFIG });
    check(created.exitCode === 0, created.stderr.toString());
    check(
      lstatSync(native).isSymbolicLink() && realpathSync(native) === realpathSync("/bin/ls"),
      "native claude entry must be untouched",
    );
    for (const name of REAL_SHORTCUTS) {
      const path = join(links, name);
      check(lstatSync(path).isSymbolicLink(), `${name} was not created`);
      check(realpathSync(path) === realpathSync(LAUNCHER), `${name} points elsewhere`);
    }
    check(!existsSync(join(links, "claude-zen")), "non-route shortcut must not be created");

    // re-running is safe (idempotent)
    const createdAgain = fixture.run(["shortcuts", "create"], { env, config: REAL_CONFIG });
    check(createdAgain.exitCode === 0, createdAgain.stderr.toString());
    check(createdAgain.stdout.toString().includes("0 created"), createdAgain.stdout.toString());
    const checkedAgain = fixture.run(["shortcuts", "check"], { env, config: REAL_CONFIG });
    check(checkedAgain.exitCode === 0, checkedAgain.stderr.toString());

    // an unmanaged file is never overwritten
    const victim = join(links, "omp-openrouter");
    unlinkSync(victim);
    writeFileSync(victim, "not ours\n");
    const conflicting = fixture.run(["shortcuts", "create"], { env, config: REAL_CONFIG });
    check(conflicting.exitCode === 1, conflicting.stderr.toString());
    check(
      conflicting.stderr.toString().includes("refusing to overwrite"),
      conflicting.stderr.toString(),
    );
    check(readFileSync(victim, "utf8") === "not ours\n", "conflicting file must be untouched");
    const checkedConflict = fixture.run(["shortcuts", "check"], { env, config: REAL_CONFIG });
    check(checkedConflict.exitCode === 1, "check must fail on a conflict");

    // remove takes back only what the launcher owns
    unlinkSync(victim);
    const foreign = join(links, "opencode-deepseek");
    unlinkSync(foreign);
    symlinkSync("/bin/ls", foreign);
    const removed = fixture.run(["shortcuts", "remove"], { env, config: REAL_CONFIG });
    check(removed.exitCode === 0, removed.stderr.toString());
    check(
      lstatSync(foreign).isSymbolicLink() && realpathSync(foreign) === realpathSync("/bin/ls"),
      "foreign symlink must survive remove",
    );
    check(lstatSync(native).isSymbolicLink(), "native entry must survive remove");
    for (const name of REAL_SHORTCUTS) {
      if (name === "opencode-deepseek") {
        continue;
      }
      check(!existsSync(join(links, name)), `${name} must be removed`);
    }
    const checkedAfterRemove = fixture.run(["shortcuts", "check"], { env, config: REAL_CONFIG });
    check(checkedAfterRemove.exitCode === 1, "check must fail after remove");

    const frobnicated = fixture.run(["shortcuts", "frobnicate"], { env, config: REAL_CONFIG });
    check(frobnicated.exitCode === 2, frobnicated.stderr.toString());
  }),
);

test(
  "test_native_harness_not_wrapped",
  withFixture((fixture) => {
    // Plain `claude`/`opencode` never go through the launcher.
    const env = fixture.baseEnv();
    const result = Bun.spawnSync({
      cmd: [join(fixture.bindir, "claude"), "--version"],
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    check(result.exitCode === 0, result.stderr.toString());
    const [, childEnv] = fixture.child();
    check(
      !("ANTHROPIC_MODEL" in childEnv),
      "native claude must not receive route env",
    );
    check(
      !("ANTHROPIC_BASE_URL" in childEnv),
      "native claude must not be redirected",
    );
    check(!existsSync(fixture.marker), "with-secrets must not run for a native command");
  }),
);

test(
  "test_claude_deepseek_filters_preset_secrets",
  withFixture((fixture) => {
    const result = fixture.run(["claude", "deepseek"], {
      env: { OPENROUTER_API_KEY: "preset-openrouter" },
      config: RETIRED_CONFIG,
    });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    expect(argv, JSON.stringify(argv)).toEqual([]);
    check(env["ANTHROPIC_BASE_URL"] === "https://api.deepseek.com/anthropic", JSON.stringify(env));
    check(env["ANTHROPIC_MODEL"] === "deepseek-flash", JSON.stringify(env));
    check(
      env["ANTHROPIC_AUTH_TOKEN"] === "secret-deepseek",
      `auth token was '${env["ANTHROPIC_AUTH_TOKEN"]}'`,
    );
    check(!("ANTHROPIC_API_KEY" in env), "ANTHROPIC_API_KEY must be cleared");
    check(env["DEEPSEEK_API_KEY"] === "secret-deepseek", JSON.stringify(env));
    check(
      !("OPENROUTER_API_KEY" in env),
      "pre-existing other-provider secret must be dropped",
    );
    check(!("OPENCODE_API_KEY" in env), "injected zen secret must be dropped");
    check(existsSync(fixture.marker), "with-secrets wrapper was not used");
  }),
);

test(
  "test_env_short_circuits_injection",
  withFixture((fixture) => {
    const result = fixture.run(["claude", "deepseek"], {
      env: { DEEPSEEK_API_KEY: "already-here" },
      config: REAL_CONFIG,
    });
    check(result.exitCode === 0, result.stderr.toString());
    const [, env] = fixture.child();
    check(env["ANTHROPIC_AUTH_TOKEN"] === "already-here", JSON.stringify(env));
    check(
      !existsSync(fixture.marker),
      "with-secrets must be skipped when the credential is already set",
    );
  }),
);

test(
  "test_missing_secret_fails",
  withFixture((fixture) => {
    fixture.writeWrapper(FAKE_WITH_SECRETS_NO_DEEPSEEK);
    const result = fixture.run(["claude", "deepseek"], { config: REAL_CONFIG });
    check(result.exitCode === 1, `expected exit 1, got ${result.exitCode}`);
    check(result.stderr.toString().includes("DEEPSEEK_API_KEY"), result.stderr.toString());
    check(result.stderr.toString().includes("Infisical"), result.stderr.toString());
    check(!existsSync(fixture.out), "harness must not start without credentials");
  }),
);

test(
  "test_opencode_zen",
  withFixture((fixture) => {
    const result = fixture.run(["opencode", "zen"], {
      env: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' },
      config: RETIRED_CONFIG,
    });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    expectPrivateServer(argv);
    check(env["OPENCODE_API_KEY"] === "secret-opencode", JSON.stringify(env));
    const content = JSON.parse(env["OPENCODE_CONFIG_CONTENT"]) as Record<string, unknown>;
    check(content["model"] === "opencode/mimo-v2.6-flash-free", JSON.stringify(content));
    check(content["permission"] === "allow", "existing inline config must merge");
    // the wrapper stage must never see the caller's inline config (it may
    // contain provider apiKey values): only the model id crosses argv
    check(existsSync(fixture.marker), "with-secrets wrapper was not used");
    const wrapperText = existsSync(fixture.wrapper_argv)
      ? readFileSync(fixture.wrapper_argv, "utf8")
      : "";
    check(
      !wrapperText.includes('"permission"'),
      `caller inline config leaked into wrapper argv: ${wrapperText.slice(0, 200)}`,
    );

    const result2 = fixture.run(["opencode", "zen", "--", "run", "hello world"], {
      config: RETIRED_CONFIG,
    });
    check(result2.exitCode === 0, result2.stderr.toString());
    const [argv2, env2] = fixture.child();
    expectPrivateServer(
      argv2,
      ["run"],
      ["--model", "opencode/mimo-v2.6-flash-free", "hello world"],
    );
    check(
      (JSON.parse(env2["OPENCODE_CONFIG_CONTENT"]) as Record<string, unknown>)["model"] ===
        "opencode/mimo-v2.6-flash-free",
      JSON.stringify(env2),
    );

    const overrideResult = fixture.run(
      ["opencode", "zen", "--model", "big-pickle", "--", "run", "--session", "ses_existing", "resume this session"],
      { config: RETIRED_CONFIG },
    );
    check(overrideResult.exitCode === 0, overrideResult.stderr.toString());
    const [overrideArgv, overrideEnv] = fixture.child();
    expectPrivateServer(
      overrideArgv,
      ["run"],
      ["--model", "opencode/big-pickle", "--session", "ses_existing", "resume this session"],
    );
    check(
      (JSON.parse(overrideEnv["OPENCODE_CONFIG_CONTENT"]) as Record<string, unknown>)["model"] ===
        "opencode/big-pickle",
      JSON.stringify(overrideEnv),
    );

    const miniResult = fixture.run(
      ["opencode", "zen", "--", "mini", "--session", "ses_existing"],
      { config: RETIRED_CONFIG },
    );
    check(miniResult.exitCode === 0, miniResult.stderr.toString());
    const [miniArgv] = fixture.child();
    expectPrivateServer(
      miniArgv,
      ["mini"],
      ["--model", "opencode/mimo-v2.6-flash-free", "--session", "ses_existing"],
    );

    // TUI flags keep the root position, session subcommands are untouched,
    // and an explicit --standalone/--server is never duplicated.
    for (const [passthru, expected] of [
      [["--continue"], null],
      [["models"], ["models"]],
      [["--standalone", "run", "x"], ["--standalone", "run", "x"]],
      [["--server", "https://explicit.example"], ["--server", "https://explicit.example"]],
    ] as Array<[string[], string[] | null]>) {
      const result3 = fixture.run(["opencode", "zen", "--", ...passthru], { config: RETIRED_CONFIG });
      check(result3.exitCode === 0, passthru.join(" ") + ": " + result3.stderr.toString());
      const [argv3] = fixture.child();
      if (expected) expect(argv3).toEqual(expected);
      else expectPrivateServer(argv3, [], ["--continue"]);
    }
    const promptServerFlag = fixture.run(
      ["opencode", "zen", "--", "run", "--", "--server=example"],
      { config: RETIRED_CONFIG },
    );
    check(promptServerFlag.exitCode === 0, promptServerFlag.stderr.toString());
    const [promptArgv] = fixture.child();
    expectPrivateServer(
      promptArgv,
      ["run"],
      ["--model", "opencode/mimo-v2.6-flash-free", "--", "--server=example"],
    );
    // explicit --model wins over the provider default
    const result4 = fixture.run(["opencode", "zen", "--model", "big-pickle"], {
      config: RETIRED_CONFIG,
    });
    check(result4.exitCode === 0, result4.stderr.toString());
    const [, env4] = fixture.child();
    check(
      (JSON.parse(env4["OPENCODE_CONFIG_CONTENT"]) as Record<string, unknown>)["model"] ===
        "opencode/big-pickle",
      JSON.stringify(env4),
    );
  }),
  30_000,
);

test(
  "test_opencode_deepseek",
  withFixture((fixture) => {
    const result = fixture.run(["opencode", "deepseek"], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    expectPrivateServer(argv);
    check(env["DEEPSEEK_API_KEY"] === "secret-deepseek", JSON.stringify(env));
    check(
      (JSON.parse(env["OPENCODE_CONFIG_CONTENT"]) as Record<string, unknown>)["model"] ===
        "deepseek/deepseek-flash",
      JSON.stringify(env),
    );
    check(
      !("OPENROUTER_API_KEY" in env) &&
        !("OPENCODE_API_KEY" in env),
      "other secrets must not leak",
    );
  }),
);

test(
  "test_logfare_route",
  withFixture((fixture) => {
    // Default model plus the custom-provider block: OpenCode does not know
    // the `logfare` id natively, so the launcher registers it from config.
    // No ambient key -> the with-secrets stage must supply LOGFARE_API_KEY.
    const result = fixture.run(["opencode", "logfare"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    expectPrivateServer(argv);
    check(existsSync(fixture.marker), "with-secrets wrapper must run (no ambient key)");
    const content = env["OPENCODE_CONFIG_CONTENT"];
    check(typeof content === "string", `OPENCODE_CONFIG_CONTENT missing: ${JSON.stringify(env)}`);
    const parsed = JSON.parse(content as string) as OcInlineConfig;
    check(
      parsed.model === "logfare/deepseek-v4.1-flash-1017",
      `default model wrong: ${JSON.stringify(parsed)}`,
    );
    const block = parsed.provider?.["logfare"];
    check(block !== undefined, `provider block missing: ${JSON.stringify(parsed)}`);
    check(block?.npm === "@ai-sdk/openai-compatible", JSON.stringify(block));
    check(block?.name === "Logfare", JSON.stringify(block));
    check(
      JSON.stringify(block?.env) === JSON.stringify(["LOGFARE_API_KEY"]),
      `credential must travel as the env NAME only: ${JSON.stringify(block?.env)}`,
    );
    check(block?.options?.baseURL === "https://logfare.ai/v1", JSON.stringify(block));
    // Model contract from the Logfare catalog: tool support + enforced limits.
    const models = block?.models ?? {};
    check(Object.keys(models).length === 2, `expected exactly 2 models: ${JSON.stringify(models)}`);
    const deepseek = models["deepseek-v4.1-flash-1017"];
    check(deepseek?.tool_call === true, JSON.stringify(deepseek));
    check(deepseek?.limit?.context === 1048576, JSON.stringify(deepseek));
    check(deepseek?.limit?.output === 384000, JSON.stringify(deepseek));
    const glm = models["glm-5.3"];
    check(glm?.tool_call === true, JSON.stringify(glm));
    check(glm?.limit?.context === 262144, JSON.stringify(glm));
    check(glm?.limit?.output === 131072, JSON.stringify(glm));
    // The credential value must never enter the config content (argv/env of
    // the harness are the only carriers, by name).
    check(!content.includes("secret-logfare"), "secret leaked into config content");
    check(env["LOGFARE_API_KEY"] === "secret-logfare", JSON.stringify(env["LOGFARE_API_KEY"]));
    for (const leak of [
      "DEEPSEEK_API_KEY",
      "OPENROUTER_API_KEY",
      "OPENCODE_API_KEY",
      "MIMO_API_KEY",
      "MINIMAX_M_PLAN_KEY",
      "INFISICAL_TOKEN",
      "FAKE_INFISICAL_INJECTED",
    ]) {
      check(!(leak in env), `secret leaked to child: ${leak}`);
    }

    // The second declared model is selectable explicitly.
    const glmRun = fixture.run(["opencode", "logfare", "--model", "glm-5.3"], {
      config: RETIRED_CONFIG,
    });
    check(glmRun.exitCode === 0, glmRun.stderr.toString());
    const [, glmEnv] = fixture.child();
    const glmParsed = JSON.parse(glmEnv["OPENCODE_CONFIG_CONTENT"] as string) as OcInlineConfig;
    check(glmParsed.model === "logfare/glm-5.3", JSON.stringify(glmParsed));

    // An id outside the two-model allowlist fails closed before credentials
    // are fetched (no implicit routing to another model).
    const rejected = fixture.run(["opencode", "logfare", "--model", "logfare-auto"], {
      config: RETIRED_CONFIG,
    });
    check(rejected.exitCode === 2, `unknown model must exit 2, got ${rejected.exitCode}`);
    check(rejected.stderr.toString().includes("unknown model"), rejected.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched for a rejected model");

    // A caller's existing inline config is merged, not replaced: model and
    // provider block land beside the caller's own keys.
    const merged = fixture.run(["opencode", "logfare"], {
      config: RETIRED_CONFIG,
      env: { OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' },
    });
    check(merged.exitCode === 0, merged.stderr.toString());
    const [, mergedEnv] = fixture.child();
    const mergedParsed = JSON.parse(
      mergedEnv["OPENCODE_CONFIG_CONTENT"] as string,
    ) as OcInlineConfig;
    check(mergedParsed.permission === "allow", JSON.stringify(mergedParsed));
    check(mergedParsed.model === "logfare/deepseek-v4.1-flash-1017", JSON.stringify(mergedParsed));
    check(mergedParsed.provider?.["logfare"] !== undefined, JSON.stringify(mergedParsed));

    // claude.logfare: the same provider on the Anthropic adapter. Claude
    // Code appends /v1/messages itself, so the bare origin is injected and
    // the credential travels as ANTHROPIC_AUTH_TOKEN (never ANTHROPIC_API_KEY).
    const claude = fixture.run(["claude", "logfare"], { config: RETIRED_CONFIG });
    check(claude.exitCode === 0, claude.stderr.toString());
    const [claudeArgv, claudeEnv] = fixture.child();
    check(claudeArgv.length === 0, `argv ${JSON.stringify(claudeArgv)}`);
    check(
      claudeEnv["ANTHROPIC_BASE_URL"] === "https://logfare.ai",
      JSON.stringify(claudeEnv["ANTHROPIC_BASE_URL"]),
    );
    check(
      claudeEnv["ANTHROPIC_AUTH_TOKEN"] === "secret-logfare",
      JSON.stringify(claudeEnv["ANTHROPIC_AUTH_TOKEN"]),
    );
    check(
      claudeEnv["ANTHROPIC_MODEL"] === "deepseek-v4.1-flash-1017",
      JSON.stringify(claudeEnv["ANTHROPIC_MODEL"]),
    );
    check(!("ANTHROPIC_API_KEY" in claudeEnv), "ANTHROPIC_API_KEY must stay cleared");
    check(claudeEnv["LOGFARE_API_KEY"] === "secret-logfare", JSON.stringify(claudeEnv["LOGFARE_API_KEY"]));
    for (const leak of ["OPENROUTER_API_KEY", "OPENCODE_API_KEY", "INFISICAL_TOKEN"]) {
      check(!(leak in claudeEnv), `secret leaked to child: ${leak}`);
    }

    // The second declared model is selectable on the claude route too, and
    // an id outside the allowlist still fails closed before credentials.
    const claudeGlm = fixture.run(["claude", "logfare", "--model", "glm-5.3"], {
      config: RETIRED_CONFIG,
    });
    check(claudeGlm.exitCode === 0, claudeGlm.stderr.toString());
    const [, claudeGlmEnv] = fixture.child();
    check(
      claudeGlmEnv["ANTHROPIC_MODEL"] === "glm-5.3",
      JSON.stringify(claudeGlmEnv["ANTHROPIC_MODEL"]),
    );
    const claudeRejected = fixture.run(["claude", "logfare", "--model", "logfare-auto"], {
      config: RETIRED_CONFIG,
    });
    check(claudeRejected.exitCode === 2, `expected exit 2, got ${claudeRejected.exitCode}`);
    check(
      claudeRejected.stderr.toString().includes("unknown model"),
      claudeRejected.stderr.toString(),
    );

    // omp.logfare runs through the launcher-owned models.yml profile: OMP
    // has no native `logfare` provider id, so the launcher generates
    // ~/.omp/profiles/dotfiles-omp-logfare/agent/models.yml and passes
    // --profile. The credential still travels as the env NAME only.
    const ompRun = fixture.run(["omp", "logfare"], { config: RETIRED_CONFIG });
    check(ompRun.exitCode === 0, ompRun.stderr.toString());
    const [ompArgv, ompEnv] = fixture.child();
    check(
      ompArgv.includes("--profile") && ompArgv.includes("dotfiles-omp-logfare"),
      JSON.stringify(ompArgv),
    );
    check(ompArgv.includes("--provider") && ompArgv.includes("logfare"), JSON.stringify(ompArgv));
    check(
      ompArgv.includes("--model") && ompArgv.includes("deepseek-v4.1-flash-1017"),
      JSON.stringify(ompArgv),
    );
    check(ompEnv["LOGFARE_API_KEY"] === "secret-logfare", JSON.stringify(ompEnv["LOGFARE_API_KEY"]));
    const modelsPath = join(
      fixture.tmp,
      ".omp",
      "profiles",
      "dotfiles-omp-logfare",
      "agent",
      "models.yml",
    );
    check(existsSync(modelsPath), `managed models.yml missing: ${modelsPath}`);
    const modelsYaml = readFileSync(modelsPath, "utf8");
    check(modelsYaml.includes('baseUrl: "https://logfare.ai/v1"'), modelsYaml);
    // The credential travels as an OMP `!command`: OMP runs
    // infisical-key.sh itself and uses stdout as the key, so the secret
    // goes Infisical -> OMP directly and never enters Herdr argv/env or
    // the pane environment on the worker path.
    check(modelsYaml.includes('apiKey: "!'), modelsYaml);
    check(modelsYaml.includes("infisical-key.sh LOGFARE_API_KEY"), modelsYaml);
    // The persisted apiKey command must reference the canonical ~/.dotfiles
    // checkout, never the launching worktree/checkout path: models.yml
    // outlives the launcher and a deleted worktree would leave a dangling
    // secret-resolution path (#289).
    check(
      modelsYaml.includes("/.dotfiles/script/agent/infisical-key.sh LOGFARE_API_KEY"),
      modelsYaml,
    );
    check(modelsYaml.includes('api: "openai-completions"'), modelsYaml);
    check(!modelsYaml.includes("secret-logfare"), "secret value leaked into models.yml");
    check(modelsYaml.includes('id: "glm-5.3"'), modelsYaml);
  }),
);

test(
  "test_omp_deepseek",
  withFixture((fixture) => {
    const result = fixture.run(["omp", "deepseek", "--", "-p", "hi"], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    expect(argv, JSON.stringify(argv)).toEqual([
      "--provider",
      "deepseek",
      "--model",
      "deepseek-flash",
      ...OMP_WORKER_ARGV,
      "-p",
      "hi",
    ]);
    check(env["DEEPSEEK_API_KEY"] === "secret-deepseek", JSON.stringify(env));
    check(!("OPENROUTER_API_KEY" in env), "leak");

    const result2 = fixture.run(
      ["omp", "deepseek", "--model", "deepseek-v4-pro", "--", "-p", "hi"],
      { config: REAL_CONFIG },
    );
    check(result2.exitCode === 0, result2.stderr.toString());
    const [argv2] = fixture.child();
    check(argv2.includes("--model") && argv2.includes("deepseek-v4-pro"), JSON.stringify(argv2));
  }),
);

test(
  "test_dsh_passthrough",
  withFixture((fixture) => {
    const result = fixture.run(["dsh", "deepseek", "--", "web"], { config: REAL_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    expect(argv, JSON.stringify(argv)).toEqual(["web"]);
    check(env["DEEPSEEK_API_KEY"] === "secret-deepseek", JSON.stringify(env));

    const result2 = fixture.run(["dsh", "deepseek", "--model", "x"], { config: REAL_CONFIG });
    check(result2.exitCode === 2, "dsh must reject --model");
    check(result2.stderr.toString().includes("does not accept --model"), result2.stderr.toString());
  }),
);

test(
  "test_forbidden_passthru_flags",
  withFixture((fixture) => {
    const cases: Array<[string[], string]> = [
      [["omp", "openrouter", "--", "--model", "x"], "--model"],
      [["claude", "deepseek", "--", "--model=deepseek-v4-pro"], "--model"],
      [["claude", "openrouter", "--", "--fallback-model", "x"], "--fallback-model"],
      [["claude", "openrouter", "--", "--fallback-model=x"], "--fallback-model"],
      [["omp", "openrouter", "--", "--api-key", "x"], "--api-key"],
      [["omp", "deepseek", "--", "--provider", "openrouter"], "--provider"],
      // OMP-only flags that would move the credential/config source or model
      // roles after the launcher's checks.
      [["omp", "openrouter", "--", "--profile=work"], "--profile"],
      [["omp", "openrouter", "--", "--config", "overlay.yml"], "--config"],
      [["omp", "openrouter", "--", "--cwd", "/tmp"], "--cwd"],
      [["omp", "openrouter", "--", "--smol", "openrouter/x"], "--smol"],
      [["omp", "opencode-go", "--", "--prewalk"], "--prewalk"],
    ];
    for (const [args, needle] of cases) {
      const result = fixture.run(args, { config: RETIRED_CONFIG });
      check(result.exitCode === 2, `${args.join(" ")} -> ${result.exitCode}`);
      check(
        result.stderr.toString().includes(needle),
        `${args.join(" ")}: ${result.stderr.toString()}`,
      );
    }

    // The OMP-only list must not reject flags another adapter may use.
    const claude = fixture.run(["claude", "deepseek", "--", "--config", "x"], {
      config: RETIRED_CONFIG,
    });
    check(claude.exitCode === 0, claude.stderr.toString());
  }),
);

test(
  "test_omp_extension_and_boundary_passthru_flags",
  withFixture((fixture) => {
    // Flags rejected only for the omp adapter: extra extension loading (a
    // module can register a credential/model fallback outside the guard),
    // the advisor override, a replacing --tools, and unvalidated cycling ids.
    const cases: Array<[string[], string]> = [
      [["omp", "openrouter", "--", "--trusted-extension", "/tmp/x.ts"], "--trusted-extension"],
      [["omp", "openrouter", "--", "--extension", "/tmp/x.ts"], "--extension"],
      [["omp", "openrouter", "--", "-e", "/tmp/x.ts"], "-e"],
      [["omp", "openrouter", "--", "--hook", "/tmp/x.ts"], "--hook"],
      [["omp", "openrouter", "--", "--advisor"], "--advisor"],
      [["omp", "openrouter", "--", "--tools", "read,bash,edit,write,web"], "--tools"],
      [["omp", "openrouter-free", "--", "--models", "openrouter/anthropic/claude"], "--models"],
    ];
    for (const [args, needle] of cases) {
      const result = fixture.run(args, { config: REAL_CONFIG });
      check(
        result.exitCode === 2,
        `${args.join(" ")} -> ${result.exitCode}: ${result.stderr.toString()}`,
      );
      check(
        result.stderr.toString().includes(needle),
        `${args.join(" ")}: ${result.stderr.toString()}`,
      );
    }
    check(!existsSync(fixture.marker), "credentials must not be fetched");
  }),
);

test(
  "test_model_precedence",
  withFixture((fixture) => {
    const config = join(fixture.tmp, "precedence.toml");
    writeFileSync(config, PRECEDENCE_CONFIG);

    const result = fixture.run(["h1", "p1"], { config });
    check(result.exitCode === 0, result.stderr.toString());
    const [, env] = fixture.child();
    check(
      env["ANTHROPIC_MODEL"] === "route-model",
      `route default must win: ${env["ANTHROPIC_MODEL"]}`,
    );

    const result2 = fixture.run(["h1", "p1", "--model", "cli-model"], { config });
    check(result2.exitCode === 0, result2.stderr.toString());
    const [, env2] = fixture.child();
    check(env2["ANTHROPIC_MODEL"] === "cli-model", "CLI --model must win");
    check(env2["ANTHROPIC_DEFAULT_SONNET_MODEL"] === "cli-model", JSON.stringify(env2));

    const result3 = fixture.run(["h1", "p1", "-m", "cli-model"], { config });
    check(result3.exitCode === 0, result3.stderr.toString());
    const [, env3] = fixture.child();
    check(env3["ANTHROPIC_MODEL"] === "cli-model", "-m must work");
  }),
);

test(
  "test_fast_path_drops_declared_provider_creds",
  withFixture((fixture) => {
    // All secrets preset: no wrapper, but other providers' creds still drop.
    const config = join(fixture.tmp, "precedence.toml");
    writeFileSync(config, PRECEDENCE_CONFIG);
    const result = fixture.run(["h1", "p1"], {
      env: {
        DEEPSEEK_API_KEY: "preset-p1",
        CUSTOMP_API_KEY: "preset-p2",
      },
      config,
    });
    check(result.exitCode === 0, result.stderr.toString());
    const [, env] = fixture.child();
    check(env["DEEPSEEK_API_KEY"] === "preset-p1", "selected provider secret must survive");
    check(!("CUSTOMP_API_KEY" in env), "declared provider secret must be dropped on the fast path");
    check(!existsSync(fixture.marker), "fast path must not invoke with-secrets");
  }),
);

test(
  "test_agent_model_env_warns",
  withFixture((fixture) => {
    const result = fixture.run(["claude", "openrouter"], {
      env: { AGENT_MODEL: "legacy-model" },
      config: REAL_CONFIG,
    });
    check(result.exitCode === 0, result.stderr.toString());
    check(result.stderr.toString().includes("AGENT_MODEL is no longer read"), result.stderr.toString());
    const [, env] = fixture.child();
    check(
      env["ANTHROPIC_MODEL"] === "z-ai/glm-5.3-flash",
      `legacy env must not select the model: ${env["ANTHROPIC_MODEL"]}`,
    );
  }),
);

test(
  "test_missing_harness",
  withFixture((fixture) => {
    const config = join(fixture.tmp, "ghost.toml");
    writeFileSync(config, GHOST_CONFIG);
    const result = fixture.run(["ghost", "p1"], { config });
    check(
      result.exitCode === 1,
      `expected 1, got ${result.exitCode}: ${result.stderr.toString()}`,
    );
    check(result.stderr.toString().includes("harness not found"), result.stderr.toString());
    check(!existsSync(fixture.marker), "credentials must not be fetched first");
  }),
);

test(
  "test_invalid_configs",
  withFixture((fixture) => {
    const cases: Array<[string, string]> = [
      // provider without default and route without require_model
      [
        `
[providers.p1]
label = "P"
models = ["m"]

[harnesses.h1]
label = "H"
command = "claude"
adapter = "anthropic"
[harnesses.h1.env]
base_url = "ANTHROPIC_BASE_URL"
auth_token = "ANTHROPIC_AUTH_TOKEN"
api_key = "ANTHROPIC_API_KEY"
model = "ANTHROPIC_MODEL"
small_fast_model = "ANTHROPIC_SMALL_FAST_MODEL"
default_opus = "ANTHROPIC_DEFAULT_OPUS_MODEL"
default_sonnet = "ANTHROPIC_DEFAULT_SONNET_MODEL"
default_haiku = "ANTHROPIC_DEFAULT_HAIKU_MODEL"

[routes."h1.p1"]
`,
        "no default model",
      ],
      [
        `
[providers.p1]
label = "P"
default_model = "m"
models = ["m"]

[harnesses.h1]
label = "H"
command = "claude"
adapter = "telepathy"
`,
        "unknown adapter",
      ],
      [
        `
[providers.p1]
label = "P"
default_model = "not-listed"
models = ["m"]
`,
        "is not in models",
      ],
      [
        `
[providers.p1]
label = "P"
default_model = "m"
require_model = true
models = ["m"]
`,
        "contradicts",
      ],
      [
        `
[providers.p1]
label = "P"
default_model = "m"

[harnesses.h1]
label = "H"
command = "claude"
adapter = "anthropic"
[harnesses.h1.env]
base_url = "ANTHROPIC_BASE_URL"
auth_token = "ANTHROPIC_AUTH_TOKEN"
api_key = "ANTHROPIC_API_KEY"
model = "ANTHROPIC_MODEL"
small_fast_model = "ANTHROPIC_SMALL_FAST_MODEL"
default_opus = "ANTHROPIC_DEFAULT_OPUS_MODEL"
default_sonnet = "ANTHROPIC_DEFAULT_SONNET_MODEL"
default_haiku = "ANTHROPIC_DEFAULT_HAIKU_MODEL"

[routes."h1.p1"]
`,
        "needs provider",
      ],
      [
        `
[providers.p1]
label = "P"
default_model = "m"
models = ["m"]

[harnesses.h1]
label = "H"
command = "true"
adapter = "passthrough"

[routes."nope.p1"]
`,
        "unknown harness",
      ],
      // require_infisical needs an Infisical secret name; there is nothing
      // to source authoritatively otherwise.
      [
        `
[providers.p1]
label = "P"
env = "SOME_KEY"
require_infisical = true
default_model = "m"
models = ["m"]
`,
        "require_infisical = true requires an Infisical 'secret' name",
      ],
      // OpenCode custom-provider registration needs an endpoint to point at.
      [
        `
[providers.p1]
label = "P"
secret = "SOME_KEY"
opencode_npm = "@ai-sdk/openai-compatible"
default_model = "m"
models = ["m"]
[providers.p1.opencode_models.m]
tool_call = true
limit = { context = 1000, output = 100 }
`,
        "opencode_npm requires base_url",
      ],
      // ... and a credential env name to hand OpenCode for the key.
      [
        `
[providers.p1]
label = "P"
base_url = "https://p1.example/v1"
opencode_npm = "@ai-sdk/openai-compatible"
default_model = "m"
models = ["m"]
[providers.p1.opencode_models.m]
tool_call = true
limit = { context = 1000, output = 100 }
`,
        "opencode_npm requires a credential",
      ],
      // opencode_models is only meaningful as part of that registration.
      [
        `
[providers.p1]
label = "P"
default_model = "m"
models = ["m"]
[providers.p1.opencode_models.m]
tool_call = true
limit = { context = 1000, output = 100 }
`,
        "opencode_models requires opencode_npm",
      ],
      // Every declared model needs its tool/limit contract; a missing entry
      // would let a model start without verified limits/tool support.
      [
        `
[providers.p1]
label = "P"
base_url = "https://p1.example/v1"
secret = "SOME_KEY"
opencode_npm = "@ai-sdk/openai-compatible"
default_model = "m1"
models = ["m1", "m2"]
[providers.p1.opencode_models.m1]
tool_call = true
limit = { context = 1000, output = 100 }
`,
        "opencode_models entry for every model; missing: m2",
      ],
      // A typo in the contract fails closed instead of being ignored.
      [
        `
[providers.p1]
label = "P"
base_url = "https://p1.example/v1"
secret = "SOME_KEY"
opencode_npm = "@ai-sdk/openai-compatible"
default_model = "m"
models = ["m"]
[providers.p1.opencode_models.m]
tool_call = "yes"
limit = { context = 1000, output = 100 }
`,
        "'tool_call' must be a boolean",
      ],
      // Only the opencode adapter can honor the registration; on another
      // adapter's route it would sit silently inert.
      [
        `
[providers.p1]
label = "P"
base_url = "https://p1.example/v1"
secret = "SOME_KEY"
opencode_npm = "@ai-sdk/openai-compatible"
default_model = "m"
models = ["m"]
[providers.p1.opencode_models.m]
tool_call = true
limit = { context = 1000, output = 100 }

[harnesses.h1]
label = "H"
command = "claude"
adapter = "anthropic"
[harnesses.h1.env]
base_url = "ANTHROPIC_BASE_URL"
auth_token = "ANTHROPIC_AUTH_TOKEN"
api_key = "ANTHROPIC_API_KEY"
model = "ANTHROPIC_MODEL"
small_fast_model = "ANTHROPIC_SMALL_FAST_MODEL"
default_opus = "ANTHROPIC_DEFAULT_OPUS_MODEL"
default_sonnet = "ANTHROPIC_DEFAULT_SONNET_MODEL"
default_haiku = "ANTHROPIC_DEFAULT_HAIKU_MODEL"

[routes."h1.p1"]
`,
        "declares opencode_npm but no 'opencode' route uses it",
      ],
    ];
    for (const [index, [content, needle]] of cases.entries()) {
      const config = join(fixture.tmp, `invalid-${index}.toml`);
      writeFileSync(config, content);
      const result = fixture.run(["check"], { config });
      check(
        result.exitCode === 2,
        `invalid config ${index} must fail, got ${result.exitCode}: ${result.stdout.toString()}`,
      );
      check(
        result.stderr.toString().includes(needle),
        `invalid config ${index}: expected '${needle}', got '${result.stderr.toString()}'`,
      );
    }
  }),
);

test(
  "test_signal_exit_code_128_plus",
  withFixture((fixture) => {
    const killer = join(fixture.bindir, "killer");
    writeFileSync(killer, "#!/usr/bin/env bash\nset -eu\nkill -KILL $$\n");
    chmodSync(killer, 0o755);
    const config = join(fixture.tmp, "killer.toml");
    writeFileSync(
      config,
      `
[providers.p1]
label = "P1"
default_model = "m1"

[harnesses.killer]
label = "Killer"
command = "killer"
adapter = "passthrough"

[routes."killer.p1"]
default_model = "m1"
`,
    );
    // A harness killed by SIGKILL must surface as 128+9, as documented —
    // os.constants.signals covers every signal, not just INT/TERM/HUP.
    const result = fixture.run(["killer", "p1"], { config });
    check(result.exitCode === 137, `expected exit 137 (128+SIGKILL), got ${result.exitCode}`);
  }),
);

test(
  "test_dangling_shortcut_symlink",
  withFixture((fixture) => {
    const links = join(fixture.tmp, "links");
    mkdirSync(links, { recursive: true });
    symlinkSync(join(fixture.tmp, "gone-target"), join(links, "claude-minimax"));

    const create = fixture.run(["shortcuts", "create"], {
      config: RETIRED_CONFIG,
      env: { AGENT_BIN_DIR: links },
    });
    check(
      create.exitCode === 1,
      `dangling link must be a conflict, got exit ${create.exitCode}: ${create.stderr.toString()}`,
    );
    check(
      create.stderr.toString().includes("dangling"),
      `expected a dangling-symlink message, got: ${create.stderr.toString()}`,
    );

    const remove = fixture.run(["shortcuts", "remove"], {
      config: RETIRED_CONFIG,
      env: { AGENT_BIN_DIR: links },
    });
    check(remove.exitCode === 0, `remove failed: ${remove.stderr.toString()}`);
    check(
      remove.stdout.toString().includes("left untouched (dangling symlink)"),
      `remove must report the dangling link, got: ${remove.stdout.toString()}`,
    );
    check(
      lstatSync(join(links, "claude-minimax")).isSymbolicLink(),
      "a dangling symlink cannot be proven ours; remove must keep it",
    );
  }),
);

test(
  "test_at_prefixed_model_id_is_literal",
  withFixture((fixture) => {
    const config = join(fixture.tmp, "at-model.toml");
    writeFileSync(
      config,
      `
[harnesses.claude]
label = "Claude Code"
command = "claude"
adapter = "anthropic"

[harnesses.claude.env]
base_url = "ANTHROPIC_BASE_URL"
auth_token = "ANTHROPIC_AUTH_TOKEN"
api_key = "ANTHROPIC_API_KEY"
model = "ANTHROPIC_MODEL"
small_fast_model = "ANTHROPIC_SMALL_FAST_MODEL"
default_opus = "ANTHROPIC_DEFAULT_OPUS_MODEL"
default_sonnet = "ANTHROPIC_DEFAULT_SONNET_MODEL"
default_haiku = "ANTHROPIC_DEFAULT_HAIKU_MODEL"

[providers.cloudflare]
label = "Cloudflare"
base_url = "https://api.cloudflare.example"
secret = "CLOUDFLARE_API_KEY"
env = "CLOUDFLARE_API_KEY"
default_model = "@cf/meta/llama"
models = ["@cf/meta/llama"]

[routes."claude.cloudflare"]
`,
    );
    // Model ids may legitimately start with `@` (Cloudflare's `@cf/...`);
    // only the explicit @@cred: marker may trigger credential resolution.
    const result = fixture.run(["claude", "cloudflare"], {
      config,
      env: { CLOUDFLARE_API_KEY: "cf-secret-value" },
    });
    check(result.exitCode === 0, `run failed: ${result.stderr.toString()}`);
    const [, env] = fixture.child();
    check(
      env["ANTHROPIC_MODEL"] === "@cf/meta/llama",
      `model id must stay literal, got '${env["ANTHROPIC_MODEL"]}'`,
    );
    check(
      env["ANTHROPIC_AUTH_TOKEN"] === "cf-secret-value",
      `@@cred: marker must still resolve, got '${env["ANTHROPIC_AUTH_TOKEN"]}'`,
    );
    check(!("ANTHROPIC_API_KEY" in env), "ANTHROPIC_API_KEY must be unset");
  }),
);

test(
  "test_native_provider_omitted_no_injection",
  withFixture((fixture) => {
    // `agent-router claude` = native mode: spawn the harness untouched.
    const result = fixture.run(["claude"], { config: REAL_CONFIG });
    check(result.exitCode === 0, `native run failed: ${result.stderr.toString()}`);
    const [argv, env] = fixture.child();
    // FAKE_HARNESS dumps its arguments only (no $0): bare `agent-router claude`
    // passes nothing
    check(argv.length === 0, `expected empty native argv, got: ${JSON.stringify(argv)}`);
    check(!("ANTHROPIC_BASE_URL" in env), "native mode must not inject an endpoint");
    check(!("ANTHROPIC_AUTH_TOKEN" in env), "native mode must not inject a credential");
    check(!("ANTHROPIC_MODEL" in env), "native mode must not inject a model");
    // no script/with-secrets stage either (no Infisical involvement)
    check(!existsSync(fixture.marker), "native mode must not invoke with-secrets");
  }),
);

test(
  "test_grok_native_acp_subscription_only",
  withFixture((fixture) => {
    const native = fixture.run(["grok"], { config: REAL_CONFIG });
    expect(native.exitCode).toBe(0);
    expect(fixture.child()[0]).toEqual(["--no-auto-update"]);
    const acp = fixture.run(["grok", "--", "agent", "stdio"], { config: REAL_CONFIG });
    expect(acp.exitCode).toBe(0);
    expect(fixture.child()[0]).toEqual(["--no-auto-update", "agent", "stdio"]);
    expect(fixture.child()[1]).not.toHaveProperty("XAI_API_KEY");
    expect(existsSync(fixture.marker)).toBe(false);
  }),
);

test(
  "test_grok_native_refuses_api_key_and_route",
  withFixture((fixture) => {
    const paid = fixture.run(["grok", "--", "agent", "stdio"], {
      config: REAL_CONFIG, env: { XAI_API_KEY: "fixture-not-a-real-key" },
    });
    expect(paid.exitCode).toBe(2);
    expect(paid.stderr.toString()).toContain("refuses ambient XAI_API_KEY");
    expect(paid.stderr.toString()).not.toContain("fixture-not-a-real-key");
    expect(existsSync(fixture.out)).toBe(false);
    expect(existsSync(fixture.marker)).toBe(false);
    const route = fixture.run(["grok", "openrouter"], { config: REAL_CONFIG });
    expect(route.exitCode).toBe(2);
    expect(existsSync(fixture.out)).toBe(false);
    expect(existsSync(fixture.marker)).toBe(false);
    const other = fixture.run(["claude"], {
      config: REAL_CONFIG, env: { XAI_API_KEY: "fixture-not-a-real-key" },
    });
    expect(other.exitCode).toBe(0);
    expect(fixture.child()[0]).toEqual([]);
    expect(fixture.child()[1]["XAI_API_KEY"]).toBe("fixture-not-a-real-key");
  }),
);

test(
  "test_native_passthrough_args",
  withFixture((fixture) => {
    // flag-first tail needs no '--'; '--' also works; both reach the harness
    for (const args of [
      ["claude", "-p", "hello world"],
      ["claude", "--", "-p", "hello world"],
    ]) {
      const result = fixture.run(args, { config: REAL_CONFIG });
      check(result.exitCode === 0, `${args.join(" ")}: ${result.stderr.toString()}`);
      const [argv] = fixture.child();
      // dump excludes $0: [-p, "hello world"]
      check(
        argv.length === 2 && argv[0] === "-p" && argv[1] === "hello world",
        `${args.join(" ")}: argv mismatch: ${JSON.stringify(argv)}`,
      );
    }
    // a later '--' is forwarded with the tail, not used as the separator
    const laterDashes = fixture.run(["claude", "-p", "x", "--", "--weird"], { config: REAL_CONFIG });
    check(laterDashes.exitCode === 0, `later '--' run failed: ${laterDashes.stderr.toString()}`);
    const [laterArgv] = fixture.child();
    check(
      JSON.stringify(laterArgv) === JSON.stringify(["-p", "x", "--", "--weird"]),
      `later '--' must not drop earlier args: ${JSON.stringify(laterArgv)}`,
    );
    // a non-flag second token stays a provider (typo fail-closed), not an arg
    const typo = fixture.run(["claude", "run"], { config: REAL_CONFIG });
    check(typo.exitCode === 2, `non-flag second token must stay a provider, got ${typo.exitCode}`);
    check(typo.stderr.toString().includes("unknown provider"), typo.stderr.toString());
  }),
);

test(
  "test_native_forbidden_and_missing_harness",
  withFixture((fixture) => {
    // model flags still require a provider route, in either spelling
    for (const args of [
      ["claude", "--model", "sonnet"],
      ["claude", "-m", "sonnet"],
      ["claude", "--", "--model=sonnet"],
      ["claude", "--", "--fallback-model=x"],
    ]) {
      const result = fixture.run(args, { config: REAL_CONFIG });
      check(
        result.exitCode === 2,
        `${args.join(" ")} must exit 2, got ${result.exitCode}: ${result.stderr.toString()}`,
      );
      check(!existsSync(fixture.out), `${args.join(" ")}: harness must not start`);
    }
    // unknown harness in native mode is still exit 2 with the known list
    const unknown = fixture.run(["bogus"], { config: REAL_CONFIG });
    check(unknown.exitCode === 2, `native unknown harness must exit 2, got ${unknown.exitCode}`);
    check(unknown.stderr.toString().includes("unknown harness"), unknown.stderr.toString());
    // missing binary → exit 1 (runtime), same contract as route mode
    const ghost = join(fixture.tmp, "ghost.toml");
    writeFileSync(
      ghost,
      `
[providers.p1]
label = "P1"
default_model = "m1"

[harnesses.ghost]
label = "Ghost"
command = "no-such-harness-binary-xyz"
adapter = "passthrough"

[routes."ghost.p1"]
default_model = "m1"
`,
    );
    const missing = fixture.run(["ghost"], { config: ghost });
    check(
      missing.exitCode === 1,
      `missing harness must exit 1, got ${missing.exitCode}: ${missing.stderr.toString()}`,
    );
    check(missing.stderr.toString().includes("harness not found"), missing.stderr.toString());
  }),
);

test("test_mistral_education_routes", withFixture((fixture) => {
  const oc = fixture.run(["opencode", "mistral"], {
    config: RETIRED_CONFIG,
    env: { MISTRAL_API_KEY: "stale-payg-key" },
  });
  check(oc.exitCode === 0, oc.stderr.toString());
  let [argv, env] = fixture.child();
  expectPrivateServer(argv);
  check(existsSync(fixture.marker), "must use Infisical plan key");
  check(env["MISTRAL_API_KEY"] === "secret-mistral-plan", JSON.stringify(env));
  check(!("OPENROUTER_API_KEY" in env), "other provider secret leaked");
  check(!("INFISICAL_TOKEN" in env), "Infisical secret leaked");
  check(JSON.parse(env["OPENCODE_CONFIG_CONTENT"]).model === "mistral/zai-glm-5-3-flash",
    "incorrect default model");

  const selection = fixture.run(["opencode", "mistral", "--model", "deepseek-v4-1-flash-1017"], {
    config: RETIRED_CONFIG,
  });
  check(selection.exitCode === 0, selection.stderr.toString());
  [,env] = fixture.child();
  check(JSON.parse(env["OPENCODE_CONFIG_CONTENT"]).model === "mistral/deepseek-v4-1-flash-1017",
    "explicit selection ignored");

  const omp = fixture.run(["omp", "mistral"], { config: RETIRED_CONFIG });
  check(omp.exitCode === 0, omp.stderr.toString());
  [argv,env] = fixture.child();
  expect(argv.slice(0,12)).toEqual([
    "--provider","mistral","--model","zai-glm-5-3-flash",
    "--profile","dotfiles-omp-mistral",
    "--smol","mistral/zai-glm-5-3-flash",
    "--slow","mistral/zai-glm-5-3-flash",
    "--plan","mistral/zai-glm-5-3-flash",
  ]);
  check(env["MISTRAL_API_KEY"] === "secret-mistral-plan", "wrong OMP key");

  const bad = fixture.run(["omp", "mistral", "--model", "unknown-id"], { config: RETIRED_CONFIG });
  check(bad.exitCode === 2, bad.stderr.toString());
  check(!existsSync(fixture.out), "unknown model must fail closed");

  fixture.writeWrapper(FAKE_WITH_SECRETS.replace(
    "export MISTRAL_API_KEY=secret-mistral-plan" + String.fromCharCode(10), ""
  ));
  const missing = fixture.run(["opencode", "mistral"], {
    config: RETIRED_CONFIG,
    env: { MISTRAL_API_KEY: "stale-payg-key" },
  });
  check(missing.exitCode === 1, missing.stderr.toString());
  check(missing.stderr.toString().includes("MISTRAL_API_KEY"), missing.stderr.toString());
  check(!existsSync(fixture.out), "must reject missing Infisical plan key");
}));

test("test_vibe_native_auth", withFixture((fixture) => {
  const result = fixture.run(["vibe", "--", "--version"], {
    config: RETIRED_CONFIG,
    env: { MISTRAL_API_KEY: "native-vibe-key" },
  });
  check(result.exitCode === 0, result.stderr.toString());
  const [argv, env] = fixture.child();
  expect(argv).toEqual(["--version"]);
  check(env["MISTRAL_API_KEY"] === "native-vibe-key", "native environment modified");
  check(!existsSync(fixture.marker), "native Vibe must not fetch Infisical credentials");
}));

// ---------------------------------------------------------------------------
// Free-tier providers (Kilo / Requesty / OVHcloud / Groq). Policy:
// docs/adr/ADR-0018.md. These tests pin the parts that keep the routes free and
// explicit: credential source, endpoint spelling per adapter, and the fact that
// a credential-free endpoint never becomes a mail-order credential consumer.
// ---------------------------------------------------------------------------

test("test_kilo_adapter_endpoints", withFixture((fixture) => {
  // Claude Code needs the bare origin (it appends /v1/messages itself); with
  // /v1 the gateway rejects the path with HTTP 400, so a wrong spelling here
  // would be a silent per-request failure.
  const claude = fixture.run(["claude", "kilo"], { config: RETIRED_CONFIG });
  check(claude.exitCode === 0, claude.stderr.toString());
  const [, claudeEnv] = fixture.child();
  check(
    claudeEnv["ANTHROPIC_BASE_URL"] === "https://api.kilo.ai/api/gateway",
    JSON.stringify(claudeEnv["ANTHROPIC_BASE_URL"]),
  );
  check(
    claudeEnv["ANTHROPIC_AUTH_TOKEN"] === "secret-kilo",
    "the Anthropic adapter must carry the Infisical key",
  );
  check(
    claudeEnv["ANTHROPIC_MODEL"] === "nvidia/nemotron-3-ultra-550b-a55b:free",
    JSON.stringify(claudeEnv["ANTHROPIC_MODEL"]),
  );
  check(!("ANTHROPIC_API_KEY" in claudeEnv), "ANTHROPIC_API_KEY must stay cleared");
  for (const leak of ["REQUESTY_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY"]) {
    check(!(leak in claudeEnv), `secret leaked to child: ${leak}`);
  }

  // OpenCode needs /v1 (opencode_base_url), not the bare origin.
  const opencode = fixture.run(["opencode", "kilo"], { config: RETIRED_CONFIG });
  check(opencode.exitCode === 0, opencode.stderr.toString());
  const [, ocEnv] = fixture.child();
  const parsed = JSON.parse(ocEnv["OPENCODE_CONFIG_CONTENT"] as string) as OcInlineConfig;
  check(
    parsed.model === "kilo/nvidia/nemotron-3-ultra-550b-a55b:free",
    JSON.stringify(parsed.model),
  );
  const block = parsed.provider?.["kilo"];
  check(block?.options?.baseURL === "https://api.kilo.ai/api/gateway/v1", JSON.stringify(block));
  check(
    JSON.stringify(block?.env) === JSON.stringify(["KILO_API_KEY"]),
    `credential must travel as the env NAME only: ${JSON.stringify(block?.env)}`,
  );
  check(block?.models?.["reflection/beam-free"]?.limit?.context === 1048576, JSON.stringify(block));
  check(!JSON.stringify(parsed).includes("secret-kilo"), "secret leaked into config content");
  check(ocEnv["KILO_API_KEY"] === "secret-kilo", JSON.stringify(ocEnv["KILO_API_KEY"]));

  // `agent-router models` must show BOTH endpoint spellings when they differ, so an
  // operator can see why the adapters disagree; showing only base_url would
  // hide the /v1 the OpenCode block actually uses.
  const models = fixture.run(["models", "kilo"], { config: RETIRED_CONFIG });
  check(models.exitCode === 0, models.stderr.toString());
  const modelsOut = models.stdout.toString();
  check(
    modelsOut.includes("opencode endpoint: https://api.kilo.ai/api/gateway/v1"),
    modelsOut,
  );
  check(
    modelsOut.includes(
      "anthropic endpoint: https://api.kilo.ai/api/gateway (base_url; /v1/messages appended)",
    ),
    modelsOut,
  );
  // A provider whose spellings agree must not print the second line.
  const ovhModels = fixture.run(["models", "ovhcloud"], { config: RETIRED_CONFIG });
  check(ovhModels.exitCode === 0, ovhModels.stderr.toString());
  check(
    !ovhModels.stdout.toString().includes("anthropic endpoint:"),
    ovhModels.stdout.toString(),
  );
  // Logfare's spellings differ (bare origin for the Anthropic adapter, /v1
  // for the OpenCode custom provider), so both lines must appear.
  const logfareModels = fixture.run(["models", "logfare"], { config: RETIRED_CONFIG });
  check(logfareModels.exitCode === 0, logfareModels.stderr.toString());
  check(
    logfareModels.stdout.toString().includes("anthropic endpoint: https://logfare.ai"),
    logfareModels.stdout.toString(),
  );
  check(
    logfareModels.stdout.toString().includes("opencode endpoint: https://logfare.ai/v1"),
    logfareModels.stdout.toString(),
  );
}));

test("test_free_routes_require_infisical", withFixture((fixture) => {
  // A stale ambient key must never win: these routes exist to spend THIS
  // account's free allowance, so an ambient value is stripped before the
  // wrapper and a missing Infisical value fails closed.
  for (const [harness, provider, envName] of [
    ["opencode", "gemini", "GEMINI_API_KEY"],
    ["opencode", "kilo", "KILO_API_KEY"],
    ["claude", "requesty", "REQUESTY_API_KEY"],
    ["omp", "groq", "GROQ_API_KEY"],
  ] as const) {
    const stale = fixture.run([harness, provider], {
      config: REAL_CONFIG,
      env: { [envName]: "stale-ambient-value" },
    });
    check(stale.exitCode === 0, `${harness} ${provider}: ${stale.stderr.toString()}`);
    check(existsSync(fixture.marker), `${harness} ${provider} must run the wrapper`);
    const wrapperEnv = readFileSync(fixture.wrapper_env, "utf8");
    check(
      !wrapperEnv.includes("stale-ambient-value"),
      `${harness} ${provider}: the ambient value must be stripped before the wrapper`,
    );
    const [, childEnv] = fixture.child();
    check(
      childEnv[envName]?.startsWith("secret-"),
      `${harness} ${provider}: the Infisical value must reach the child, got ${childEnv[envName]}`,
    );
  }

  // Removing the Infisical value makes the route fail even with an ambient key.
  fixture.writeWrapper(
    FAKE_WITH_SECRETS.replace("export KILO_API_KEY=secret-kilo" + String.fromCharCode(10), ""),
  );
  const missing = fixture.run(["opencode", "kilo"], {
    config: REAL_CONFIG,
    env: { KILO_API_KEY: "stale-ambient-value" },
  });
  check(missing.exitCode === 1, missing.stderr.toString());
  check(missing.stderr.toString().includes("KILO_API_KEY"), missing.stderr.toString());
  check(!existsSync(fixture.out), "must not start a harness without the Infisical key");

  fixture.writeWrapper(
    FAKE_WITH_SECRETS.replace("export GEMINI_API_KEY=secret-gemini" + String.fromCharCode(10), ""),
  );
  const geminiMissing = fixture.run(["opencode", "gemini"], {
    config: REAL_CONFIG,
    env: { GEMINI_API_KEY: "stale-ambient-value" },
  });
  check(geminiMissing.exitCode === 1, geminiMissing.stderr.toString());
  check(geminiMissing.stderr.toString().includes("GEMINI_API_KEY"), geminiMissing.stderr.toString());
  check(!geminiMissing.stderr.toString().includes("stale-ambient-value"), "ambient key leaked in error");
  check(!existsSync(fixture.out), "missing Infisical Gemini key must not start OpenCode");
}));

test("test_anonymous_provider_is_credential_free", withFixture((fixture) => {
  // OVHcloud's anonymous tier has NO credential. The launcher must not fetch
  // Infisical at all, must not require any env name, and must still pin the
  // model/endpoint through the OpenCode custom-provider block.
  const result = fixture.run(["opencode", "ovhcloud"], {
    config: RETIRED_CONFIG,
    // An ambient key must not be smuggled in either: the provider has no
    // credential name, so nothing is looked up and nothing is copied.
    env: { KILO_API_KEY: "ambient-kilo" },
  });
  check(result.exitCode === 0, result.stderr.toString());
  check(!existsSync(fixture.marker), "an anonymous route must not run with-secrets");
  const [argv, env] = fixture.child();
  expectPrivateServer(argv);
  const parsed = JSON.parse(env["OPENCODE_CONFIG_CONTENT"] as string) as OcInlineConfig;
  check(parsed.model === "ovhcloud/gpt-oss-120b", JSON.stringify(parsed.model));
  const block = parsed.provider?.["ovhcloud"];
  check(block?.npm === "@ai-sdk/openai-compatible", JSON.stringify(block));
  check(
    block?.options?.baseURL === "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
    JSON.stringify(block),
  );
  check(
    JSON.stringify(block?.env) === JSON.stringify([]),
    `an anonymous provider must declare no credential env: ${JSON.stringify(block?.env)}`,
  );
  check(!("KILO_API_KEY" in env), "an unrelated ambient credential leaked to the child");
  check(block?.models?.["gpt-oss-120b"]?.tool_call === true, JSON.stringify(block));

  // No claude route may exist: the Anthropic adapter contract cannot honor
  // a credential-free endpoint, so that combination fails before a launch.
  const claudeRejected = fixture.run(["claude", "ovhcloud"], { config: RETIRED_CONFIG });
  check(claudeRejected.exitCode === 2, `claude: ${claudeRejected.stderr.toString()}`);
  check(
    claudeRejected.stderr.toString().includes("no route"),
    claudeRejected.stderr.toString(),
  );
  check(!existsSync(fixture.out), "claude must not start a harness");

  // omp.ovhcloud DOES exist via omp_custom: models.yml `auth: none` is the
  // credential-free contract the native-provider path lacked. Still no
  // credential may be fetched or injected.
  const ompResult = fixture.run(["omp", "ovhcloud"], { config: RETIRED_CONFIG });
  check(ompResult.exitCode === 0, ompResult.stderr.toString());
  check(!existsSync(fixture.marker), "an anonymous omp route must not run with-secrets");
  const [ompArgv, ompEnv] = fixture.child();
  check(
    ompArgv.includes("--profile") && ompArgv.includes("dotfiles-omp-ovhcloud"),
    JSON.stringify(ompArgv),
  );
  check(ompArgv.includes("gpt-oss-120b"), JSON.stringify(ompArgv));
  for (const leak of ["KILO_API_KEY", "OPENROUTER_API_KEY", "LOGFARE_API_KEY"]) {
    check(!(leak in ompEnv), `credential leaked to anonymous child: ${leak}`);
  }
  const ovhModelsPath = join(
    fixture.tmp,
    ".omp",
    "profiles",
    "dotfiles-omp-ovhcloud",
    "agent",
    "models.yml",
  );
  const ovhYaml = readFileSync(ovhModelsPath, "utf8");
  check(ovhYaml.includes('auth: "none"'), ovhYaml);
  check(!ovhYaml.includes("apiKey"), `anonymous provider must not declare apiKey: ${ovhYaml}`);
}));

test("test_anonymous_config_validation", withFixture((fixture) => {
  const base = `
[providers.anon]
label = "Anon"
base_url = "https://anon.example/v1"
anonymous = true
default_model = "m1"
models = ["m1"]
opencode_npm = "@ai-sdk/openai-compatible"
[providers.anon.opencode_models."m1"]
tool_call = true
limit = { context = 8000, output = 1000 }

[providers.p1]
label = "P1"
base_url = "https://p1.example/v1"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "m1"
models = ["m1"]
opencode_npm = "@ai-sdk/openai-compatible"
[providers.p1.opencode_models."m1"]
tool_call = true
limit = { context = 8000, output = 1000 }

# No custom-provider block: this provider exists only to prove that
# opencode_base_url cannot be declared without opencode_npm.
[providers.p2]
label = "P2"
base_url = "https://p2.example/v1"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "m1"
models = ["m1"]

[harnesses.oc]
label = "OpenCode"
command = "opencode"
adapter = "opencode"
[harnesses.oc.env]
config_content = "OPENCODE_CONFIG_CONTENT"

[routes."oc.anon"]
[routes."oc.p1"]
`;
  const okPath = join(fixture.tmp, "anon-ok.toml");
  writeFileSync(okPath, base);
  const ok = fixture.run(["check"], { config: okPath });
  check(ok.exitCode === 0, ok.stderr.toString());

  const cases: Array<[string, string, string]> = [
    [
      "an anonymous provider must not declare a credential",
      base.replace('anonymous = true\n', 'anonymous = true\nsecret = "DEEPSEEK_API_KEY"\nenv = "DEEPSEEK_API_KEY"\n'),
      "contradicts",
    ],
    [
      "an anonymous provider must declare a base_url",
      base.replace('base_url = "https://anon.example/v1"\n', ""),
      "requires base_url",
    ],
    [
      "an anonymous provider that also requires Infisical must fail",
      base.replace('anonymous = true\n', 'anonymous = true\nrequire_infisical = true\n'),
      "require_infisical = true requires an Infisical 'secret' name",
    ],
    [
      "opencode_base_url requires opencode_npm",
      base.replace(
        '[providers.p2]\nlabel = "P2"',
        '[providers.p2]\nopencode_base_url = "https://x.example/v1"\nlabel = "P2"',
      ),
      "opencode_base_url requires opencode_npm",
    ],
    [
      "opencode_npm without a credential or anonymous must fail",
      base
        .replace('secret = "DEEPSEEK_API_KEY"\nenv = "DEEPSEEK_API_KEY"\n', ""),
      "requires a credential",
    ],
  ];
  cases.forEach(([label, toml, needle], index) => {
    const path = join(fixture.tmp, `bad-${index}.toml`);
    writeFileSync(path, toml);
    const result = fixture.run(["check"], { config: path });
    check(result.exitCode === 2, `${label}: expected exit 2, got ${result.exitCode}`);
    check(
      result.stderr.toString().includes(needle),
      `${label}: ${result.stderr.toString()}`,
    );
  });
}));
});

test("test_omp_custom_config_validation", withFixture((fixture) => {
  const base = `
[harnesses.omp]
label = "OMP"
command = "omp"
adapter = "omp"

[providers.c1]
label = "C1"
base_url = "https://c1.example/v1"
secret = "C1_API_KEY"
env = "C1_API_KEY"
default_model = "m1"
models = ["m1", "m2"]
omp_custom = true
omp_api = "openai-completions"
[providers.c1.omp_models.m1]
context = 8192
output = 1024
[routes."omp.c1"]
`;
  const okPath = join(fixture.tmp, "omp-custom-ok.toml");
  writeFileSync(okPath, base);
  const ok = fixture.run(["check"], { config: okPath });
  check(ok.exitCode === 0, ok.stderr.toString());

  const cases: Array<[string, string, string]> = [
    [
      "omp_api without omp_custom must fail",
      base.replace("omp_custom = true\n", ""),
      "require omp_custom = true",
    ],
    [
      "omp_models without omp_custom must fail",
      base.replace("omp_custom = true\n", ""),
      "require omp_custom = true",
    ],
    [
      "omp_custom without base_url must fail",
      base.replace('base_url = "https://c1.example/v1"\n', ""),
      "requires base_url",
    ],
    [
      "omp_custom without a credential must fail",
      base.replace('secret = "C1_API_KEY"\nenv = "C1_API_KEY"\n', ""),
      "requires a credential",
    ],
    [
      "an unknown omp_api must fail",
      base.replace('omp_api = "openai-completions"', 'omp_api = "bogus-api"'),
      "unknown omp_api",
    ],
    [
      "an omp_models entry outside models must fail",
      base.replace('[providers.c1.omp_models.m1]', '[providers.c1.omp_models."m9"]'),
      "is not in models",
    ],
    [
      "an omp_models entry missing limits must fail",
      base.replace("context = 8192\noutput = 1024", "context = 8192"),
      "omp_models",
    ],
    [
      "a mismatched omp_id must fail",
      base.replace("[providers.c1]", '[providers.c1]\nomp_id = "other"'),
      "omp_id to equal the provider key",
    ],
  ];
  cases.forEach(([label, toml, needle], index) => {
    const path = join(fixture.tmp, `omp-bad-${index}.toml`);
    writeFileSync(path, toml);
    const result = fixture.run(["check"], { config: path });
    check(result.exitCode === 2, `${label}: expected exit 2, got ${result.exitCode}`);
    check(
      result.stderr.toString().includes(needle),
      `${label}: ${result.stderr.toString()}`,
    );
  });

  // An anonymous omp_custom provider is valid: models.yml `auth: none` is
  // the credential-free contract.
  const anonPath = join(fixture.tmp, "omp-anon.toml");
  writeFileSync(
    anonPath,
    base
      .replace('secret = "C1_API_KEY"\nenv = "C1_API_KEY"\n', "anonymous = true\n")
      .replace("[providers.c1]", '[providers.c1]\n'),
  );
  const anon = fixture.run(["check"], { config: anonPath });
  check(anon.exitCode === 0, anon.stderr.toString());
}));

test("test_fallback_reads_catalog_state", withFixture((fixture) => {
  // Regression: loadAttestations used readdirSync without importing it, so
  // `agent-router fallback` died with a raw ReferenceError the moment ANY catalog
  // state existed — the exact state the durable/local merge is written for.
  // No state dir existed on the dev machine, which is why the suite was green.
  const stateDir = join(fixture.tmp, "state");
  const catalogDir = join(stateDir, "catalog");
  mkdirSync(catalogDir, { recursive: true });
  const now = new Date().toISOString();
  // A contract-legal restriction whose value is null (the restriction IS the
  // fact): parsing and merging this must not throw either.
  writeFileSync(
    join(catalogDir, "probe.json"),
    JSON.stringify({
      attestations: {
        "omp.kilo#nvidia/nemotron-3-ultra-550b-a55b:free": {
          value: null,
          status: "restricted",
          provenance: "measured",
          evidence: { at: now, source: "probe", sha: "a".repeat(40) },
          note: "429 observed just now",
        },
      },
    }),
  );

  const result = fixture.run(["fallback", "free-go-to-kilo"], {
    config: RETIRED_CONFIG,
    env: { AGENT_STATE_DIR: stateDir },
  });
  const stderr = result.stderr.toString();
  check(!stderr.includes("ReferenceError"), `must not crash with ReferenceError: ${stderr}`);
  check(!stderr.includes("readdirSync"), `must not crash on readdirSync: ${stderr}`);
  check(result.exitCode === 0, `exit ${result.exitCode}: ${stderr}`);
  const stdout = result.stdout.toString();
  // The local restriction now supersedes the committed verified record, so the
  // kilο candidate is rejected and only the remaining one is usable.
  check(stdout.includes("attestation-restricted"), stdout);
  check(!stdout.includes("STATUS: USABLE\n\nUsable candidates (in priority order):\n  1. omp.kilo"), stdout);
}));

test("test_fallback_cap_enforced_from_real_toml", withFixture((fixture) => {
  // Regression for the class of bug where a rule was tested only with a
  // hand-built object: `parseFallbackProfile` normalises an absent cap to
  // `null`, so `=== undefined` never fired on a real TOML profile. This runs
  // the FULL path (Bun.TOML.parse -> parse -> resolve) through the CLI.
  // Evidence freshness is wall-clock relative (7d window): pin `at` to now
  // so the fixture stays deterministic instead of going stale.
  const recentEvidenceAt = new Date().toISOString();
  const base = `
[providers.paid]
label = "Paid"
base_url = "https://api.example.com"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "m1"
models = ["m1"]

[harnesses.omp]
label = "OMP"
command = "omp"
adapter = "omp"

[routes."omp.paid"]

[catalog.providers.paid]
billing = "metered"
terms = "test"

[catalog.providers.paid.quota]
scope = "account"
id = "paid"

[catalog.routes."omp.paid".e2e]
value = [{ model = "m1", tool_call = true }]
status = "verified-live"
provenance = "measured"

[catalog.routes."omp.paid".e2e.evidence]
at = "${recentEvidenceAt}"
source = "live-e2e"
sha = "65a2bbc21d3e8dc889669c7bb818e567358a891f"
`;
  const profile = (id: string, candidate: string, globalMaxSpend: number) => `
[fallback_profile.${id}]
id = "${id}"
version = 1
description = "d"
primary_route = "omp.paid"
authorized_at = "2026-11-13T00:00:00Z"
authorized_by = "test"
global_max_spend = ${globalMaxSpend}
candidates = [
  { ${candidate} },
]
`;
  const metered = 'route = "omp.paid", model = "m1", billing = "metered", credential = "infisical", scope = "local-writes"';
  const meteredCapped = `${metered}, max_spend = 30`;

  // Uncapped metered candidate under a positive budget: must NOT be usable.
  const nocap = join(fixture.tmp, "cap-nocap.toml");
  writeFileSync(nocap, base + profile("nocap", metered, 50));
  const nocapRun = fixture.run(["fallback", "nocap"], { config: nocap });
  check(nocapRun.exitCode === 0, nocapRun.stderr.toString());
  check(
    nocapRun.stdout.toString().includes("spend-cap-invalid"),
    `uncapped metered candidate must be rejected: ${nocapRun.stdout.toString()}`,
  );
  check(
    !nocapRun.stdout.toString().includes("STATUS: USABLE"),
    `uncapped metered candidate must not be usable: ${nocapRun.stdout.toString()}`,
  );

  // The same candidate WITH an in-budget cap gets PAST the cap check. (It is
  // still rejected here as `quota-exhausted-scope`, because candidate and
  // primary are the same route; the point is that the cap reason is gone.)
  const capped = join(fixture.tmp, "cap-capped.toml");
  writeFileSync(capped, base + profile("capped", meteredCapped, 50));
  const cappedRun = fixture.run(["fallback", "capped"], { config: capped });
  check(cappedRun.exitCode === 0, cappedRun.stderr.toString());
  check(
    !cappedRun.stdout.toString().includes("spend-cap-invalid"),
    `an in-budget cap must satisfy the cap check: ${cappedRun.stdout.toString()}`,
  );
  check(
    cappedRun.stdout.toString().includes("quota-exhausted-scope"),
    `expected the later scope check to be the reason now: ${cappedRun.stdout.toString()}`,
  );
}));

test("test_fallback_rejects_wrong_typed_optional_fields", withFixture((fixture) => {
  // `expires_at = 123` must not silently become "no expiry", and
  // `revoked = "true"` must not silently become "not revoked": both are
  // fail-open on a safety field.
  const base = `
[providers.p1]
label = "P1"
base_url = "https://api.example.com"
secret = "DEEPSEEK_API_KEY"
env = "DEEPSEEK_API_KEY"
default_model = "m1"
models = ["m1"]

[harnesses.omp]
label = "OMP"
command = "omp"
adapter = "omp"

[routes."omp.p1"]
`;
  const cases: Array<[string, string, string]> = [
    ["wrong type expires_at", "expires_at = 123", "expires_at"],
    ["wrong type revoked", 'revoked = "true"', "revoked"],
  ];
  cases.forEach(([label, field, needle], index) => {
    const config = join(fixture.tmp, `wrongtype-${index}.toml`);
    writeFileSync(
      config,
      `${base}
[fallback_profile.bad]
id = "bad"
version = 1
description = "d"
primary_route = "omp.p1"
authorized_at = "2026-11-13T00:00:00Z"
authorized_by = "test"
global_max_spend = 0
${field}
candidates = [
  { route = "omp.p1", model = "m1", billing = "free", credential = "infisical", max_spend = 0, scope = "read-only" },
]
`,
    );
    const checkRun = fixture.run(["check"], { config });
    check(checkRun.exitCode === 2, `${label}: expected exit 2, got ${checkRun.exitCode}`);
    check(checkRun.stderr.toString().includes(needle), `${label}: ${checkRun.stderr.toString()}`);
  });
}));

test("test_agent_task_cli", withFixture((fixture) => {
  // Parse/usage failures exit 2 before config or Herdr is touched.
  const usageCases: Array<[string[], string]> = [
    [["task"], "run|resume|status"],
    [["task", "bogus"], "run|resume|status"],
    [["task", "status"], "usage: agent-router task status"],
    [["task", "run"], "usage: agent-router task run"],
    [["task", "run", "omp.kilo", "--bogus"], "unexpected argument"],
    [["task", "run", "omp.kilo", "--timeout", "abc"], "--timeout"],
    [["task", "status", "../escape"], "invalid task id"],
    [["task", "status", "a/b"], "invalid task id"],
    [["task", "resume"], "usage: agent-router task resume"],
    [["task", "resume", "a/b"], "invalid task id"],
    [["task", "resume", "task-x", "--bogus"], "unexpected argument"],
  ];
  for (const [args, needle] of usageCases) {
    const result = fixture.run(args, { config: REAL_CONFIG });
    check(result.exitCode === 2, `${args.join(" ")} -> ${result.exitCode}: ${result.stderr.toString()}`);
    check(result.stderr.toString().includes(needle), `${args.join(" ")}: ${result.stderr.toString()}`);
  }

  // An unconfigured route fails before any Herdr workspace is created.
  const badRoute = fixture.run(
    ["task", "run", "bogus.route", "--model", "m", "--prompt", "hi"],
    { config: REAL_CONFIG },
  );
  check(badRoute.exitCode !== 0, "unknown route must fail");
  check(badRoute.stderr.toString().includes("route not configured"), badRoute.stderr.toString());

  // A model outside the route allowlist and an unknown fallback profile are
  // rejected by dispatchTask's contract checks (exit 1) — never reaching a
  // worker. On hosts without Herdr the availability probe may fire first;
  // either way the run must not succeed.
  const badModel = fixture.run(
    ["task", "run", "omp.kilo", "--model", "definitely-not-a-model", "--prompt", "hi"],
    { config: REAL_CONFIG },
  );
  check(badModel.exitCode === 1, `bad model -> ${badModel.exitCode}`);

  const kiloModel = "nvidia/nemotron-3-ultra-550b-a55b:free";
  const badProfile = fixture.run(
    ["task", "run", "omp.kilo", "--model", kiloModel, "--fallback", "no-such-profile", "--prompt", "hi"],
    { config: REAL_CONFIG },
  );
  check(badProfile.exitCode === 1, `bad profile -> ${badProfile.exitCode}`);

  // `task status` on a well-formed but unknown id reports no state.
  const status = fixture.run(["task", "status", "task-does-not-exist"], { config: REAL_CONFIG });
  check(status.exitCode === 1, `status -> ${status.exitCode}`);
  check(status.stdout.toString().includes("no task state"), status.stdout.toString());

  // `task resume` on an unknown id fails closed: either the Herdr
  // availability probe fires first (fixture PATH has no herdr) or the
  // missing state is reported — never a success.
  const resume = fixture.run(["task", "resume", "task-does-not-exist"], { config: REAL_CONFIG });
  check(resume.exitCode === 1, `resume -> ${resume.exitCode}`);
}));

describePosix("Gemini free-tier route contract", () => {
test("test_gemini_hydrogen_free_tier_route", withFixture((fixture) => {
  const initialConfig = JSON.stringify({ plugins: ["existing-test-plugin"] });
  const result = fixture.run(["opencode", "gemini"], {
    config: RETIRED_CONFIG,
    env: {
      GEMINI_API_KEY: "stale-ambient-value",
      OPENCODE_CONFIG_CONTENT: initialConfig,
    },
  });
  check(result.exitCode === 0, result.stderr.toString());
  check(existsSync(fixture.marker), "Gemini must always retrieve its key through Infisical");
  const wrapperEnv = readFileSync(fixture.wrapper_env, "utf8");
  check(!wrapperEnv.includes("stale-ambient-value"), "ambient Gemini key reached the wrapper");

  const [argv, env] = fixture.child();
  expectPrivateServer(argv);
  check(env["GEMINI_API_KEY"] === "secret-gemini", "Infisical Gemini key did not reach OpenCode");
  const content = env["OPENCODE_CONFIG_CONTENT"];
  check(typeof content === "string", "OpenCode inline config is missing");
  check(!content.includes("secret-gemini"), "Gemini key leaked into OpenCode config");
  const parsed = JSON.parse(content) as OcInlineConfig;
  check(parsed.model === "gemini/gemini-4-hydrogen", JSON.stringify(parsed));
  const provider = parsed.provider?.[GEMINI_PROVIDER_ID];
  check(provider?.npm === "@ai-sdk/openai-compatible", JSON.stringify(provider));
  check(
    provider?.options?.baseURL === "https://generativelanguage.googleapis.com/v1beta/openai/",
    JSON.stringify(provider),
  );
  check(JSON.stringify(provider?.env) === JSON.stringify(["GEMINI_API_KEY"]), JSON.stringify(provider));
  const models = provider?.models ?? {};
  check(Object.keys(models).length === 1, JSON.stringify(models));
  const hydrogen = models[GEMINI_MODEL_ID];
  check(hydrogen?.tool_call === true, JSON.stringify(hydrogen));
  check(hydrogen?.limit?.context === 1048576, JSON.stringify(hydrogen));
  check(hydrogen?.limit?.output === 65536, JSON.stringify(hydrogen));
  check(hydrogen?.settings?.reasoningEffort === "xhigh", JSON.stringify(hydrogen));
  check(
    parsed.plugins?.includes("existing-test-plugin") &&
      parsed.plugins.includes(join(REPO, "script", "agent", "opencodeGeminiFreeTier")),
    JSON.stringify(parsed.plugins),
  );

  // experimental.model.resolve replaces the whole Model.Ref; mutating its
  // fields is silently ignored, so the pin must be an assignment.
  const pluginSource = readFileSync(
    join(REPO, "script", "agent", "opencodeGeminiFreeTier", "server.ts"),
    "utf8",
  );
  check(pluginSource.includes("event.model ="), "model pin must assign event.model");
  check(
    !/(event\.model\.(providerID|id|variant))\s*=/.test(pluginSource),
    "model pin must not mutate ref fields",
  );

  const rejected = fixture.run(["opencode", "gemini", "--model", "MiniMax-M3"], {
    config: RETIRED_CONFIG,
  });
  check(rejected.exitCode === 2, `non-Hydrogen model must be rejected: ${rejected.stderr.toString()}`);
  check(rejected.stderr.toString().includes("unknown model"), rejected.stderr.toString());
  check(!existsSync(fixture.marker), "a rejected Gemini model must not retrieve credentials");

  const config = Bun.TOML.parse(readFileSync(RETIRED_CONFIG, "utf8")) as {
    fallback_profile?: Record<string, { candidates?: string[] }>;
  };
  for (const [profile, definition] of Object.entries(config.fallback_profile ?? {})) {
    check(
      !definition.candidates?.includes("opencode.gemini"),
      `Gemini must not be a fallback candidate in ${profile}`,
    );
  }
}));

test("test_gemini_quota_guard_is_terminal", () => {
  check(
    isGeminiQuota429({
      model: { providerID: GEMINI_PROVIDER_ID, id: GEMINI_MODEL_ID },
      error: { status: 429 },
      decision: { retry: true, delay: 2000 },
    }),
    "Gemini HTTP 429 must be terminal",
  );
  check(
    !isGeminiQuota429({
      model: { providerID: GEMINI_PROVIDER_ID, id: GEMINI_MODEL_ID },
      error: { status: 401 },
      decision: { retry: false },
    }),
    "authentication errors are distinct from quota responses",
  );
  check(
    !isGeminiQuota429({
      model: { providerID: "other", id: GEMINI_MODEL_ID },
      error: { status: 429 },
      decision: { retry: true, delay: 2000 },
    }),
    "the quota guard must not match another provider",
  );
});
});
describePosix("OpenCode private route and Mace participant", () => {
test(
  "test_opencode_route_uses_private_loopback_server",
  withFixture((fixture) => {
    const result = fixture.run(["opencode", "zen"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [argv, env] = fixture.child();
    check(argv[0] === "--server", JSON.stringify(argv));
    const serverUrl = argv[1] ?? "";
    check(serverUrl.startsWith("http://127.0.0.1:"), JSON.stringify(argv));
    check(Number(new URL(serverUrl).port) > 0, JSON.stringify(argv));
    const server = JSON.parse(readFileSync(fixture.serverStarted, "utf8")) as { password: string; participant: string | null };
    check(server.password === env["OPENCODE_PASSWORD"], "server and client must share the private password");
    check(existsSync(fixture.serverStopped), "private server must stop after the route exits");
    check(!JSON.stringify(argv).includes(server.password), "server password must not enter argv");
  }),
);

test(
  "test_opencode_private_server_exit_is_reported_before_client",
  withFixture((fixture) => {
    const result = fixture.run(["opencode", "zen"], {
      config: RETIRED_CONFIG,
      env: { AGENT_TEST_OPENCODE_SERVER_MODE: "exit" },
    });
    check(result.exitCode === 1, result.stderr.toString());
    check(result.stderr.toString().includes("exited before readiness"), result.stderr.toString());
    check(!existsSync(fixture.out), "the OpenCode client must not start before server readiness");
    check(!result.stderr.toString().includes("secret-opencode"), "provider credentials leaked in error output");
  }),
);

test(
  "test_opencode_route_reads_user_local_mace_participant_id",
  withFixture((fixture) => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const configDir = join(fixture.tmp, ".config", "dotfiles", "mace", "participants");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "opencode.id"), id + "\n");
    const result = fixture.run(["opencode", "zen"], { config: RETIRED_CONFIG });
    check(result.exitCode === 0, result.stderr.toString());
    const [, env] = fixture.child();
    check(env["MACE_PARTICIPANT_ID"] === id, JSON.stringify(env["MACE_PARTICIPANT_ID"]));
    const server = JSON.parse(readFileSync(fixture.serverStarted, "utf8")) as { participant: string | null };
    check(server.participant === id, "private server must receive the route participant ID");

    const explicitId = "123e4567-e89b-42d3-a456-426614174000";
    const explicit = fixture.run(["opencode", "zen"], {
      config: RETIRED_CONFIG,
      env: { MACE_PARTICIPANT_ID: explicitId },
    });
    check(explicit.exitCode === 0, explicit.stderr.toString());
    const [, explicitEnv] = fixture.child();
    check(explicitEnv["MACE_PARTICIPANT_ID"] === explicitId, "explicit participant ID must win over the file");

    writeFileSync(join(configDir, "opencode.id"), "not-a-uuid\\n");
    const invalid = fixture.run(["opencode", "zen"], { config: RETIRED_CONFIG });
    check(invalid.exitCode === 1, invalid.stderr.toString());
    check(invalid.stderr.toString().includes("expected a UUID"), invalid.stderr.toString());
    check(!existsSync(fixture.out), "invalid participant config must fail before the client starts");
  }),
);
});
