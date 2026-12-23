import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const script = join(import.meta.dir, "ocr-key.ts");

describe("retired OCR credentials", () => {
  test("managed configuration has no usable provider", () => {
    const config = JSON.parse(readFileSync(join(import.meta.dir, "../home/config/opencodereview.json"), "utf8"));
    expect(config.provider).toBe("disabled");
    expect(Object.keys(config.custom_providers)).toEqual(["disabled"]);
    expect(config.custom_providers.disabled.api_key_cmd).toBe("ocr-key disabled");
    expect(config.custom_providers.disabled.url).toBe("https://disabled.invalid");
    expect(config.providers).toBeUndefined();
  });

  for (const provider of ["minimax", "opencode-go", "mistral", "logfare", "constructor", "disabled", "unknown", ""]) {
    for (const args of [[], ["--emit-injected-key"]]) {
      test(`rejects ${provider || "(empty)"} ${args.join(" ")} even with ambient keys and nonce`, () => {
        const result = Bun.spawnSync([process.execPath, script, provider, ...args], {
          env: { ...process.env, OCR_KEY_HOP_NONCE: "fixture", MINIMAX_M_PLAN_KEY: "fixture-plan", OPENCODE_API_KEY: "fixture-go", LOGFARE_API_KEY: "fixture-logfare", MISTRAL_API_KEY: "fixture-mistral" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode).toBe(1);
        expect(result.stdout.toString()).toBe("");
        expect(result.stderr.toString()).toContain("credential retrieval disabled");
        expect(result.stderr.toString()).not.toContain("fixture-");
      });
    }
  }
});
