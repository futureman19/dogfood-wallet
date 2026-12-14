import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Policy } from "./policy";

export type AgentPolicyOverride = {
  maxSatsPerTx: number;
  maxSatsPerDay: number | null;
  paused?: boolean;
  allowlist?: string[] | null;
};

export type AgentsPolicyFile = Record<string, AgentPolicyOverride>;

function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function intersectAllowlist(base: string[] | null, override: string[] | null | undefined): string[] | null {
  if (override === undefined || override === null) return base;
  if (base === null) return [...override];
  const baseSet = new Set(base);
  return override.filter((addr) => baseSet.has(addr));
}

export function parseAgentPolicyOverride(name: string, raw: unknown): AgentPolicyOverride {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid agent policy for "${name}": expected object.`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.maxSatsPerTx !== "number" || !Number.isSafeInteger(obj.maxSatsPerTx) || obj.maxSatsPerTx < 0) {
    throw new Error(`Invalid agents["${name}"].maxSatsPerTx: nonnegative safe integer required.`);
  }
  if (
    obj.maxSatsPerDay !== null &&
    (typeof obj.maxSatsPerDay !== "number" || !Number.isSafeInteger(obj.maxSatsPerDay) || obj.maxSatsPerDay < 0)
  ) {
    throw new Error(`Invalid agents["${name}"].maxSatsPerDay: nonnegative safe integer or null required.`);
  }
  if (obj.paused !== undefined && typeof obj.paused !== "boolean") {
    throw new Error(`Invalid agents["${name}"].paused: boolean required.`);
  }
  if (
    obj.allowlist !== undefined &&
    obj.allowlist !== null &&
    (!Array.isArray(obj.allowlist) || !obj.allowlist.every((x) => typeof x === "string"))
  ) {
    throw new Error(`Invalid agents["${name}"].allowlist: string[] or null required.`);
  }
  return {
    maxSatsPerTx: obj.maxSatsPerTx,
    maxSatsPerDay: obj.maxSatsPerDay,
    paused: obj.paused,
    allowlist: obj.allowlist as string[] | null | undefined,
  };
}

/**
 * Resolves the effective policy for a named agent by tightening (never loosening)
 * the vault's base policy with the agent's own override.
 */
export function resolveAgentPolicy(
  base: Policy,
  agentName: string | undefined,
  agents?: AgentsPolicyFile,
): { policy: Policy; paused: boolean } {
  if (!agentName || !agents || !Object.prototype.hasOwnProperty.call(agents, agentName)) {
    return { policy: base, paused: false };
  }
  const override = agents[agentName]!;
  return {
    paused: override.paused === true,
    policy: {
      ...base,
      maxSatsPerTx: Math.min(base.maxSatsPerTx, override.maxSatsPerTx),
      maxSatsPerDay: minNullable(base.maxSatsPerDay, override.maxSatsPerDay),
      allowlist: intersectAllowlist(base.allowlist, override.allowlist),
    },
  };
}

/**
 * Loads `<vaultRoot>/agents.json` if present (fail-closed on malformed JSON or invalid schema).
 */
export function loadAgentsPolicyFile(vaultRoot: string): AgentsPolicyFile {
  const path = join(vaultRoot, "agents.json");
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid agents.json: expected a JSON object.");
  }
  const out: AgentsPolicyFile = {};
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    out[name] = parseAgentPolicyOverride(name, entry);
  }
  return out;
}
