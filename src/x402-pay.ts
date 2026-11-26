import { withPaymentGuard } from "./payment-guard";
import { readFileSync } from "node:fs";
import { loadVault, loadUsage, vaultPaths } from "./vault";
import { loadPolicyEnvelope } from "./brc181";
import { findPermit, commitPermit, releasePermit, spendPermit } from "./permits";
import { loadInboxTips } from "./inbox-tips";

/** Shared CLI/MCP rail order. Only a typed UNSUPPORTED advances currencies. */
export async function payX402(root: string, url: string) {
  return withPaymentGuard(root, "x402-pay", async (guard) => {
    const vault = loadVault(root);
    const { settleBsvX402, BsvX402Error } = await import("./bsv-x402");
    // Recent own sends, so the client can mask WoC's confirmed-only unspent view.
    const ownSpendTxids: string[] = [];
    try {
      const lines = readFileSync(vaultPaths(root).log, "utf8").trim().split("\n");
      for (const line of lines.slice(-200)) {
        try {
          const row = JSON.parse(line) as { kind?: string; asset?: string; txid?: unknown };
          if (row.kind === "send" && row.asset === "bsv" && typeof row.txid === "string") ownSpendTxids.push(row.txid);
        } catch { /* ignore torn lines */ }
      }
    } catch { /* no log yet */ }
    try {
      const r = await settleBsvX402({
        url,
        key: vault.key,
        from: vault.address,
        policy: vault.policy,
        usage: loadUsage(root, new Date(), "bsv"),
        brc181SpentTotal: loadUsage(root, new Date(), "brc181-bsv").spentLifetime,
        ownSpendTxids: ownSpendTxids.slice(-10),
        // S9: received message-tip pins are owned inbox anchors — exclude
        // them from BSV coin selection exactly like the guarded send rails.
        // Lazy like policyEnvelope: a corrupt tip store fails closed on the
        // BSV path and never blocks an unrelated non-BSV rail.
        get inboxTips() { return loadInboxTips(root); },
        permitHooks: {
          find: (to, amount) => findPermit(root, to, amount)?.id,
          commit: (id) => { commitPermit(root, id); },
          release: (id) => { releasePermit(root, id); },
          spend: (id, txid) => { spendPermit(root, id, txid); },
        },
        // Load the signed BSV policy only if a BSV requirement is offered.
        get policyEnvelope() {
          const loaded = loadPolicyEnvelope(vaultPaths(root).brc181);
          if (!loaded.ok) throw new BsvX402Error(loaded.code, loaded.message);
          return loaded.envelope;
        },
        beforeSign: guard.reserve,
        onSpend: guard.log,
      });
      return r;
    } catch (e) {
      // Policy, funding, and settlement failures never switch currencies.
      if (!(e instanceof BsvX402Error) || e.code !== "UNSUPPORTED") throw e;
    }
    const { deriveEvmAddress } = await import("./evm");
    const { settleUsdcX402, UsdcX402Error } = await import("./evm-x402");
    try {
      const r = await settleUsdcX402({
        url,
        key: vault.key,
        from: deriveEvmAddress(vault.key),
        requireReceipt: true,
        pocket: vault.policy.evm?.usdc,
        killfileOn: vault.policy.killfileOn,
        usage: loadUsage(root, new Date(), "usdc-base"),
        brc181SpentTotal: loadUsage(root, new Date(), "brc181-usdc-base").spentLifetime,
        // Load the signed policy only if a USDC/Base requirement is offered.
        get policyEnvelope() {
          const loaded = loadPolicyEnvelope(vaultPaths(root).brc181);
          if (!loaded.ok) throw new UsdcX402Error(loaded.code, loaded.message);
          return loaded.envelope;
        },
        beforeSign: guard.reserve,
        onSpend: guard.log,
      });
      return r;
    } catch (e) {
      // No base/USDC requirement offered? Try the Solana pocket before failing.
      if (!(e instanceof UsdcX402Error) || e.code !== "UNSUPPORTED") throw e;
      const { deriveSolanaAddress } = await import("./solana");
      const { settleSolanaX402, SolanaX402Error } = await import("./solana-x402");
      const r = await settleSolanaX402({
        url,
        key: vault.key,
        from: deriveSolanaAddress(vault.key),
        requireReceipt: true,
        pocket: vault.policy.solana?.usdc,
        killfileOn: vault.policy.killfileOn,
        usage: loadUsage(root, new Date(), "usdc-solana"),
        brc181SpentTotal: loadUsage(root, new Date(), "brc181-usdc-solana").spentLifetime,
        // Load the signed policy only if a USDC/Solana requirement is offered.
        get policyEnvelope() {
          const loaded = loadPolicyEnvelope(vaultPaths(root).brc181);
          if (!loaded.ok) throw new SolanaX402Error(loaded.code, loaded.message);
          return loaded.envelope;
        },
        beforeSign: guard.reserve,
        onSpend: guard.log,
      });
      return r;
    }
  });
}
