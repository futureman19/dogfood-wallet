import { LockingScript, P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { buildContractClass } from "scryptlib";
import { claimUnlock, hash160Of, moveUnlock, p2pkhLock, type Funding } from "../build";
import { fromHex, toHex, zero } from "../bytes";
import { signDigest, type LamportPrivateKey, type LamportPublicKey } from "../lamport";
import { SIGHASH_ALL_FORKID, TX_VERSION, qps2Message } from "../message";
import { parseBoxScript, successorScript, type BoxState, type BoxTemplate } from "../state";

export { verifyInVm, RULE_FLAGS, type VmResult } from "../vm";

/** The compiled contract class of the pinned artifact (scryptlib). */
export function contractClass(artifactText: string): any {
  return buildContractClass(JSON.parse(artifactText));
}

/** A P2PKH output owned by a deterministic test key, in its own (never funded) parent transaction. */
export function feeUtxo(satoshis: number, n: number): { source: Transaction; key: PrivateKey; input: { source: Transaction; outputIndex: number } } {
  const key = new PrivateKey(n);
  const source = new Transaction(TX_VERSION, [{ sourceTXID: n.toString(16).padStart(64, "0"), sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff }], [], 0);
  source.addOutput({ satoshis, lockingScript: p2pkhLock(hash160Of(key)), change: false });
  return { source, key, input: { source, outputIndex: 0 } };
}

export function toParent(txHex: string): Transaction {
  return Transaction.fromHex(txHex);
}

function lsbBit(digest: Uint8Array, i: number): 0 | 1 {
  return ((digest[i >>> 3]! >>> (i & 7)) & 1) as 0 | 1;
}

/** The research bit order (LSB first). G1 is MSB first; this exists to prove the contract rejects it. */
export function signDigestLsb(digest: Uint8Array, secrets: Uint8Array): Uint8Array {
  const signature = new Uint8Array(8192);
  for (let i = 0; i < 256; i++) {
    const at = (i * 2 + lsbBit(digest, i)) * 32;
    signature.set(secrets.subarray(at, at + 32), i * 32);
  }
  return signature;
}

export interface RawMove {
  template: BoxTemplate;
  parent: Transaction;
  vout: number;
  /** 1..8 for the owner path, 9 for the claim path. */
  action: number;
  successor: BoxState;
  successorSats: bigint;
  payout?: { satoshis: bigint; hash160: string };
  target: string;
  manifest?: string;
  newValue?: bigint;
  amount?: bigint;
  payHash160?: string;
  funding: Funding;
  /** The key that signs the owner path. For a sabotage it may be anybody's. Unused for claim. */
  key?: LamportPrivateKey;
  publicKey?: LamportPublicKey;
  /** Overrides of the signed message (gen, action, target, network, role). */
  message?: Partial<{ gen: bigint; action: number; target: string; network: number; role: number }>;
  bitOrder?: "msb" | "lsb";
}

/**
 * A move assembled WITHOUT the wallet's planning rules: every argument is the caller's. It exists so a
 * test can present the contract exactly the sabotage the evidence names (stale gen, former owner,
 * LSB-first signature, reused target, a wrong claim payout) and nothing else. Fee: a flat 500 sats.
 */
export async function rawMove(m: RawMove): Promise<{ txHex: string; txid: string; digest: string }> {
  const spent = m.parent.outputs[m.vout]!;
  const scriptCodeHex = toHex(Uint8Array.from(spent.lockingScript.toBinary()));
  const parsed = parseBoxScript(fromHex(scriptCodeHex), m.template);
  const tx = new Transaction(TX_VERSION, [], [], 0);
  tx.addInput({ sourceTransaction: m.parent, sourceOutputIndex: m.vout, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
  const fee = m.funding.input.source.outputs[m.funding.input.outputIndex]!;
  tx.addInput({ sourceTransaction: m.funding.input.source, sourceOutputIndex: m.funding.input.outputIndex, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
  tx.addOutput({ satoshis: Number(m.successorSats), lockingScript: LockingScript.fromBinary(Array.from(successorScript(scriptCodeHex, m.template, m.successor))), change: false });
  if (m.payout) tx.addOutput({ satoshis: Number(m.payout.satoshis), lockingScript: p2pkhLock(m.payout.hash160), change: false });
  const change = BigInt(fee.satoshis!) + BigInt(spent.satoshis!) - 500n - m.successorSats - (m.payout ? m.payout.satoshis : 0n);
  if (change > 0n) tx.addOutput({ satoshis: Number(change), lockingScript: p2pkhLock(m.funding.changeHash160 ?? hash160Of(m.funding.key)), change: true });
  const changeAmount = change > 0n ? change : 0n;
  const changeHash160 = m.funding.changeHash160 ?? hash160Of(m.funding.key);
  const preimage = Uint8Array.from(tx.preimage(0, SIGHASH_ALL_FORKID));
  if (m.action === 9) {
    tx.inputs[0]!.unlockingScript = UnlockingScript.fromHex(toHex(claimUnlock({ target: m.target, changeAmount, changeHash160, preimage })));
    tx.inputs[1]!.unlockingScript = await new P2PKH().unlock(m.funding.key, "all", false, fee.satoshis, fee.lockingScript).sign(tx, 1);
    return { txHex: tx.toHex(), txid: tx.id("hex"), digest: "" };
  }
  const digest = qps2Message({
    network: m.message?.network ?? parsed.identity.network,
    boxId: parsed.identity.boxId,
    gen: m.message?.gen ?? parsed.state.gen,
    action: m.message?.action ?? m.action,
    role: m.message?.role ?? 0,
    target: m.message?.target ?? m.target,
    preimage,
  });
  if (!m.key) throw new Error("rawMove: the owner path needs a signing key");
  const secrets = m.key.reveal();
  const signature = m.bitOrder === "lsb" ? signDigestLsb(digest, secrets) : signDigest(digest, secrets);
  zero(secrets);
  tx.inputs[0]!.unlockingScript = UnlockingScript.fromHex(toHex(moveUnlock({
    action: m.action, signature, publicKey: (m.publicKey ?? m.key.publicKey).elements, target: m.target, manifest: m.manifest ?? "00".repeat(32),
    newValue: m.newValue ?? m.successorSats, amount: m.amount ?? 0n, payHash160: m.payHash160 ?? "00".repeat(20), changeAmount, changeHash160, preimage,
  })));
  tx.inputs[1]!.unlockingScript = await new P2PKH().unlock(m.funding.key, "all", false, fee.satoshis, fee.lockingScript).sign(tx, 1);
  return { txHex: tx.toHex(), txid: tx.id("hex"), digest: toHex(digest) };
}
