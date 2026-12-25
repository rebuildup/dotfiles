#!/usr/bin/env bun
/**
 * Progressive-disclosure tests for script/agent/help.ts (issue #88, T002).
 *
 * Two layers, kept separate:
 * - unit/contract tests over the pure builders and renderers (fixtures, no
 *   subprocess), including the JSON/human parity contract;
 * - integration tests that run the real launcher as a child process against
 *   the real config (no network, no secrets, no harness binaries).
 *
 * The cold-reader tests pin the progressive-disclosure contract: the short
 * `agent-router help` must stay small while every deeper fact stays reachable.
 *
 * Run: bun test script/agent.help.test.ts
 */

import { describe, test, expect } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildGuideData,
  buildHelpData,
  buildRoutesData,
  GUIDE_TOPICS,
  NOT_YET_AVAILABLE,
  renderGuideText,
  renderRoutesText,
  UnknownGuideTopicError,
  type ModelFactsData,
  type RoutesData,
  type RoutesInput,
} from "./agent/help";
import { loadCatalog } from "./agent/catalog";
import { redactJson, type Attested } from "./agent/contract";

const REPO = dirname(dirname(realpathSync(import.meta.path)));
const LAUNCHER = join(REPO, "script", "agent.ts");
const REAL_CONFIG = join(REPO, "config", "agents.toml");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Minimal launcher config: one catalog-backed provider, one bare one. */
const FIXTURE: RoutesInput = {
  providers: {
    known: {
      key: "known",
      label: "Known Provider",
      env: "KNOWN_API_KEY",
      default_model: "known-model",
      require_model: false,
      models: ["known-model", "other-model"],
      require_infisical: false,
    },
    bare: {
      key: "bare",
      label: "Bare Provider",
      env: null,
      default_model: null,
      require_model: true,
      models: [],
      require_infisical: false,
    },
  },
  harnesses: {
    claude: { key: "claude", label: "Claude Code", command: "claude", adapter: "anthropic" },
  },
  routes: {
    "claude.known": {
      key: "claude.known",
      harness: "claude",
      provider: "known",
      default_model: null,
      models: null,
      require_model: false,
      note: "fixture route",
    },
    "claude.bare": {
      key: "claude.bare",
      harness: "claude",
      provider: "bare",
      default_model: null,
      models: null,
      require_model: true,
      note: "",
    },
  },
};

/** Catalog tables matching FIXTURE: known facts on `known`, an observed block
 * on the bare route, and nothing for `other-model` (stays unknown). */
const FIXTURE_CATALOG_PATH = join(tmpdir(), `agent-help-test-${process.pid}-catalog.toml`);
const FIXTURE_CATALOG_TOML = `
[providers.known]
label = "Known Provider"
models = ["known-model", "other-model"]

[providers.bare]
label = "Bare Provider"
models = []

[harnesses.claude]
label = "Claude Code"
command = "claude"
adapter = "anthropic"

[routes."claude.known"]
[routes."claude.bare"]

[catalog.providers.known.quota]
scope = "account"
id = "known"

[catalog.providers.known.rate_limits]
value = { per_minute = 20, per_day = 1000 }
status = "configured"
provenance = "official"

[catalog.providers.known.rate_limits.evidence]
at = "2026-11-01T00:00:00Z"
source = "provider-docs"

[catalog.providers.known.models."known-model".tool_call]
value = true
status = "verified-live"
provenance = "measured"

[catalog.providers.known.models."known-model".tool_call.evidence]
at = "2026-11-01T00:00:00Z"
source = "live-e2e"

[catalog.routes."claude.bare".restriction]
status = "restricted"
provenance = "measured"
note = "HTTP 402 fixture block; no fallback."

[catalog.routes."claude.bare".restriction.evidence]
at = "2026-11-04T00:00:00Z"
source = "live-e2e"
`;

writeFileSync(FIXTURE_CATALOG_PATH, FIXTURE_CATALOG_TOML);
const fixtureCatalog = loadCatalog(FIXTURE_CATALOG_PATH);

function run(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, LAUNCHER, ...args],
    env: { ...process.env, AGENT_CONFIG: REAL_CONFIG },
    stdout: "pipe",
    stderr: "pipe",
    // Real timeout (issue #122): a hung launcher is killed, never blocks CI.
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  return {
    exitCode: result.exitCode ?? 128 + (result.signalCode === "SIGKILL" ? 9 : 0),
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

// ---------------------------------------------------------------------------
// Unit: guide
// ---------------------------------------------------------------------------

describe("guide data", () => {
  test("the issue's topics exist with non-empty content", () => {
    const ids = GUIDE_TOPICS.map((t) => t.id);
    for (const required of ["distributed", "limits", "recovery", "quality", "routes", "status", "misfire"]) {
      expect(ids).toContain(required);
    }
    for (const topic of GUIDE_TOPICS) {
      expect(topic.title.length).toBeGreaterThan(0);
      expect(topic.summary.length).toBeGreaterThan(0);
      expect(topic.details.length).toBeGreaterThan(0);
    }
  });

  test("overview lists every topic; detail carries the full content", () => {
    const overview = buildGuideData(null);
    if (overview.topic !== null) throw new Error("expected guide overview");
    expect(overview.topics.map((t) => t.id).sort()).toEqual(
      GUIDE_TOPICS.map((t) => t.id).sort(),
    );
    const detail = buildGuideData("limits");
    if (detail.topic === null) throw new Error("expected guide detail");
    expect(detail.topic).toBe("limits");
    expect(detail.details.join("\n")).toContain("Quota scopes");
    expect(detail.related).not.toContain("limits");
  });

  test("unknown topic fails closed naming the valid topics", () => {
    expect(() => buildGuideData("nope")).toThrow(UnknownGuideTopicError);
    expect(() => buildGuideData("nope")).toThrow("routes, status");
  });

  test("guide text and JSON are rendered from the same data", () => {
    const data = buildGuideData("status");
    const text = renderGuideText(data);
    expect(text).toContain("agent-router guide status");
    expect(text).toContain("unknown");
    expect(JSON.parse(redactJson(data))).toEqual(data);
    const overview = buildGuideData(null);
    const overviewText = renderGuideText(overview);
    for (const topic of GUIDE_TOPICS) {
      expect(overviewText).toContain(`agent-router guide ${topic.id}`);
    }
  });

  test("not-yet-available fields are present and never route data", () => {
    expect(Object.keys(NOT_YET_AVAILABLE).sort()).toEqual(
      ["readiness", "recommendation", "reset_at", "usage"],
    );
  });
});

// ---------------------------------------------------------------------------
// Unit: routes data + human/JSON parity
// ---------------------------------------------------------------------------

describe("routes data", () => {
  const data = buildRoutesData(FIXTURE, fixtureCatalog);

  test("config facts are exact; catalog facts attach to the right route", () => {
    const known = data.routes.find((r) => r.id === "claude.known");
    expect(known?.shortcut).toBe("claude-known");
    expect(known?.default_model).toBe("known-model");
    expect(known?.cred).toEqual({ env: "KNOWN_API_KEY", infisical_required: false });
    expect(known?.catalog.quota_scope).toBe("account:known");
    expect(known?.catalog.rate_limits?.value).toEqual({ per_minute: 20, per_day: 1000 });
    // A model without a catalog entry stays absent (unknown).
    expect(known?.catalog.models).toEqual({ "known-model": expect.anything() });
    expect(known?.catalog.models["other-model"]).toBeUndefined();
  });

  test("unknown stays unknown: no catalog entry means nulls, never invented values", () => {
    const bare = data.routes.find((r) => r.id === "claude.bare");
    expect(bare?.catalog.quota_scope).toBeNull();
    expect(bare?.catalog.rate_limits).toBeNull();
    expect(bare?.catalog.e2e).toBeNull();
    expect(bare?.catalog.models).toEqual({});
    expect(bare?.default_model).toBeNull();
    // The not-yet-available markers exist exactly once at the top level.
    expect(Object.keys(data.not_yet_available)).toContain("usage");
  });

  test("human text renders the same facts, with explicit unknowns", () => {
    const text = renderRoutesText(data);
    expect(text).toContain("claude.known");
    expect(text).toContain("claude.bare");
    expect(text).toContain("quota scope: account:known");
    expect(text).toContain("rate limits: 20/min, 1000/day");
    expect(text).toContain("unknown"); // absent facts are stated, not hidden
    expect(text).toContain("not yet available: readiness (#90/T004)");
  });

  test("restricted routes render RESTRICTED, never unknown", () => {
    const text = renderRoutesText(data);
    expect(text).toContain("RESTRICTED: HTTP 402 fixture block");
    expect(text).not.toContain("RESTRICTED: HTTP 429");
  });

  test("JSON output is the redacted canonical form of the human source data", () => {
    const json = JSON.parse(redactJson(data)) as typeof data;
    expect(json.routes.map((r) => r.id)).toEqual(data.routes.map((r) => r.id));
    expect(json.config).toBe(FIXTURE_CATALOG_PATH);
  });

  test("credential env NAME survives redaction under a non-secret-shaped key", () => {
    const text = renderRoutesText(data);
    const json = JSON.parse(redactJson(data)) as typeof data;
    // Human and JSON agree on the credential env name; only names travel.
    for (const route of data.routes) {
      const rendered = json.routes.find((r) => r.id === route.id);
      expect(rendered?.cred).toEqual(route.cred);
      if (route.cred) {
        expect(text).toContain(`credential: env ${route.cred.env}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Human output redaction boundary (issue #122)
// ---------------------------------------------------------------------------

/** Secret-shaped values spanning every SECRET_VALUE predicate (incl. JWT). */
const SECRETS = [
  "sk-inject1234567890",
  `ghp_${"A".repeat(36)}`,
  "AKIA" + "IOSFODNN7EXAMPLE",
  "eyJhbGciOiJub25lIn0.eyJzZWNyZXQiOiJ2YWx1ZTEyMzQ1Njc4OTAifQ.c2lnbmF0dXJlLXZhbHVl",
  "Bearer abcdefgh12345678",
  "xoxb-" + "inject1234567890",
] as const;

/** Hostile strings bypass EvidenceSource typing on purpose (issue #122). */
function hostileEvidence(source: string) {
  return { at: "2026-11-01T00:00:00Z", source } as unknown as Attested<never>["evidence"];
}

/** RoutesData with a secret-shaped value in EVERY string slot the human
 * renderer interpolates. `poison()` cycles SECRETS so each value lands on
 * at least one slot; the assertions below then prove none of them leaks.
 * `poisonModelIds=false` leaves `catalog.models` keys alone: contract's
 * `redact()` redacts values, never object KEYS, so the JSON-parity test
 * compares value positions only (model ids are repo config identifiers). */
function poisonedRoutesData(poisonModelIds = true): RoutesData {
  const data = JSON.parse(
    JSON.stringify(buildRoutesData(FIXTURE, fixtureCatalog)),
  ) as RoutesData;
  let i = 0;
  const poison = () => SECRETS[i++ % SECRETS.length];
  data.config = poison();
  for (const route of data.routes) {
    route.id = poison();
    route.harness = poison();
    route.adapter = poison();
    route.shortcut = poison();
    route.default_model = poison();
    route.models = [poison(), poison()];
    if (route.cred) route.cred.env = poison();
    route.note = poison();
    route.catalog.billing = poison();
    route.catalog.quota_scope = poison();
    route.catalog.terms = poison();
    if (route.catalog.rate_limits) {
      route.catalog.rate_limits.provenance = poison() as never;
      route.catalog.rate_limits.evidence = hostileEvidence(poison());
    }
    if (route.catalog.restriction) {
      route.catalog.restriction.provenance = poison() as never;
      route.catalog.restriction.note = poison();
      route.catalog.restriction.evidence = hostileEvidence(poison());
    }
    if (route.catalog.e2e) {
      route.catalog.e2e.value = [{ model: poison(), tool_call: true }] as never;
      route.catalog.e2e.provenance = poison() as never;
      route.catalog.e2e.evidence = hostileEvidence(poison());
    }
    const id1 = poisonModelIds ? poison() : "m1";
    const id2 = poisonModelIds ? poison() : "m2";
    route.catalog.models = Object.fromEntries(
      [id1, id2].map((m) => [
        m,
        {
          tool_call: {
            value: true,
            status: "verified-live",
            provenance: poison(),
            evidence: hostileEvidence(poison()),
          } as never,
          context_window: null,
          discouraged_reason: null,
          pricing: null,
        },
      ]),
    ) as Record<string, ModelFactsData>;
  }
  return data;
}

describe("human output redaction boundary (#122)", () => {
  test("no secret-shaped value reaches renderRoutesText, from any slot", () => {
    const data = poisonedRoutesData();
    const text = renderRoutesText(data);
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
    }
    // The boundary engaged (redacted, not silently dropped).
    expect(text).toContain("[redacted]");
    expect(text).toContain("note: [redacted]");
    expect(text).toContain("RESTRICTED: [redacted]");
  });

  test("renderRoutesText and redactJson agree on a poisoned note", () => {
    // Value positions only: contract's redact() never renames object keys.
    const data = poisonedRoutesData(false);
    const json = JSON.parse(redactJson(data)) as RoutesData;
    for (const route of json.routes) {
      expect(route.note).toBe("[redacted]");
    }
    const text = renderRoutesText(data);
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
      expect(redactJson(data)).not.toContain(secret);
    }
  });

  test("JWT is secret-shaped on BOTH paths (one shared boundary)", () => {
    const jwt = SECRETS[3];
    expect(redactJson({ note: jwt })).toContain("[redacted]");
    const data = poisonedRoutesData();
    expect(renderRoutesText(data)).not.toContain(jwt);
  });

  test("no secret-shaped value reaches renderGuideText (detail + overview)", () => {
    const detail = renderGuideText({
      command: "guide",
      topic: SECRETS[0],
      title: SECRETS[1],
      summary: SECRETS[2],
      details: [SECRETS[3], SECRETS[4]],
      related: [SECRETS[5]],
      not_yet_available: {},
    });
    const overview = renderGuideText({
      command: "guide",
      topic: null,
      topics: SECRETS.map((s) => ({ id: s, title: s, summary: s })),
      not_yet_available: {},
    });
    for (const secret of SECRETS) {
      expect(detail).not.toContain(secret);
      expect(overview).not.toContain(secret);
    }
    expect(detail).toContain("[redacted]");
  });

  test("unknown guide topic echo is length-bounded and secret-redacted", () => {
    const long = "x".repeat(5000);
    let message = "";
    try {
      buildGuideData(long);
      throw new Error("expected UnknownGuideTopicError");
    } catch (error) {
      if (!(error instanceof UnknownGuideTopicError)) throw error;
      message = error.message;
    }
    // Bounded: the 5000-char run is clipped, the valid topics still named.
    expect(message.length).toBeLessThan(400);
    expect(message).not.toContain("xxxxx".repeat(50));
    expect(message).toContain("valid topics: routes");
    // Secret-shaped argv is redacted, never echoed.
    let secretMessage = "";
    try {
      buildGuideData(`sk-inject1234567890${"y".repeat(30)}`);
      throw new Error("expected UnknownGuideTopicError");
    } catch (error) {
      if (!(error instanceof UnknownGuideTopicError)) throw error;
      secretMessage = error.message;
    }
    expect(secretMessage).not.toContain("sk-inject1234567890");
    expect(secretMessage).toContain("[redacted]");
  });

  test("long non-secret note is clipped, not echoed in full", () => {
    const data = poisonedRoutesData();
    data.routes[0]!.note = "a".repeat(500);
    const text = renderRoutesText(data);
    expect(text).toContain("…[clipped]");
    expect(text).not.toContain("a".repeat(300));
  });
});

// ---------------------------------------------------------------------------
// Unit: help data
// ---------------------------------------------------------------------------

describe("help data", () => {
  test("subcommands and further entries are backed by the usage text", () => {
    const usage = "usage:\n  agent-router list\n  agent-router models <provider>\n  agent-router shortcuts\n  agent-router check\n  agent-router attest status [--json]\n  agent-router guide [topic]\n  agent-router routes [--json]\n  agent-router help\n";
    const data = buildHelpData(usage);
    expect(data.usage).toBe(usage);
    // Every listed subcommand's first word must exist in the usage text.
    for (const sub of data.subcommands) {
      const head = sub.name.split(" ")[0];
      expect(usage).toContain(`agent-router ${head}`);
    }
    for (const entry of data.further) {
      expect(entry.command).toMatch(/^agent-router (guide|routes)/);
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: real launcher, real config (cold-reader contract)
// ---------------------------------------------------------------------------

describe("launcher integration", () => {
  test("`agent-router help` keeps its short entry point and points deeper", () => {
    const result = run(["help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("usage:");
    // Progressive disclosure: the entry stays bounded and names the doors.
    // 130 leaves headroom for new subcommand entries (#219 `agent-router review`,
    // #291 `agent-router task transfer`) while still failing if help degenerates
    // into an unbounded dump.
    expect(result.stdout.split("\n").length).toBeLessThanOrEqual(130);
    expect(result.stdout).toContain("agent-router guide [topic]");
    expect(result.stdout).toContain("agent-router routes [--json]");
  }, 60000);

  test("`agent-router help --json` quotes the same usage text", () => {
    const human = run(["help"]);
    const result = run(["help", "--json"]);
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout) as { command: string; usage: string };
    expect(data.command).toBe("help");
    // console.log appends the final newline the usage string lacks.
    expect(data.usage + "\n").toBe(human.stdout);
  }, 60000);

  test("`agent-router help --json` accepts exactly that form; extra args exit 2", () => {
    expect(run(["help", "--json", "extra"]).exitCode).toBe(2);
    expect(run(["--help", "--json"]).exitCode).toBe(2);
  }, 60000);

  test("`--help` spelling stays plain (no accidental --json contract)", () => {
    const result = run(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(() => JSON.parse(result.stdout)).toThrow();
    expect(run(["--help", "--json"]).exitCode).toBe(2);
  }, 60000);

  test("every guide topic is reachable and exits 0", () => {
    const overview = run(["guide"]);
    expect(overview.exitCode).toBe(0);
    for (const topic of GUIDE_TOPICS) {
      const detail = run(["guide", topic.id]);
      expect(detail.exitCode).toBe(0);
      expect(detail.stdout).toContain(`agent-router guide ${topic.id}`);
    }
    // The overview itself stays small: no giant always-on prompt.
    expect(overview.stdout.split("\n").length).toBeLessThanOrEqual(20);
  }, 60000);

  test("unknown guide topic and extra args exit 2", () => {
    const bad = run(["guide", "bogus"]);
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toContain("valid topics");
    expect(run(["guide", "limits", "extra"]).exitCode).toBe(2);
    expect(run(["routes", "extra"]).exitCode).toBe(2);
    expect(run(["routes", "--json", "extra"]).exitCode).toBe(2);
  }, 60000);

  test("`agent-router routes` human and --json agree on the route set and credentials", () => {
    const human = run(["routes"]);
    expect(human.exitCode).toBe(0);
    const json = run(["routes", "--json"]);
    expect(json.exitCode).toBe(0);
    const data = JSON.parse(json.stdout) as {
      routes: Array<{
        id: string;
        catalog: { quota_scope: string | null };
        cred: { env: string; infisical_required: boolean } | null;
        cred_kind: "infisical" | "harness-native" | "anonymous";
      }>;
      not_yet_available: Record<string, unknown>;
    };
    const humanIds = human.stdout
      .split("\n")
      .filter((line) => /^\S+\.\S+ \[/.test(line))
      .map((line) => line.split(" ")[0]);
    expect(data.routes.map((r) => r.id)).toEqual(humanIds);
    expect(Object.keys(data.not_yet_available)).toContain("readiness");
    // Real catalog facts come through with their scopes.
    const scopes = Object.fromEntries(data.routes.map((r) => [r.id, r.catalog.quota_scope]));
    expect(scopes["claude.openrouter-free"]).toBe("account:openrouter");
    expect(scopes["omp.opencode-go"]).toBeUndefined();
    // Credential info agrees between human and JSON: env NAME only, never a
    // value, and the JSON key survives redaction (`cred`, not `credential`).
    for (const route of data.routes) {
      if (route.cred) {
        expect(human.stdout).toContain(`credential: env ${route.cred.env}`);
        expect(route.cred_kind).toBe("infisical");
      } else if (route.cred_kind === "anonymous") {
        // A credential-free public endpoint is a distinct kind, never
        // reported as the harness's own login.
        expect(human.stdout).toContain("credential: none (anonymous free tier");
      } else {
        expect(route.cred_kind).toBe("harness-native");
        expect(human.stdout).toContain("credential: harness-native login");
      }
    }
    const anonymous = data.routes.filter((r) => r.cred_kind === "anonymous");
    expect(anonymous.map((r) => r.id)).toEqual(["omp.ovhcloud", "opencode.ovhcloud"]);
    expect(anonymous[0].cred).toBeNull();
    const deepseek = data.routes.find((r) => r.id === "claude.deepseek");
    expect(deepseek?.cred).toEqual({ env: "DEEPSEEK_API_KEY", infisical_required: false });
    expect(json.stdout).toContain("DEEPSEEK_API_KEY");
  }, 60000);

  test("`agent-router list` output contract is unchanged", () => {
    const result = run(["list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ROUTE");
    expect(result.stdout).toContain("'agent-router models <provider>' for credential names");
  }, 60000);

  test("`agent-router guide` never launches a process (no harness, no injection)", () => {
    const result = run(["guide", "misfire"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("ARGV");
  }, 60000);
});
