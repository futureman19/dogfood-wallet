import { PaymentHeldError, withPaymentGuard } from "./payment-guard";
import { appendFileSync } from "node:fs";
import { P2PKH, Transaction } from "@bsv/sdk";
import { evaluateSend, evaluateSweep, evaluateSplit, planSplit, DEFAULT_SPLIT_PIECE, isValidAddress } from "./policy";
import { loadUsage, loadVault, vaultPaths } from "./vault";
import { gateAgentSend, loadPolicyEnvelope } from "./brc181";
import { commitPermit, findPermit, releasePermit, spendPermit } from "./permits";
import { excludeInboxTips, loadInboxTips } from "./inbox-tips";

export type Utxo = { tx_hash: string; tx_pos: number; value: number };

export type SendResult =
  | { ok: true; txid: string; amount: number; to: string; fee: number }
  | { ok: false; code: string; message: string };

const WOC = "https://api.whatsonchain.com/v1/bsv/main";
const ARC_URL = "https://arc.gorillapool.io/v1/tx";

export async function defaultFetchUtxos(address: string, fetchFn: typeof fetch = fetch): Promise<Utxo[]> {
  const response = await fetchFn(`${WOC}/address/${address}/unspent`);
  if (!response.ok) throw new Error(`UTXO fetch failed: ${response.status}`);
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

export async function defaultFetchTxHex(txid: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const response = await fetchFn(`${WOC}/tx/${txid}/hex`);
  if (!response.ok) throw new Error(`Tx hex fetch failed: ${response.status}`);
  return (await response.text()).trim();
}

function isFeePolicyReject(message: string): boolean {
  return /fee/i.test(message) && /too low|insufficient|465|461/i.test(message);
}

export async function arcBroadcast(raw: string, fetchFn: typeof fetch): Promise<{ txid: string }> {
  const response = await fetchFn(ARC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rawTx: raw }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Broadcast failed: ${response.status} ${body}`);
  const parsed = JSON.parse(body) as { txid?: string; txStatus?: string; status?: number };
  // ARC may report transaction rejection in a successful HTTP response.
  if (!parsed.txid || parsed.txStatus === "REJECTED" || parsed.txStatus === "DOUBLE_SPEND_ATTEMPTED" || (parsed.status !== undefined && parsed.status >= 400)) {
    throw new Error(`Broadcast failed: ${body}`);
  }
  return { txid: parsed.txid };
}

async function wocBroadcast(raw: string, fetchFn: typeof fetch): Promise<{ txid: string }> {
  const response = await fetchFn(`${WOC}/tx/raw`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txhex: raw }),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`WoC broadcast failed: ${response.status} ${body}`);
  const parsed = JSON.parse(body) as unknown;
  if (typeof parsed !== "string" || parsed.length !== 64) {
    throw new Error(`WoC broadcast failed: ${body}`);
  }
  return { txid: parsed };
}

// ARC is the primary broadcaster. Miner fee policies differ: ARC rejects
// low-fee x402 settlement txs (461/465) that WoC still relays, so fee-policy
// rejections fall back to WoC. Other rejections (double-spend, malformed)
// are terminal and never fall back.
export async function defaultBroadcast(
  raw: string,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<{ txid: string }> {
  try {
    return await arcBroadcast(raw, fetchFn);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!isFeePolicyReject(message)) throw e;
    return wocBroadcast(raw, fetchFn);
  }
}

function feeFor(inputs: number, outputs: number): number {
  return 10 + inputs * 148 + outputs * 34;
}

export function selectUtxos(utxos: Utxo[], amount: number): { chosen: Utxo[]; fee: number; total: number } {
  const sorted = [...utxos].sort((a, b) => a.value - b.value);
  const chosen: Utxo[] = [];
  let total = 0;
  for (const u of sorted) {
    chosen.push(u);
    total += u.value;
    const fee = feeFor(chosen.length, 2);
    if (total >= amount + fee) return { chosen, fee, total };
  }
  return { chosen, fee: feeFor(Math.max(chosen.length, 1), 2), total };
}

export async function sendPayment(opts: {
  root: string;
  to: string;
  amount: number;
  note?: string;
  origin?: string;
  /** Optional miner-fee ceiling in sats; independent of local and signed policy. */
  maxFeeSats?: number;
  fetchUtxos?: (address: string) => Promise<Utxo[]>;
  fetchTxHex?: (txid: string) => Promise<string>;
  broadcast?: (raw: string) => Promise<{ txid: string }>;
}): Promise<SendResult> {
  if (opts.maxFeeSats !== undefined && (!Number.isSafeInteger(opts.maxFeeSats) || opts.maxFeeSats < 0)) {
    return { ok: false, code: "BAD_MAX_FEE", message: "REJECTED: maxFeeSats must be a finite nonnegative safe integer." };
  }
  try {
    return await withPaymentGuard(opts.root, "send", async (guard) => {
      const vault = loadVault(opts.root);
      const usage = loadUsage(opts.root);
      const decision = evaluateSend(vault.policy, opts.amount, opts.to, usage);
      // One-time human-approved permits waive ONLY the allowlist and caps for
      // the exact {to, amount} — never the killfile, never bad input, never a
      // BRC-181 envelope. The spend still logs and accrues to usage normally.
      let permitId: string | undefined;
      if (!decision.ok) {
        const waivable =
          decision.code === "ALLOWLIST" || decision.code === "CAP" || decision.code === "DAY" || decision.code === "LIFETIME";
        const permit = waivable ? findPermit(opts.root, opts.to, opts.amount) : undefined;
        if (!permit) return decision;
        commitPermit(opts.root, permit.id);
        permitId = permit.id;
      }
      // The permit burns at guard.reserve (payment commitment). Every earlier
      // failure — envelope gate, INSUFFICIENT, source verification, FEE_CAP —
      // releases it for a safe retry.
      let reserved = false;
      try {
      const loaded = loadPolicyEnvelope(vaultPaths(opts.root).brc181);
      if (!loaded.ok) return loaded;
      const pre = gateAgentSend({
        envelope: loaded.envelope,
        to: opts.to,
        amount: opts.amount,
        fee: 0,
        spentTotal: loadUsage(opts.root, new Date(), "brc181-bsv").spentLifetime,
        origin: opts.origin,
      });
      if (!pre.ok) return pre;

      let utxos: Utxo[];
      try {
        utxos = excludeInboxTips(await (opts.fetchUtxos ?? defaultFetchUtxos)(vault.address), loadInboxTips(opts.root));
      } catch (error) {
        return { ok: false, code: "INBOX_TIPS", message: error instanceof Error ? error.message : String(error) };
      }
      const outpoints = new Set<string>();
      let available = 0;
      for (const u of utxos) {
        const outpoint = `${u.tx_hash}.${u.tx_pos}`;
        if (!/^[0-9a-f]{64}$/.test(u.tx_hash) || !Number.isSafeInteger(u.tx_pos) || u.tx_pos < 0
          || !Number.isSafeInteger(u.value) || u.value <= 0 || outpoints.has(outpoint)) {
          throw new Error("Invalid send source metadata");
        }
        outpoints.add(outpoint);
        available += u.value;
        if (!Number.isSafeInteger(available)) throw new Error("Invalid send source total");
      }
      const { chosen, fee: estimatedFee, total } = selectUtxos(utxos, opts.amount);
      if (chosen.length === 0 || total < opts.amount + estimatedFee) {
        return {
          ok: false,
          code: "INSUFFICIENT",
          message: `REJECTED: Insufficient funds (${total} sats available, need ${opts.amount + estimatedFee}).`,
        };
      }
      const change = total - opts.amount - estimatedFee;
      // Preserve the existing signed-policy rejection before source lookups.
      const plannedFee = estimatedFee + (change > 1 ? 0 : change);
      const post = gateAgentSend({
        envelope: loaded.envelope,
        to: opts.to,
        amount: opts.amount,
        fee: plannedFee,
        spentTotal: loadUsage(opts.root, new Date(), "brc181-bsv").spentLifetime,
        origin: opts.origin,
      });
      if (!post.ok) return post;

      const fetchTxHex = opts.fetchTxHex ?? defaultFetchTxHex;
      const tx = new Transaction();
      const ownScript = new P2PKH().lock(vault.address).toHex();
      for (const u of chosen) {
        const hex = await fetchTxHex(u.tx_hash);
        const source = Transaction.fromHex(hex);
        const output = source.outputs[u.tx_pos];
        // Bind change and fee authorization to the actual signed input value.
        if (source.id("hex") !== u.tx_hash || !output || output.satoshis !== u.value
          || output.lockingScript.toHex() !== ownScript) {
          throw new Error("Invalid send source transaction");
        }
        tx.addInput({
          sourceTransaction: source,
          sourceTXID: u.tx_hash,
          sourceOutputIndex: u.tx_pos,
          unlockingScriptTemplate: new P2PKH().unlock(vault.key),
        });
      }
      tx.addOutput({ satoshis: opts.amount, lockingScript: new P2PKH().lock(opts.to) });
      if (change > 1) {
        tx.addOutput({ satoshis: change, lockingScript: new P2PKH().lock(vault.address) });
      }
      // Sources above are bound to the selected outpoints, values and vault script.
      // Authorize the actual transaction debit, including any omitted change.
      const fee = tx.inputs.reduce((sum, input) => sum + input.sourceTransaction!.outputs[input.sourceOutputIndex]!.satoshis!, 0)
        - tx.outputs.reduce((sum, output) => sum + output.satoshis!, 0);
      if (fee !== plannedFee) throw new Error("Invalid send source fee");
      if (opts.maxFeeSats !== undefined && fee > opts.maxFeeSats) {
        return { ok: false, code: "FEE_CAP", message: `REJECTED: Miner fee ${fee} sats exceeds maxFeeSats ${opts.maxFeeSats}.` };
      }
      guard.reserve({ asset: "bsv", amount: opts.amount, to: opts.to, fee });
      reserved = true;
      await tx.sign();
      const raw = tx.toHex();
      const { txid } = await (opts.broadcast ?? defaultBroadcast)(raw);
      if (txid !== tx.id("hex")) throw new Error("Ambiguous broadcast acknowledgement; payment hold retained.");
      if (permitId) spendPermit(opts.root, permitId, txid);
      guard.log({ t: new Date().toISOString(), txid, to: opts.to, amount: opts.amount, fee, note: opts.note ?? "" });
      return { ok: true, txid, amount: opts.amount, to: opts.to, fee };
      } finally {
        if (permitId && !reserved) releasePermit(opts.root, permitId);
      }
    });
  } catch (e) {
    if (e instanceof PaymentHeldError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

// Raw transport: builds, signs and broadcasts a simple P2PKH payment with
// change back to the vault. NO policy gate and NO spend log — the caller
// authorizes and logs itself. Not used by the guarded bridge funding path.
export async function sendRaw(opts: {
  root: string;
  to: string;
  amount: number;
  fetchUtxos?: (address: string) => Promise<Utxo[]>;
  fetchTxHex?: (txid: string) => Promise<string>;
  broadcast?: (raw: string) => Promise<{ txid: string }>;
}): Promise<{ ok: true; txid: string; fee: number } | { ok: false; code: string; message: string }> {
  const vault = loadVault(opts.root);
  if (!isValidAddress(opts.to)) {
    return { ok: false, code: "BAD_ADDRESS", message: `REJECTED: Destination is not a mainnet P2PKH address (${opts.to}).` };
  }
  let utxos: Utxo[];
  try {
    utxos = excludeInboxTips(await (opts.fetchUtxos ?? defaultFetchUtxos)(vault.address), loadInboxTips(opts.root));
  } catch (error) {
    return { ok: false, code: "INBOX_TIPS", message: error instanceof Error ? error.message : String(error) };
  }
  const { chosen, fee, total } = selectUtxos(utxos, opts.amount);
  if (chosen.length === 0 || total < opts.amount + fee) {
    return {
      ok: false,
      code: "INSUFFICIENT",
      message: `REJECTED: Insufficient funds (${total} sats available, need ${opts.amount + fee}).`,
    };
  }
  const fetchTxHex = opts.fetchTxHex ?? defaultFetchTxHex;
  const tx = new Transaction();
  for (const u of chosen) {
    const hex = await fetchTxHex(u.tx_hash);
    const source = Transaction.fromHex(hex);
    tx.addInput({
      sourceTransaction: source,
      sourceTXID: u.tx_hash,
      sourceOutputIndex: u.tx_pos,
      unlockingScriptTemplate: new P2PKH().unlock(vault.key),
    });
  }
  tx.addOutput({ satoshis: opts.amount, lockingScript: new P2PKH().lock(opts.to) });
  const change = total - opts.amount - fee;
  if (change > 1) {
    tx.addOutput({ satoshis: change, lockingScript: new P2PKH().lock(vault.address) });
  }
  await tx.sign();
  const { txid } = await (opts.broadcast ?? defaultBroadcast)(tx.toHex());
  return { ok: true, txid, fee };
}

export async function sweepPayment(opts: {
  root: string;
  to: string;
  note?: string;
  fetchUtxos?: (address: string) => Promise<Utxo[]>;
  fetchTxHex?: (txid: string) => Promise<string>;
  broadcast?: (raw: string) => Promise<{ txid: string }>;
}): Promise<SendResult> {
  const vault = loadVault(opts.root);
  const decision = evaluateSweep(vault.policy, opts.to);
  if (!decision.ok) return decision;

  const utxos = await (opts.fetchUtxos ?? defaultFetchUtxos)(vault.address);
  const total = utxos.reduce((s, u) => s + u.value, 0);
  const fee = feeFor(Math.max(utxos.length, 1), 1);
  if (utxos.length === 0 || total <= fee) {
    return {
      ok: false,
      code: "INSUFFICIENT",
      message: `REJECTED: Insufficient funds to sweep (${total} sats, fee ${fee}).`,
    };
  }
  const amount = total - fee;
  const fetchTxHex = opts.fetchTxHex ?? defaultFetchTxHex;
  const tx = new Transaction();
  for (const u of utxos) {
    const hex = await fetchTxHex(u.tx_hash);
    const source = Transaction.fromHex(hex);
    tx.addInput({
      sourceTransaction: source,
      sourceTXID: u.tx_hash,
      sourceOutputIndex: u.tx_pos,
      unlockingScriptTemplate: new P2PKH().unlock(vault.key),
    });
  }
  tx.addOutput({ satoshis: amount, lockingScript: new P2PKH().lock(opts.to) });
  await tx.sign();
  const raw = tx.toHex();
  const { txid } = await (opts.broadcast ?? defaultBroadcast)(raw);
  const paths = vaultPaths(opts.root);
  appendFileSync(
    paths.log,
    `${JSON.stringify({
      t: new Date().toISOString(),
      txid,
      to: opts.to,
      amount,
      fee,
      note: opts.note ?? "sweep",
      kind: "sweep",
    })}\n`,
  );
  return { ok: true, txid, amount, to: opts.to, fee };
}

export async function splitPayment(opts: {
  root: string;
  pieceSats?: number;
  fetchUtxos?: (address: string) => Promise<Utxo[]>;
  fetchTxHex?: (txid: string) => Promise<string>;
  broadcast?: (raw: string) => Promise<{ txid: string }>;
}): Promise<SendResult & { pieces?: number[] }> {
  try {
    return await withPaymentGuard(opts.root, "split", async (guard) => {
      const vault = loadVault(opts.root);
      const pieceSats = opts.pieceSats ?? DEFAULT_SPLIT_PIECE;
      const decision = evaluateSplit(vault.policy, pieceSats);
      if (!decision.ok) return decision;

      let utxos: Utxo[];
      try {
        utxos = excludeInboxTips(await (opts.fetchUtxos ?? defaultFetchUtxos)(vault.address), loadInboxTips(opts.root));
      } catch (error) {
        return { ok: false, code: "INBOX_TIPS", message: error instanceof Error ? error.message : String(error) };
      }
      const outpoints = new Set<string>();
      let total = 0;
      for (const u of utxos) {
        const outpoint = `${u.tx_hash}.${u.tx_pos}`;
        if (!/^[0-9a-f]{64}$/.test(u.tx_hash) || !Number.isSafeInteger(u.tx_pos) || u.tx_pos < 0
          || !Number.isSafeInteger(u.value) || u.value <= 0 || outpoints.has(outpoint)) {
          throw new Error("Invalid split source metadata");
        }
        outpoints.add(outpoint);
        total += u.value;
        if (!Number.isSafeInteger(total)) throw new Error("Invalid split source total");
      }
      const plan = planSplit(total, pieceSats, Math.max(utxos.length, 1));
      if (!plan.ok) return plan;

      const fetchTxHex = opts.fetchTxHex ?? defaultFetchTxHex;
      const tx = new Transaction();
      for (const u of utxos) {
        const hex = await fetchTxHex(u.tx_hash);
        const source = Transaction.fromHex(hex);
        const output = source.outputs[u.tx_pos];
        if (source.id("hex") !== u.tx_hash || !output || output.satoshis !== u.value
          || output.lockingScript.toHex() !== new P2PKH().lock(vault.address).toHex()) {
          throw new Error("Invalid split source transaction");
        }
        tx.addInput({
          sourceTransaction: source,
          sourceTXID: u.tx_hash,
          sourceOutputIndex: u.tx_pos,
          unlockingScriptTemplate: new P2PKH().unlock(vault.key),
        });
      }
      for (const satoshis of plan.pieces) {
        tx.addOutput({ satoshis, lockingScript: new P2PKH().lock(vault.address) });
      }
      guard.reserve({ asset: "bsv", amount: 0, to: vault.address, fee: plan.fee });
      await tx.sign();
      const raw = tx.toHex();
      const { txid } = await (opts.broadcast ?? defaultBroadcast)(raw);
      if (txid !== tx.id("hex")) throw new Error("Ambiguous broadcast acknowledgement; payment hold retained.");
      guard.log({
        t: new Date().toISOString(), txid, to: vault.address, amount: 0,
        fee: plan.fee, pieces: plan.pieces.length, note: "split", kind: "split",
      });
      return { ok: true, txid, amount: 0, to: vault.address, fee: plan.fee, pieces: plan.pieces };
    });
  } catch (e) {
    if (e instanceof PaymentHeldError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}
