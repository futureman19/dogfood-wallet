import { canonicalSha256, fromHex, isHex20, isHex32, toHex } from "./bytes";
import { QPS2_ROLE } from "./message";
import {
  depositState, genesisScript, importState, parseBoxScript, recogniseBox, successorScript, successorState,
  INT64_MAX, type BoxState, type BoxTemplate, type ClassicBox, type OwnerAction, type ParsedBoxScript,
} from "./state";

// Pure move planning (design/issue42/G2.md sections 4 and 5). A plan is a complete description of the
// transaction to build: the spent state read from the spent script (never from a request), the
// successor state and script, the witness arguments and the Lamport message fields. Nothing here
// touches a key, the network or the file system. build.ts signs only a plan that passes here and
// whose digest still matches, so nothing is signed unless the plan is complete.
//
// The on-chain rules live in the contract. The wallet policy on top (the launch limits, G2 section 8):
//   - Box value <= 2^31-1 sats (not enforced in Script; wallet policy until widened deliberately)
//   - target32 non-zero and != the current owner, for every action including claim
//   - withdraw only while OPENED; a fee quote (rate + cap) must be present before anything is signed

export type MoveAction = OwnerAction | "claim";
export type BoxAction = MoveAction | "deposit" | "importGenesis";

export const ACTION_BYTE: Record<BoxAction, number> = {
  deposit: 0x00, seal: 0x01, transfer: 0x02, open: 0x03, withdraw: 0x04, reseal: 0x05,
  addValue: 0x06, list: 0x07, delist: 0x08, claim: 0x09, importGenesis: 0x0a,
};
/** The 8 actions `move` accepts; claim is the separate public method, deposit/import are genesis builders. */
export const MOVE_ACTIONS: readonly OwnerAction[] = ["seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist"];

export const MAX_BOX_VALUE = 2n ** 31n - 1n;

export type PlanCode =
  | "ARGUMENT" | "SCRIPT" | "UNOFFICIAL" | "NETWORK" | "PHASE" | "VALUE" | "VALUE_CAP" | "GEN"
  | "TARGET" | "MANIFEST" | "AMOUNT" | "PAYEE" | "UNLISTED" | "FEE_QUOTE";

export type PlanDecision<T> = { ok: true; plan: T } | { ok: false; code: PlanCode; message: string };

export interface FeeRate {
  /** Price of `bytes` transaction bytes in sats, as a fraction: fee = ceil(bytes × sats / bytes). */
  sats: bigint;
  bytes: bigint;
}

/** A miner-fee quote the shell obtained before the owner approved the move. Absent or unusable = refuse. */
export interface FeeQuote {
  rate: FeeRate;
  /** The explicit cap the owner approved for this move's miner fee. */
  maxFeeSats: bigint;
}

export interface WalletPolicy {
  /** Chain the wallet is on: 00 fixture, 01 testnet, 02 mainnet. Must equal the compiled network (G1). */
  network: number;
  /** Highest Box value this wallet will build or spend, at most 2^31-1 sats. */
  maxBoxValue?: bigint;
}

export interface BoxOutpoint {
  txid: string;
  vout: number;
  satoshis: bigint;
  scriptHex: string;
}

export interface MoveRequest {
  action: MoveAction;
  box: BoxOutpoint;
  /** Next owner's Lamport key ID: the claimant's for claim, the owner's next key otherwise. */
  targetKeyId: string;
  /** seal, reseal: SHA-256 of the canonical content manifest of the seal being created. */
  manifestHash?: string;
  /** withdraw: R; addValue: delta; list: price. */
  amount?: bigint;
  /** withdraw: exit hash160; list: the seller's payout hash160. */
  payHash160?: string;
}

export interface GenesisRequest {
  action: "deposit" | "importGenesis";
  boxId: string;
  ownerKeyId: string;
  satoshis: bigint;
  /** importGenesis only: the Classic box being carried. */
  classic?: ClassicBox;
}

export interface LamportMessageFields {
  network: number;
  boxId: string;
  gen: bigint;
  action: number;
  role: 0;
  target: string;
}

export interface BoxPlan {
  version: 1;
  action: BoxAction;
  actionByte: number;
  method: "move" | "claim" | "genesis";
  network: number;
  boxId: string;
  spent: null | {
    txid: string;
    vout: number;
    satoshis: bigint;
    scriptHex: string;
    state: BoxState;
  };
  successor: BoxState;
  successorScriptHex: string;
  successorValue: bigint;
  /** withdraw exit output or claim payment: exactly these sats to this hash160, right after the Box output. */
  payout: null | { satoshis: bigint; hash160: string };
  /** The `move` witness arguments that do not depend on funding (changeAmount/changeHash160 are set at assembly). */
  witness: null | { target: string; manifest: string; newValue: bigint; amount: bigint; payHash160: string };
  /** The action parameters this plan was made with, so it can be replayed exactly (verifyPlan). */
  params: null | { manifestHash: string; amount: bigint; payHash160: string };
  message: null | LamportMessageFields;
  /** SHA-256 of the canonical plan without this field. build.ts re-derives it before any signing. */
  digest: string;
}

export class PlanRejectedError extends Error {
  readonly code: PlanCode;
  constructor(code: PlanCode, message: string) {
    super(`REJECTED: ${message}`);
    this.code = code;
  }
}

function reject<T>(code: PlanCode, message: string): PlanDecision<T> {
  return { ok: false, code, message: `REJECTED: ${message}` };
}

export function planDigest(plan: Omit<BoxPlan, "digest">): string {
  return canonicalSha256(plan);
}

/** The key-rotation rule for a Box the wallet is about to create or move: zero or the current owner is refused. */
export function targetDecision(target: unknown, owner: string): PlanDecision<string> {
  if (!isHex32(target)) return reject("TARGET", "target32 must be 32 bytes");
  if (target === "00".repeat(32)) return reject("TARGET", "target32 must be non-zero");
  if (target === owner) return reject("TARGET", "target32 equals the current owner key; every Box transaction rotates the key");
  return { ok: true, plan: target };
}

function valueDecision(value: bigint, cap: bigint): PlanDecision<bigint> {
  if (value < 1n) return reject("VALUE", `Box value must be at least 1 sat (${value})`);
  if (value > cap) return reject("VALUE_CAP", `Box value ${value} exceeds the launch limit of ${cap} sats`);
  return { ok: true, plan: value };
}

/**
 * The miner-fee quote a shell must hold BEFORE the owner approves a move: a rate (sats per `bytes`
 * transaction bytes) and the cap the owner approved for this move. Anything else is refused, so
 * nothing is signed without a usable quote.
 */
export function feeQuoteDecision(quote: unknown): PlanDecision<FeeQuote> {
  const candidate = quote as Partial<FeeQuote> | null | undefined;
  if (!candidate || typeof candidate !== "object") return reject("FEE_QUOTE", "a miner-fee quote (rate sats per byte, and the approved cap) is required before anything is signed");
  const rate = candidate.rate as Partial<FeeRate> | undefined;
  if (typeof rate?.sats !== "bigint" || typeof rate.bytes !== "bigint" || rate.sats < 0n || rate.bytes < 1n) {
    return reject("FEE_QUOTE", "the fee quote needs a rate of whole sats per whole bytes");
  }
  if (typeof candidate.maxFeeSats !== "bigint" || candidate.maxFeeSats < 0n) return reject("FEE_QUOTE", "the fee quote must carry the approved cap in sats");
  return { ok: true, plan: { rate: { sats: rate.sats, bytes: rate.bytes }, maxFeeSats: candidate.maxFeeSats } };
}

/** The fee of a transaction of `bytes` bytes at the quoted rate, rounded up: ceil(bytes x sats / bytes). */
export function quotedFee(bytes: number, quote: FeeQuote): bigint {
  return (BigInt(bytes) * quote.rate.sats + quote.rate.bytes - 1n) / quote.rate.bytes;
}

function readSpent(request: MoveRequest, template: BoxTemplate, policy: WalletPolicy): PlanDecision<ParsedBoxScript> {
  if (!/^[0-9a-f]{64}$/.test(request.box?.txid ?? "") || !Number.isSafeInteger(request.box?.vout) || request.box.vout < 0) {
    return reject("ARGUMENT", "Box outpoint must be a txid and an output index");
  }
  if (typeof request.box.satoshis !== "bigint") return reject("ARGUMENT", "Box value must be an integer");
  if (typeof request.box.scriptHex !== "string") return reject("SCRIPT", "Box script is required");
  let script: Uint8Array;
  try { script = fromHex(request.box.scriptHex); } catch { return reject("SCRIPT", "Box script is not hex"); }
  let parsed: ParsedBoxScript;
  try { parsed = parseBoxScript(script, template); } catch (error) {
    return reject("SCRIPT", `not a QPS2 lock script this wallet understands (${(error as Error).message})`);
  }
  if (parsed.identity.network !== policy.network) return reject("NETWORK", `Box is compiled for network ${parsed.identity.network}, the wallet is on ${policy.network}`);
  const recognition = recogniseBox(parsed, template);
  if (!recognition.official) return reject("UNOFFICIAL", `Box is not official: ${recognition.reasons.join("; ")}`);
  return { ok: true, plan: parsed };
}

function finish(plan: Omit<BoxPlan, "digest">): PlanDecision<BoxPlan> {
  return { ok: true, plan: { ...plan, digest: planDigest(plan) } };
}

/**
 * Plans one Box transaction: deposit, import, or a spend of an existing Box. The spent state comes from
 * the spent script; the request only names the action, the next key and the action's parameters.
 */
export function planMove(request: MoveRequest | GenesisRequest, template: BoxTemplate, policy: WalletPolicy): PlanDecision<BoxPlan> {
  const cap = policy?.maxBoxValue === undefined ? MAX_BOX_VALUE : policy.maxBoxValue;
  if (typeof cap !== "bigint" || cap < 1n || cap > MAX_BOX_VALUE) return reject("ARGUMENT", "maxBoxValue must be between 1 and 2^31-1 sats");
  if (![0, 1, 2].includes(policy?.network)) return reject("ARGUMENT", "policy network must be 0 (fixture), 1 (testnet) or 2 (mainnet)");
  if (template.identity.network !== policy.network) return reject("NETWORK", `template is compiled for network ${template.identity.network}, the wallet is on ${policy.network}`);
  if (!request || typeof request.action !== "string") return reject("ARGUMENT", "a request with an action is required");

  if (request.action === "deposit" || request.action === "importGenesis") {
    const genesis = request as GenesisRequest;
    if (typeof genesis.satoshis !== "bigint") return reject("ARGUMENT", "Box value must be an integer");
    const value = valueDecision(genesis.satoshis, cap);
    if (!value.ok) return value;
    const target = targetDecision(genesis.ownerKeyId, "00".repeat(32));
    if (!target.ok) return target;
    if (!isHex32(genesis.boxId)) return reject("ARGUMENT", "boxId must be 32 bytes of hex");
    let state: BoxState;
    try {
      // the Box being created: the collection template with this boxId in its slot
      const box = { ...template, identity: { ...template.identity, boxId: genesis.boxId } };
      state = genesis.action === "deposit" ? depositState(target.plan) : importState(box, genesis.classic ?? ({} as ClassicBox), target.plan);
    } catch (error) { return reject("ARGUMENT", (error as Error).message); }
    let scriptHex: string;
    try { scriptHex = toHex(genesisScript(template, genesis.boxId, state)); } catch (error) { return reject("SCRIPT", (error as Error).message); }
    return finish({
      version: 1, action: genesis.action, actionByte: ACTION_BYTE[genesis.action], method: "genesis",
      network: policy.network, boxId: genesis.boxId, spent: null, successor: state, successorScriptHex: scriptHex,
      successorValue: value.plan, payout: null, witness: null, params: null, message: null,
    });
  }

  const move = request as MoveRequest;
  if (move.action !== "claim" && !MOVE_ACTIONS.includes(move.action as OwnerAction)) return reject("ARGUMENT", `unknown action ${String(move.action)}`);
  const spent = readSpent(move, template, policy);
  if (!spent.ok) return spent;
  const state = spent.plan.state;
  const target = targetDecision(move.targetKeyId, state.owner);
  if (!target.ok) return target;
  const boxId = spent.plan.identity.boxId;
  const phase = state.phase;
  const amount = move.amount === undefined ? 0n : move.amount;
  const manifest = move.manifestHash ?? "00".repeat(32);
  const payee = move.payHash160 ?? "00".repeat(20);
  let successorValue = move.box.satoshis;
  let payout: BoxPlan["payout"] = null;
  const bad = (code: PlanCode, message: string) => reject<BoxPlan>(code, message);
  const phaseOk = (...phases: bigint[]) => phases.includes(phase) ? null : bad("PHASE", `${move.action} is not allowed while the Box is ${["PACKED", "SEALED", "OPENED"][Number(phase)]}`);

  switch (move.action) {
    case "seal": {
      const p = phaseOk(0n); if (p) return p;
      if (!isHex32(manifest) || manifest === "00".repeat(32)) return bad("MANIFEST", "seal needs a non-zero manifest hash");
      break;
    }
    case "transfer": { const p = phaseOk(1n, 2n); if (p) return p; break; }
    case "open": { const p = phaseOk(1n); if (p) return p; break; }
    case "reseal": {
      const p = phaseOk(2n); if (p) return p;
      if (!isHex32(manifest) || manifest === "00".repeat(32)) return bad("MANIFEST", "reseal needs a non-zero manifest hash");
      break;
    }
    case "withdraw": {
      const p = phaseOk(2n); if (p) return p;
      if (amount < 1n || amount > move.box.satoshis - 1n) return bad("AMOUNT", `withdraw R must satisfy 1 <= R <= V - 1 (R ${amount}, V ${move.box.satoshis})`);
      if (!isHex20(payee) || payee === "00".repeat(20)) return bad("PAYEE", "withdraw needs the exit hash160");
      successorValue = move.box.satoshis - amount;
      payout = { satoshis: amount, hash160: payee };
      break;
    }
    case "addValue": {
      if (amount < 1n) return bad("AMOUNT", "addValue delta must be at least 1 sat");
      successorValue = move.box.satoshis + amount;
      break;
    }
    case "list": {
      const p = phaseOk(1n, 2n); if (p) return p;
      if (amount < 1n) return bad("AMOUNT", "list needs a price above zero");
      if (!isHex20(payee) || payee === "00".repeat(20)) return bad("PAYEE", "list needs the seller's payout hash160");
      break;
    }
    case "delist": { const p = phaseOk(1n, 2n); if (p) return p; break; }
    case "claim": {
      const p = phaseOk(1n, 2n); if (p) return p;
      if (state.price < 1n) return bad("UNLISTED", "claim requires a listed Box (price > 0)");
      payout = { satoshis: state.price, hash160: state.sellerHash };
      break;
    }
    default:
      return bad("ARGUMENT", `unknown action ${String(move.action)}`);
  }
  const spentValue = valueDecision(move.box.satoshis, cap);
  if (!spentValue.ok) return spentValue;
  const nextValue = valueDecision(successorValue, cap);
  if (!nextValue.ok) return nextValue;
  // gen is a signed 64-bit contract property: the successor's gen must still be representable
  if (state.gen >= INT64_MAX) return bad("GEN", "generation overflow: this Box cannot advance");

  let next: BoxState;
  try {
    next = successorState(state, move.action, {
      target: target.plan, manifest,
      amount: move.action === "list" ? amount : undefined,
      payHash160: move.action === "list" ? payee : undefined,
    });
  } catch (error) { return bad("ARGUMENT", (error as Error).message); }
  let successorScriptHex: string;
  try { successorScriptHex = toHex(successorScript(move.box.scriptHex, template, next)); } catch (error) {
    return bad("SCRIPT", `cannot build the successor (${(error as Error).message})`);
  }
  const witness = move.action === "claim" ? null : {
    target: target.plan,
    manifest: move.action === "seal" || move.action === "reseal" ? manifest : "00".repeat(32),
    newValue: nextValue.plan,
    amount: move.action === "withdraw" || move.action === "addValue" || move.action === "list" ? amount : 0n,
    payHash160: move.action === "withdraw" || move.action === "list" ? payee : "00".repeat(20),
  };
  return finish({
    version: 1, action: move.action, actionByte: ACTION_BYTE[move.action], method: move.action === "claim" ? "claim" : "move",
    network: policy.network, boxId,
    spent: { txid: move.box.txid, vout: move.box.vout, satoshis: move.box.satoshis, scriptHex: move.box.scriptHex, state },
    successor: next, successorScriptHex, successorValue: nextValue.plan, payout, witness,
    params: { manifestHash: manifest, amount, payHash160: payee },
    message: { network: policy.network, boxId, gen: state.gen, action: ACTION_BYTE[move.action], role: QPS2_ROLE, target: target.plan },
  });
}

/**
 * Throws unless the plan is internally consistent: its digest, its generation, and the scripts and
 * successor state rebuilt from the spent Box. A plan object that was altered after planning fails here.
 */
export function verifyPlan(plan: BoxPlan, template: BoxTemplate): void {
  const { digest, ...body } = plan;
  if (!plan || plan.version !== 1 || digest !== planDigest(body)) throw new Error("plan digest mismatch");
  if (plan.actionByte !== ACTION_BYTE[plan.action]) throw new Error("plan action byte mismatch");
  if (plan.successor.gen !== (plan.spent ? plan.spent.state.gen + 1n : 0n)) throw new Error("plan generation mismatch");
  const params = plan.params ?? { manifestHash: undefined, amount: undefined, payHash160: undefined };
  const again = plan.spent
    ? planMove({ action: plan.action as MoveAction, box: { txid: plan.spent.txid, vout: plan.spent.vout, satoshis: plan.spent.satoshis, scriptHex: plan.spent.scriptHex }, targetKeyId: plan.successor.owner, manifestHash: params.manifestHash, amount: params.amount, payHash160: params.payHash160 }, template, { network: plan.network })
    : planMove({ action: plan.action as GenesisRequest["action"], boxId: plan.boxId, ownerKeyId: plan.successor.owner, satoshis: plan.successorValue,
      classic: { boxId: plan.boxId, contentRef: plan.successor.contentRef, sealNo: plan.successor.sealNo, phase: plan.successor.phase } }, template, { network: plan.network });
  if (!again.ok) throw new Error(`plan does not re-derive: ${again.message}`);
  if (again.plan.digest !== plan.digest) throw new Error("plan does not re-derive to the same bytes");
}
