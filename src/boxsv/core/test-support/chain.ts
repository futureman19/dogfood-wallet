import { LockingScript, P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { bsv, buildContractClass, DEFAULT_FLAGS } from "scryptlib";
import { claimUnlock, hash160Of, moveUnlock, p2pkhLock, type Funding } from "../build";
import { fromHex, toHex, zero } from "../bytes";
import { signDigest, type LamportPrivateKey, type LamportPublicKey } from "../lamport";
import { SIGHASH_ALL_FORKID, TX_VERSION, qps2Message } from "../message";
import { parseBoxScript, successorScript, type BoxState, type BoxTemplate } from "../state";

// TEST SUPPORT ONLY. Never imported by a runtime module.
//
// The interop gate: transactions the wallet builds are run against the pinned compiled contract in the
// Script VM (scryptlib 2.2.6, the compiler the artifact was built with), with the same UTXO boundary
// and rule flags as the research harness (vault/qps2/lib.js verifyObserved): round-trip serialize,
// duplicate-input check, parents supplied by the test (never an attacker-selected locking script), a
// fresh Interpreter per input, overspend check.
//
// As in the harness (lib.js lines 18-19), the interpreter's element-size limits are lifted:
// `bsv.Script.Interpreter.MAX_SCRIPT_ELEMENT_SIZE = MAXIMUM_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER`.
// A 37 KB Box script and its sighash preimage are single script elements; BSV removed the 520-byte
// element limit at Genesis (it survives only as relay policy), so the consensus VM accepts them. A
// node's standardness policy is NOT modelled here: that is a gap this gate does not close.

const I = bsv.Script.Interpreter as unknown as Record<string, number | undefined>;
const Limits = bsv.Script.Interpreter as unknown as Record<string, number>;
Limits.MAX_SCRIPT_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER;
Limits.MAXIMUM_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER;
export const RULE_FLAGS: number = DEFAULT_FLAGS & ~((I.SCRIPT_VERIFY_MINIMALDATA ?? 0) | (I.SCRIPT_VERIFY_CLEANSTACK ?? 0) | (I.SCRIPT_VERIFY_NULLFAIL ?? 0)
  | (I.SCRIPT_VERIFY_LOW_S ?? 0) | (I.SCRIPT_VERIFY_NULLDUMMY ?? 0) | (I.SCRIPT_VERIFY_MINIMALIF ?? 0));

export interface VmResult {
  success: boolean;
  error: string | null;
  /** Lock-script chunk index and opcode where the script died: the "named check" of a rejection. */
  pc: number | null;
  opcode: string | null;
  input: number | null;
  inputs: { input: number; lockBytes: number; unlockBytes: number; unlockChunks: number }[];
}

/** Runs every input of a serialised transaction. `parentsHex` are the raw parent transactions. */
export function verifyInVm(txHex: string, parentsHex: string[]): VmResult {
  const tx = new bsv.Transaction(new bsv.Transaction(txHex).uncheckedSerialize());
  const parents = parentsHex.map((hex) => new bsv.Transaction(hex));
  const inputs: VmResult["inputs"] = [];
  const seen = new Set<string>();
  let incoming = 0;
  const fail = (error: string, input: number | null, pc: number | null = null, opcode: string | null = null): VmResult => ({ success: false, error, pc, opcode, input, inputs });
  for (let i = 0; i < tx.inputs.length; i++) {
    const input = tx.inputs[i];
    const id = input.prevTxId.toString("hex");
    const ref = `${id}:${input.outputIndex}`;
    if (seen.has(ref)) return fail("duplicate input", i);
    seen.add(ref);
    const parent = parents.find((p) => p.id === id);
    const output = parent && parent.outputs[input.outputIndex];
    if (!output) return fail("unknown outpoint", i);
    incoming += output.satoshis;
    const vm = new bsv.Script.Interpreter();
    inputs.push({ input: i, lockBytes: output.script.toBuffer().length, unlockBytes: input.script.toBuffer().length, unlockChunks: input.script.chunks.length });
    // As the research harness traces it (lib.js verifyTraced): evaluate() calls the step callback for the
    // failing step too, so the last step seen in the lock script is the failing opcode. pc = chunk index
    // of the lock script, which is the "named check" address the published evidence records.
    const trace: { last: { pc: number; opcode: string } | null } = { last: null };
    const step = vm as unknown as { _callbackStep: (s: { pc: number; opcode: { toString(): string; toNumber(): number }; fExec: boolean }) => void; script: unknown };
    step._callbackStep = (s) => {
      if (step.script === output.script) trace.last = { pc: s.pc, opcode: opName(s.opcode) };
    };
    const ok = vm.verify(input.script, output.script, tx, i, RULE_FLAGS, new bsv.crypto.BN(output.satoshis));
    if (!ok) return fail(vm.errstr ?? "script failed", i, trace.last?.pc ?? null, trace.last?.opcode ?? null);
  }
  if (tx.outputs.reduce((n, o) => n + o.satoshis, 0) > incoming) return fail("overspend", null);
  return { success: true, error: null, pc: null, opcode: null, input: null, inputs };
}

function opName(op: { toString(): string; toNumber(): number }): string {
  try { return op.toString(); } catch { return `OP_${op.toNumber()}`; }
}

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
