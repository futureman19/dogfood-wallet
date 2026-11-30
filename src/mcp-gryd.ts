// Gryd agent tools for the Dogfood MCP server.
//
// Owner decision 2026-11-30: the Gryd agent loop may be driven over MCP so an AI harness can
// operate its shopkeeper with tool calls instead of CLI strings. What is exposed is the set of
// FREE, receipt-verified signed writes and reads (amount 0, no hold on success — every one was
// executed live 2026-11-30). Everything that moves coins or cannot be proven from a receipt stays
// human-only and is deliberately absent here:
//   agent mint (broadcast), agent fund/withdraw, allowlist, kill, market list/buy/cancel,
//   agent.create / agent.authorize (ownership), agent.invoke / agent.approach (hold by design).
// The same payment guard, killfile, body contract validation and receipt verification that the
// CLI uses apply unchanged; a hold is never cleared or retried here.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { postAgent } from "./gryd-post";
import { mintAgent } from "./gryd-mint";
import { propertyKey } from "./gryd-buy";
import { loadVault } from "./vault";
import { inspectPaymentHold } from "./payment-guard";

export const GRYD_FREE_ACTIONS = [
  "agent.mine",
  "agent.update",
  "agent.brain.update",
  "agent.brain.read",
  "agent.capability.grant",
  "agent.capability.revoke",
  "agent.capabilities.read",
  "agent.schedule.create",
  "agent.schedule.update",
  "agent.schedule.delete",
  "agent.schedule.list",
  "agent.action.dry_run",
  "agent.action.execute",
  "agent.runs",
  "agent.transactions",
  "agent.actions.read",
] as const;
export type GrydFreeAction = (typeof GRYD_FREE_ACTIONS)[number];

const GLOBAL_ACTIONS = new Set<string>(["agent.mine"]);
const HUMAN_ONLY = /\.(fund|withdraw|authorize|create|invoke|approach|list|buy|cancel_listing)$|^agent-(mint|deposit|list|buy|cancel)/;

function text(obj: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }],
    isError,
  };
}

function propertyPubkey(root: string): string {
  return propertyKey(loadVault(root).key).toPublicKey().toString();
}

function receiptOf(root: string, nonce: string): unknown {
  const path = join(root, "gryd-posts", `${nonce}.receipt.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Completed agent registrations this vault made on Gryd (newest first). Never returns keys. */
export function registrations(root: string): { agentId: string; txid: string; name: string | null; ownerAddress: string | null; at: string | null }[] {
  const dir = join(root, "gryd-registrations");
  if (!existsSync(dir)) return [];
  const out: { agentId: string; txid: string; name: string | null; ownerAddress: string | null; at: string | null }[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json") || /\.(intent|response|failure|profile)\.json$/.test(file)) continue;
    try {
      const d = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
      const profile = (d.profile ?? {}) as Record<string, unknown>;
      const body = (d.body ?? {}) as Record<string, unknown>;
      const agentId = (d.agentId ?? profile.id ?? null) as string | null;
      if (!agentId) continue;
      out.push({
        agentId,
        txid: String(d.txid ?? file.replace(/\.json$/, "")),
        name: (profile.name ?? body.name ?? null) as string | null,
        ownerAddress: (d.owner_address ?? d.ownerAddress ?? profile.ownerAddress ?? null) as string | null,
        at: (d.registeredAt ?? d.at ?? null) as string | null,
      });
    } catch {
      // unreadable partial record — skip, never fail the listing
    }
  }
  return out.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "")).reverse();
}

export function registerGrydTools(server: McpServer, root: string): void {
  const description =
    "Operate this vault's Gryd (gryd.world) agents with FREE signed writes/reads (amount 0): " +
    "profile (agent.update), brain (agent.brain.update), abilities (agent.capability.grant/revoke, agent.capabilities.read), " +
    "schedules (agent.schedule.create/update/delete/list), actions (agent.action.dry_run then agent.action.execute), " +
    "reads (agent.mine, agent.runs, agent.transactions, agent.actions.read). Signs with the property key. " +
    "Success = status 'verified' with Gryd's receipt (decision + auditEventId). NEVER exposed here: mint, funding, " +
    "market, allowlist — ask the human. Dry-run before execute. If the result reports a hold, STOP and hand the human " +
    "docs/payment-recovery.md; never retry.";

  server.registerTool(
    "gryd_operate",
    {
      description,
      inputSchema: {
        action: z.enum(GRYD_FREE_ACTIONS).describe("Gryd action id (see description)"),
        agentId: z.string().optional().describe("object:N — required for every action except agent.mine"),
        body: z.record(z.string(), z.unknown()).optional().describe("Action body, validated against Gryd's contract table"),
        routeExtra: z
          .object({ grantId: z.string().optional(), scheduleId: z.string().optional() })
          .optional()
          .describe("grantId for agent.capability.revoke; scheduleId for agent.schedule.update/delete"),
      },
    },
    async ({ action, agentId, body, routeExtra }) => {
      try {
        if (HUMAN_ONLY.test(action)) return text({ ok: false, error: `${action} is human-only and not available over MCP` }, true);
        const route: Record<string, unknown> = { signer: "property" };
        if (GLOBAL_ACTIONS.has(action)) {
          if (agentId) return text({ ok: false, error: `${action} is a global action; do not pass agentId` }, true);
        } else {
          if (!agentId) return text({ ok: false, error: `agentId is required for ${action}` }, true);
          route.agentId = agentId;
        }
        for (const k of ["grantId", "scheduleId"] as const) if (routeExtra?.[k]) route[k] = routeExtra[k];
        const finalBody: Record<string, unknown> = { ...(body ?? {}) };
        if (action === "agent.mine" && finalBody.owner_address === undefined) finalBody.owner_address = propertyPubkey(root);
        const result = await postAgent({ root, action, input: { route, body: finalBody } });
        if (result.status !== "verified" || result.held) {
          return text(
            { ok: false, status: result.status, held: result.held, reason: result.reason ?? null, hold: inspectPaymentHold(root), next: "STOP. Hand the human docs/payment-recovery.md. Do not retry." },
            true,
          );
        }
        return text({ ok: true, action, agentId: agentId ?? null, status: result.status, held: false, amount: result.amount, receipt: receiptOf(root, result.nonce) });
      } catch (e) {
        const r = (e as { result?: { status?: string; held?: boolean; nonce?: string } }).result;
        return text(
          {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
            status: r?.status ?? null,
            held: r?.held ?? null,
            hold: inspectPaymentHold(root),
            next: "STOP. Do not retry. If a hold is present the human reconciles it per docs/payment-recovery.md.",
          },
          true,
        );
      }
    },
  );

  server.registerTool(
    "gryd_agent_preview",
    {
      description:
        "FREE mint preview for a new Gryd agent: propertyAddress, propertyPubkey, minerFee, inputs/outputs. Nothing is signed, no hold. The mint itself (miner fee) is human-only: give the human the exact `agent-mint` command.",
      inputSchema: {
        name: z.string().min(1).max(60).describe("Agent name"),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      },
    },
    async ({ name, lat, lng }) => {
      try {
        const preview = await mintAgent({ root, name, lat, lng, noBroadcast: true });
        return text({ ok: true, ...preview, next: `Human runs: bun src/cli.ts agent-mint "${name}" ${lat} ${lng}` });
      } catch (e) {
        return text({ ok: false, error: e instanceof Error ? e.message : String(e) }, true);
      }
    },
  );

  server.registerTool(
    "gryd_agent_registrations",
    { description: "List the Gryd agents this vault registered on-chain (object ids, mint txids). No keys." },
    async () => text({ ok: true, agents: registrations(root) }),
  );
}
