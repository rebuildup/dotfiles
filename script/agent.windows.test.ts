#!/usr/bin/env bun
/**
 * Windows-only tests for the Windows layers of the agent launcher:
 * batch-shim (.cmd) harness launching, generated .cmd shortcuts, and the
 * script/with-secrets.ps1 PowerShell wrapper.
 *
 * These run in the windows-latest CI job; the POSIX mock suite in
 * script/agent.test.ts covers the bash-stub cases on macOS/Linux and is
 * skipped here. No network, no real secrets: harnesses and `infisical` are
 * replaced by .cmd stubs that record their environment and argv, so
 * argument boundaries, injection attempts and endpoint pinning can be
 * asserted exactly.
 */

import { describe, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(realpathSync(import.meta.path)));
const LAUNCHER = join(REPO, "script", "agent.ts");
const WITH_SECRETS_PS1 = join(REPO, "script", "with-secrets.ps1");
const INFISICAL_SH = join(REPO, "config", "infisical.sh");

const SELF_HOST_API_URL = "https://secrets.rebuildup.dev/api";

const describeWin = process.platform !== "win32" ? describe.skip : describe;

/**
 * Captures the raw command tail (`%*`) into a file. Using `%*` instead of
 * accumulating `%1`..`%n` keeps the original quoting intact, so quoted
 * metacharacters (`"& ..."`, `"(...)"`, quoted paths) stay protected when
 * cmd parses the capture line itself.
 */
const ARGV_CAPTURE = `@echo off
> "%AGENT_TEST_OUT%" echo %*
`;

const WIN_CONFIG = `
[providers.p1]
label = "P1"
default_model = "m1"

[harnesses.win]
label = "Win"
command = "winpassthru"
adapter = "passthrough"

[routes."win.p1"]
default_model = "m1"
`;

const GEMINI_STUB_WRAPPER = `\u0024Payload = \u0024args
\u0024ErrorActionPreference = 'Stop'
\u0024prior = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY')
if (\u0024prior) { [IO.File]::WriteAllText(\u0024env:AGENT_TEST_OUT + '.ambient', 'present') }
else { [IO.File]::WriteAllText(\u0024env:AGENT_TEST_OUT + '.ambient', 'absent') }
\u0024env:GEMINI_API_KEY = 'test-infisical-gemini-key'
\u0024exe = \u0024Payload[0]
\u0024rest = \u0024Payload | Select-Object -Skip 1
& \u0024exe @rest
exit \u0024LASTEXITCODE
`;

const FAKE_OPENCODE_SERVER = [
  "import { Buffer } from 'node:buffer';",
  "import { writeFileSync } from 'node:fs';",
  "const port = Number(process.env['AGENT_TEST_OPENCODE_SERVER_PORT']);",
  "const password = process.env['OPENCODE_PASSWORD'] ?? '';",
  "const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');",
  "const server = Bun.serve({",
  "  hostname: '127.0.0.1',",
  "  port,",
  "  fetch(request) {",
  "    if (request.headers.get('authorization') !== authorization) return new Response('unauthorized', { status: 401 });",
  "    const reportedPid = process.env['AGENT_TEST_OPENCODE_PID'];",
  "    return Response.json(reportedPid ? { ready: true, pid: Number(reportedPid) } : { ready: true });",
  "  },",
  "});",
  "writeFileSync(process.env['AGENT_TEST_OPENCODE_SERVER_STARTED']!, 'ready');",
  "process.on('SIGTERM', () => { void server.stop(false); });",
].join(String.fromCharCode(10)) + String.fromCharCode(10);
class WinFixture {
  tmp: string;
  bindir: string;
  out: string;
  config: string;
  serverScript: string;
  serverStarted: string;

  constructor() {
    this.tmp = mkdtempSync(join(tmpdir(), "agent-win-test-"));
    this.bindir = join(this.tmp, "bin");
    mkdirSync(this.bindir, { recursive: true });
    this.out = join(this.tmp, "child.txt");
    this.serverScript = join(this.tmp, "fake-opencode-server.ts");
    this.serverStarted = join(this.tmp, "opencode.server.started");
    writeFileSync(this.serverScript, FAKE_OPENCODE_SERVER);
    writeFileSync(join(this.bindir, "winpassthru.cmd"), ARGV_CAPTURE);
    writeFileSync(
      join(this.bindir, "opencode.cmd"),
      [
        "@echo off",
        "if \"%1\"==\"serve\" (",
        "  set AGENT_TEST_OPENCODE_SERVER_PORT=%5",
        "  \"%AGENT_TEST_BUN%\" \"%AGENT_TEST_OPENCODE_SERVER_SCRIPT%\"",
        "  exit /b 0",
        ")",
        "> \"%AGENT_TEST_OUT%\" echo %OPENCODE_CONFIG_CONTENT%",
        ">> \"%AGENT_TEST_OUT%\" echo %GEMINI_API_KEY%",
        ">> \"%AGENT_TEST_OUT%\" echo %MACE_PARTICIPANT_ID%",
      ].join(String.fromCharCode(10)) + String.fromCharCode(10),
    );
    this.config = join(this.tmp, "config.toml");
    writeFileSync(this.config, WIN_CONFIG);
  }

  env(extra?: Record<string, string>): Record<string, string | undefined> {
    return {
      ...withPath(process.env, `${this.bindir};${process.env.Path || process.env.PATH || ""}`),
      AGENT_CONFIG: this.config,
      AGENT_TEST_OUT: this.out,
      AGENT_TEST_BUN: process.execPath,
      AGENT_TEST_OPENCODE_SERVER_SCRIPT: this.serverScript,
      AGENT_TEST_OPENCODE_SERVER_STARTED: this.serverStarted,
      XDG_CONFIG_HOME: "",
      ...extra,
    };
  }

  run(args: string[], extraEnv?: Record<string, string>) {
    if (existsSync(this.out)) rmSync(this.out);
    if (existsSync(this.serverStarted)) rmSync(this.serverStarted);
    return Bun.spawnSync({
      cmd: [process.execPath, LAUNCHER, ...args],
      env: this.env(extraEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  captured(): string {
    if (!existsSync(this.out)) throw new Error("child harness never ran");
    return readFileSync(this.out, "utf8").replace(/\r\n/g, "\n").trim();
  }

  clean(): void {
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

/**
 * Windows env vars are case-insensitive; spreading process.env and adding a
 * second `PATH` key creates duplicate entries whose winner is undefined.
 * Replace any case variant with exactly one `Path`.
 */
function withPath(
  base: Record<string, string | undefined>,
  newPath: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.toUpperCase() !== "PATH") env[key] = value;
  }
  env["Path"] = newPath;
  return env;
}

/** A fake dotfiles checkout for script/with-secrets.ps1 tests. */
function makeFakeRepo(tmp: string, workspaceId: string): string {
  const repo = join(tmp, "fake-repo");
  mkdirSync(join(repo, "script"), { recursive: true });
  mkdirSync(join(repo, "config"), { recursive: true });
  writeFileSync(join(repo, "script", "with-secrets.ps1"), readFileSync(WITH_SECRETS_PS1, "utf8"));
  writeFileSync(join(repo, "config", "infisical.sh"), readFileSync(INFISICAL_SH, "utf8"));
  writeFileSync(join(repo, ".infisical.json"), JSON.stringify({ workspaceId, "defaultEnvironment": "dev" }, null, 2));
  return repo;
}

// Compiles the test double into a real infisical.exe, so the exe-only path is
// exercised with a native executable rather than a batch shim.
function buildInfisicalStub(dir: string): void {
  const built = Bun.spawnSync([
    process.execPath,
    "build",
    "--compile",
    join(REPO, "script", "test-fixtures", "infisical-stub.ts"),
    "--outfile",
    join(dir, "infisical.exe"),
  ]);
  check(built.exitCode === 0, `failed to build infisical stub: ${built.stderr.toString()}`);
}

const PWSH = Bun.which("pwsh") || "pwsh";

function runPs1(script: string, args: string[], env: Record<string, string | undefined>) {
  return Bun.spawnSync({
    cmd: [PWSH, "-NoProfile", "-File", script, ...args],
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describeWin("agent launcher Windows layers", () => {
  test("test_windows_batch_shim_argv_boundaries", () => {
    const fixture = new WinFixture();
    try {
      // Spaces, cmd metacharacters and an injection attempt must arrive as
      // single literal arguments — the shim must not re-parse them.
      const result = fixture.run(["win", "p1", "--", "alpha", "a b", "& echo injected", "(x)", "end"]);
      check(result.exitCode === 0, `run failed (exit ${result.exitCode}): ${result.stderr.toString()}`);
      // The launcher quotes metacharacter args itself; %* preserves that
      // exact command tail, so the expected string is deterministic.
      check(
        fixture.captured() === `alpha "a b" "& echo injected" "(x)" end`,
        `unexpected argv capture: ${fixture.captured()}`,
      );
      // exactly one line: "& echo injected" was quoted, never executed
      check(
        readFileSync(fixture.out, "utf8").trim().split(/\r?\n/).length === 1,
        "metacharacter argument leaked into extra command output",
      );
    } finally {
      fixture.clean();
    }
  });

  test("test_windows_native_provider_omitted", () => {
    const fixture = new WinFixture();
    try {
      const result = fixture.run(["win", "-p", "hi"]);
      check(result.exitCode === 0, `native run failed (exit ${result.exitCode}): ${result.stderr.toString()}`);
      check(fixture.captured() === `-p hi`, `native argv mismatch: ${fixture.captured()}`);
      // model flags still need a provider route, even on Windows
      const model = fixture.run(["win", "--model", "x"]);
      check(model.exitCode === 2, `--model without provider must exit 2, got ${model.exitCode}`);
      check(model.stderr.toString().includes("requires a provider"), model.stderr.toString());
    } finally {
      fixture.clean();
    }
  });

  test("test_windows_gemini_route_keeps_infisical_and_xhigh_contract", () => {
    const fixture = new WinFixture();
    const wrapper = join(fixture.tmp, "fake-with-secrets.ps1");
    const appData = join(fixture.tmp, "appdata");
    const participantId = "550e8400-e29b-41d4-a716-446655440000";
    const participantDir = join(appData, "dotfiles", "mace", "participants");
    mkdirSync(participantDir, { recursive: true });
    writeFileSync(join(participantDir, "opencode.id"), participantId);
    writeFileSync(wrapper, GEMINI_STUB_WRAPPER);
    try {
      const result = fixture.run(["opencode", "gemini"], {
        AGENT_CONFIG: join(REPO, "config", "agents.toml"),
        AGENT_WITH_SECRETS: wrapper,
        GEMINI_API_KEY: "stale-ambient-value",
        APPDATA: appData,
        MACE_PARTICIPANT_ID: "",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: ["existing-test-plugin"] }),
        // A batch-shim launch makes the serving pid a descendant of the
        // cmd.exe child, never equal to child.pid; readiness must still
        // succeed through the credential probe.
        AGENT_TEST_OPENCODE_PID: "424242",
      });
      check(result.exitCode === 0, `Gemini route failed: ${result.stderr.toString()}`);
      check(readFileSync(fixture.out + ".ambient", "utf8") === "absent", "ambient key reached wrapper");
      const [content, key, actualParticipantId] = readFileSync(fixture.out, "utf8").replace(/\r\n/g, "\n").trim().split("\n");
      check(key === "test-infisical-gemini-key", "stub Infisical key did not reach OpenCode");
      check(actualParticipantId === participantId, "APPDATA participant config did not reach OpenCode");
      check(existsSync(fixture.serverStarted), "private OpenCode server did not become ready");
      check(!content.includes("test-infisical-gemini-key"), "secret leaked into inline config");
      const parsed = JSON.parse(content) as {
        model?: string;
        plugins?: unknown[];
        provider?: Record<string, { env?: string[]; models?: Record<string, { settings?: { reasoningEffort?: string } }> }>;
      };
      check(parsed.model === "gemini/gemini-4-hydrogen", JSON.stringify(parsed));
      check(parsed.plugins?.includes("existing-test-plugin"), JSON.stringify(parsed.plugins));
      check(
        parsed.plugins?.includes(join(REPO, "script", "agent", "opencodeGeminiFreeTier")),
        JSON.stringify(parsed.plugins),
      );
      check(
        parsed.provider?.gemini?.env?.[0] === "GEMINI_API_KEY" &&
          parsed.provider.gemini.models?.["gemini-4-hydrogen"]?.settings?.reasoningEffort === "xhigh",
        JSON.stringify(parsed.provider),
      );

      const rejected = fixture.run(["opencode", "gemini", "--model", "MiniMax-M3"], {
        AGENT_CONFIG: join(REPO, "config", "agents.toml"),
        AGENT_WITH_SECRETS: wrapper,
      });
      check(rejected.exitCode === 2, `non-Hydrogen model must fail: ${rejected.stderr.toString()}`);
      check(!existsSync(fixture.out), "rejected model must not start OpenCode");
    } finally {
      fixture.clean();
    }
  });

  test("test_windows_batch_shim_rejects_unsafe_args", () => {
    const fixture = new WinFixture();
    try {
      for (const bad of ["%PATH%", 'say "hi"']) {
        const result = fixture.run(["win", "p1", "--", bad]);
        check(
          result.exitCode === 1,
          `argument ${bad} must be rejected, got exit ${result.exitCode}`,
        );
        check(
          result.stderr.toString().includes("cannot be passed safely"),
          `expected fail-closed message for ${bad}, got: ${result.stderr.toString()}`,
        );
        check(!existsSync(fixture.out), "no harness process may start for a rejected argument");
      }
    } finally {
      fixture.clean();
    }
  });

  test("test_windows_shortcut_cmd_create_and_exec", () => {
    const fixture = new WinFixture();
    const links = join(fixture.tmp, "links");
    try {
      const create = fixture.run(["shortcuts", "create"], { AGENT_BIN_DIR: links });
      check(create.exitCode === 0, `shortcuts create failed: ${create.stderr.toString()}`);

      const link = join(links, "win-p1.cmd");
      check(existsSync(link), `generated .cmd missing: ${link}`);
      const content = readFileSync(link, "utf8");
      check(
        content.includes("rem managed-by: agent-launcher ") && content.includes(realpathSync(LAUNCHER)),
        `generated .cmd must carry the ownership marker, got: ${content}`,
      );
      check(content.includes("win-p1 %*"), `generated .cmd must pass args verbatim, got: ${content}`);

      // Execute the generated entry point through cmd.exe; the route name in
      // argv must dispatch to the stub harness with intact arguments.
      if (existsSync(fixture.out)) rmSync(fixture.out);
      // cmd's double-quote idiom only applies to a raw /c operand; through
      // env-var expansion the plain quoted form is what parses correctly.
      const runEnv = fixture.env({ AGENT_TEST_CMD: `"${link}" one "two three"` });
      const run = Bun.spawnSync({
        cmd: ["cmd.exe", "/d", "/c", "%AGENT_TEST_CMD%"],
        env: runEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      check(run.exitCode === 0, `generated .cmd failed (exit ${run.exitCode}): ${run.stderr.toString()}`);
      check(
        fixture.captured() === `one "two three"`,
        `shortcut exec argv mismatch: ${fixture.captured()}`,
      );
    } finally {
      fixture.clean();
    }
  });

  test("test_windows_with_secrets_ps1_pins_api_url_and_passes_args", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agent-ps1-test-"));
    try {
      const realWorkspace = JSON.parse(readFileSync(join(REPO, ".infisical.json"), "utf8")).workspaceId;
      const repo = makeFakeRepo(tmp, realWorkspace);
      const bin = join(tmp, "bin");
      mkdirSync(bin, { recursive: true });
      const capture = join(tmp, "infisical-capture.json");
      buildInfisicalStub(bin);

      const result = runPs1(
        join(repo, "script", "with-secrets.ps1"),
        ["echo", "hello", "two words", "& echo injected"],
        {
          ...withPath(process.env, `${bin};${process.env.Path || process.env.PATH || ""}`),
          CAPTURE_FILE: capture,
          // ambient Cloud URL must be overridden, never used
          INFISICAL_API_URL: "https://cloud.infisical.com/api",
        },
      );
      check(result.exitCode === 0, `wrapper failed (exit ${result.exitCode}): ${result.stderr.toString()}`);
      const captured = JSON.parse(readFileSync(capture, "utf8")) as { url: string; argv: string[] };
      check(captured.url === SELF_HOST_API_URL, `wrapper must pin the self-hosted API URL, got: ${captured.url}`);
      // The wrapper reports the resolved repo path, which can differ from the
      // path the test created (Windows short/long names), so match its suffix.
      const [configDir, ...rest] = captured.argv.slice(3);
      check(
        captured.argv[0] === "run" &&
          captured.argv[1] === `--projectId=${realWorkspace}` &&
          captured.argv[2] === "--env=dev" &&
          configDir?.startsWith("--project-config-dir=") &&
          configDir.endsWith("fake-repo") &&
          JSON.stringify(rest) ===
            JSON.stringify(["--", "echo", "hello", "two words", "& echo injected"]),
        `infisical argv mismatch: ${JSON.stringify(captured.argv)}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("test_windows_with_secrets_ps1_rejects_cmd_and_bat_shims", () => {
    for (const shim of ["infisical.cmd", "infisical.bat"]) {
      const tmp = mkdtempSync(join(tmpdir(), "agent-ps1-test-"));
      try {
        const realWorkspace = JSON.parse(readFileSync(join(REPO, ".infisical.json"), "utf8")).workspaceId;
        const repo = makeFakeRepo(tmp, realWorkspace);
        const bin = join(tmp, "bin");
        mkdirSync(bin, { recursive: true });
        const capture = join(tmp, "infisical-capture.json");
        writeFileSync(join(bin, shim), `@echo off\r\n> "%CAPTURE_FILE%" echo ran\r\n`);

        const result = runPs1(join(repo, "script", "with-secrets.ps1"), ["echo", "x"], {
          ...withPath(process.env, `${bin};${process.env.Path || process.env.PATH || ""}`),
          CAPTURE_FILE: capture,
        });
        check(result.exitCode === 1, `${shim} must fail closed, got exit ${result.exitCode}`);
        check(
          result.stderr.toString().includes("must resolve to infisical.exe"),
          `${shim}: expected exe-only error, got: ${result.stderr.toString()}`,
        );
        check(!existsSync(capture), `${shim} must never be executed`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test("test_windows_with_secrets_ps1_rejects_workspace_mismatch", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agent-ps1-test-"));
    try {
      const repo = makeFakeRepo(tmp, "00000000-0000-0000-0000-000000000000");
      const result = runPs1(join(repo, "script", "with-secrets.ps1"), ["echo", "x"], {
        ...process.env,
      });
      check(result.exitCode === 1, `mismatched workspaceId must fail, got exit ${result.exitCode}`);
      check(
        result.stderr.toString().includes("does not match"),
        `expected strict workspaceId error, got: ${result.stderr.toString()}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("test_windows_with_secrets_ps1_requires_infisical", () => {
    const tmp = mkdtempSync(join(tmpdir(), "agent-ps1-test-"));
    try {
      const realWorkspace = JSON.parse(readFileSync(join(REPO, ".infisical.json"), "utf8")).workspaceId;
      const repo = makeFakeRepo(tmp, realWorkspace);
      const result = runPs1(join(repo, "script", "with-secrets.ps1"), ["echo", "x"], {
        ...withPath(process.env, `${process.env.SystemRoot}\\System32`),
      });
      check(result.exitCode === 1, `missing infisical must fail, got exit ${result.exitCode}`);
      check(
        result.stderr.toString().includes("missing required command: infisical"),
        `expected missing-infisical error, got: ${result.stderr.toString()}`,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
