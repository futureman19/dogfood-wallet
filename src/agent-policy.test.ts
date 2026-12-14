import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentsPolicyFile, resolveAgentPolicy } from "./agent-policy";
import type { Policy } from "./policy";

const BASE: Policy = {
  maxSatsPerTx: 10_000,
  maxSatsPerDay: 50_000,
  maxSatsLifetime: null,
  killfileOn: false,
  allowlist: ["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "1BoatSLRHtKNngkdXEeobR76b53LETtpyT"],
};

describe("per-agent policy enforcement (src/agent-policy.ts)", () => {
  test("returns base policy unchanged when agentName is omitted or unknown", () => {
    expect(resolveAgentPolicy(BASE, undefined, {})).toEqual({ policy: BASE, paused: false });
    expect(resolveAgentPolicy(BASE, "unknown", {})).toEqual({ policy: BASE, paused: false });
  });

  test("tightens per-tx, daily, and allowlist limits and never loosens base vault caps", () => {
    const res = resolveAgentPolicy(BASE, "Courier", {
      Courier: {
        maxSatsPerTx: 500,
        maxSatsPerDay: 2_000,
        allowlist: ["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "1NotInBaseAllowlist"],
      },
    });
    expect(res.paused).toBe(false);
    expect(res.policy.maxSatsPerTx).toBe(500);
    expect(res.policy.maxSatsPerDay).toBe(2_000);
    expect(res.policy.allowlist).toEqual(["1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"]);

    const loose = resolveAgentPolicy(BASE, "Aggressive", {
      Aggressive: { maxSatsPerTx: 999_999, maxSatsPerDay: 999_999, paused: true },
    });
    expect(loose.paused).toBe(true);
    expect(loose.policy.maxSatsPerTx).toBe(10_000);
    expect(loose.policy.maxSatsPerDay).toBe(50_000);
  });

  test("loadAgentsPolicyFile reads valid agents.json and fails closed on malformed data", () => {
    const dir = mkdtempSync(join(tmpdir(), "dogfood-agents-"));
    try {
      expect(loadAgentsPolicyFile(dir)).toEqual({});
      writeFileSync(
        join(dir, "agents.json"),
        JSON.stringify({ ResearchBot: { maxSatsPerTx: 1000, maxSatsPerDay: 5000, paused: false } }),
      );
      expect(loadAgentsPolicyFile(dir)).toEqual({
        ResearchBot: { maxSatsPerTx: 1000, maxSatsPerDay: 5000, paused: false, allowlist: undefined },
      });

      writeFileSync(join(dir, "agents.json"), JSON.stringify({ Bad: { maxSatsPerTx: -5, maxSatsPerDay: 100 } }));
      expect(() => loadAgentsPolicyFile(dir)).toThrow(/maxSatsPerTx/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
