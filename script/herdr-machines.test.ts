#!/usr/bin/env bun

import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { planSync, type DesiredMachine, type SavedMachine } from "./herdr-machines";

const ROOT = dirname(dirname(realpathSync(import.meta.path)));
const manifest = JSON.parse(readFileSync(join(ROOT, "config", "herdr-machines.json"), "utf8"));

const wanted: DesiredMachine[] = [
  { nodeId: "macos", label: "Mac · macOS", target: "mac-target", session: "default", enabled: true },
  { nodeId: "wsl-ubuntu", label: "WSL · Ubuntu", target: "wsl-target", session: "default", enabled: true },
];

const saved = (values: Partial<SavedMachine> & Pick<SavedMachine, "id" | "label" | "target" | "session">): SavedMachine => ({
  enabled: true,
  ...values,
});

describe("Herdr machine catalog plan", () => {
  test("the committed catalog declares all client partitions without secrets", () => {
    expect(manifest.version).toBe(1);
    expect(manifest.clients.windows).toHaveLength(2);
    expect(manifest.clients.macos).toHaveLength(2);
    expect(manifest.clients.wsl).toEqual([]);
    expect(JSON.stringify(manifest)).not.toMatch(/(private.?key|token|password|100\.\d+\.\d+\.\d+)/i);
    expect(manifest.clients.windows.find((item: DesiredMachine) => item.nodeId === "wsl-ubuntu").allowAdd).toBe(false);
    expect(manifest.clients.macos.find((item: DesiredMachine) => item.nodeId === "wsl-ubuntu").allowAdd).toBe(false);
  });

  test("plans a label rename for an exact target and session", () => {
    const plan = planSync(wanted, [
      saved({ id: "p1", label: "old label", target: "mac-target", session: "default" }),
      saved({ id: "p2", label: "WSL · Ubuntu", target: "wsl-target", session: "default" }),
    ]);
    expect(plan.renames).toEqual([
      expect.objectContaining({ profile: expect.objectContaining({ id: "p1" }), label: "Mac · macOS" }),
    ]);
    expect(plan.additions).toEqual([]);
    expect(plan.enables).toEqual([]);
    expect(plan.unmanaged).toEqual([]);
  });

  test("treats a different session as a missing profile and preserves the old one", () => {
    const prior = saved({ id: "old", label: "WSL · worker 1", target: "wsl-target", session: "old-session" });
    const plan = planSync([wanted[1]], [prior]);
    expect(plan.additions).toEqual([wanted[1]]);
    expect(plan.unmanaged).toEqual([prior]);
    expect(plan.renames).toEqual([]);
  });

  test("reports unknown profiles without planning their removal", () => {
    const extra = saved({ id: "extra", label: "Ubuntu2", target: "old-wsl", session: "default" });
    const plan = planSync([wanted[0]], [
      saved({ id: "mac", label: "Mac · macOS", target: "mac-target", session: "default" }),
      extra,
    ]);
    expect(plan.unmanaged).toEqual([extra]);
    expect(plan.additions).toEqual([]);
  });

  test("plans to re-enable a desired disabled profile only for an applied sync", () => {
    const plan = planSync([wanted[1]], [saved({ id: "disabled", label: wanted[1].label, target: wanted[1].target, session: wanted[1].session, enabled: false })]);
    expect(plan.enables).toEqual([
      expect.objectContaining({ profile: expect.objectContaining({ id: "disabled" }), nodeId: "wsl-ubuntu" }),
    ]);
  });

  test("rejects ambiguous duplicate saved profiles", () => {
    const duplicate = saved({ id: "same-target", label: "Mac", target: "mac-target", session: "default" });
    expect(() => planSync([wanted[0]], [duplicate, { ...duplicate, id: "duplicate" }])).toThrow(
      "multiple saved profiles match mac-target/default",
    );
  });
});
