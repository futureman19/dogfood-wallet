import { LockingScript, P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { compactSize, concat, equalBytes, fromHex, isHex20, pushData, toHex, zero } from "./bytes";
import { publicPushes, signDigest, signaturePushes, type LamportPrivateKey } from "./lamport";
import type { LedgerGrant, KeyLedger } from "./ledger";
import { SIGHASH_ALL_FORKID, TX_VERSION, forkidPreimage, qps2Message } from "./message";
import { PlanRejectedError, feeQuoteDecision, planMove, quotedFee, verifyPlan, type BoxPlan, type FeeQuote, type GenesisRequest, type MoveRequest, type WalletPolicy } from "./plan";
import { type BoxTemplate, witnessBytes, witnessInt } from "./state";

// Transaction construction with @bsv/sdk (design/issue42/G2.md sections 3, 4 and 6; lib.js builders).
// Offline: nothing here talks to the network. The shape, fixed by the contract's rebuild:
//   nVersion 02000000, inputs = [spent Box, one P2PKH fee input], outputs = [successor Box, payout?, change?]
//   output 0 is the successor Box rebuilt byte for byte; a withdraw exit or claim payment is output 1
//   with exactly the agreed sats; the miner fee is never taken from the Box value.
// The Box input is signed over the legacy ALL|FORKID preimage; the preimage is derived twice (SDK and
// message.ts) and nothing is signed when the two disagree.

export type BuildCode =
  | "ARGUMENT" | "PLAN" | "PARENT" | "FEE_QUOTE" | "FEE_INPUT" | "UNDERFUNDED" | "DUST_CHANGE" | "FEE_CAP" | "SIZE";

export class BuildRefused extends Error {
  readonly code: BuildCode;
  constructor(code: BuildCode, message: string) {
    super(`REJECTED: ${message}`);
    this.code = code;
  }
}

export const MIN_CHANGE_SATS = 1000n;
/** Longest P2PKH unlock: 72-byte DER signature + scope byte, 33-byte public key, two push opcodes. */
export const P2PKH_UNLOCK_BYTES = 107;
const SEQUENCE = 0xffffffff;
/** Encodes to 9 bytes: an upper bound for every int the witness carries. */
const WIDEST_INT = 2n ** 63n - 1n;

export interface FeeInput {
  /** The transaction holding the P2PKH output that pays the fee. */
  source: Transaction;
  outputIndex: number;
}

export interface Funding {
  /** Quoted and approved before signing: the rate and the highest fee this move may pay. */
  quote: FeeQuote;
  input: FeeInput;
  key: PrivateKey;
  /** Where the unused remainder of the fee input goes (defaults to the fee input's own address). */
  changeHash160?: string;
}

export interface SettledFunding {
  /** Signed size upper bound the fee was quoted on. */
  budgetBytes: number;
  feeSats: bigint;
  changeSats: bigint;
  changeOutput: boolean;
  maxFeeSats: bigint;
}

export interface Assembled {
  readonly plan: BoxPlan;
  readonly tx: Transaction;
  /** Index of the spent Box input, -1 for a genesis transaction. */
  readonly boxInputIndex: number;
  /** ALL|FORKID preimage of the Box input, null for a genesis transaction. */
  readonly preimage: Uint8Array | null;
  readonly funding: SettledFunding;
}

export interface MoveHooks {
  afterReserve?: (grant: LedgerGrant) => void;
  afterArchive?: (grant: LedgerGrant) => void;
}

export interface BoxReceipt {
  action: BoxPlan["action"];
  planDigest: string;
  txid: string;
  txHex: string;
  bytes: number;
  feeSats: bigint;
  /** The successor Box is always output 0. */
  boxVout: 0;
  /** Public facts only: the key that signed and the message digest it signed. Never a secret. */
  lamport: null | { keyId: string; messageDigest: string };
}

export interface SignedOwnerMove {
  receipt: BoxReceipt;
  /** Still `signed`: call ledger.release(grant) once the bytes were handed to broadcast. */
  grant: LedgerGrant;
}

/**
 * The fee quote of a plan BEFORE anything is signed (additive, G2 slice 4): the same settlement the
 * executors use, run on the assembled transaction with placeholder unlocks. Signs nothing, touches no
 * ledger. Refuses exactly where the executors would (no usable quote, a fee input that is not the fee
 * key's own P2PKH output, underfunded, over the approved cap).
 */
export function quoteMove(plan: BoxPlan, template: BoxTemplate, parent: Transaction | null, funding: Funding): SettledFunding {
  return settle(plan, template, parent, funding).settled;
}

export interface ExecuteArgs<R> {
  request: R;
  template: BoxTemplate;
  policy: WalletPolicy;
  /** The transaction holding the spent Box output. Null for genesis. */
  parent: Transaction | null;
  funding: Funding;
}

function refuse(code: BuildCode, message: string): never {
  throw new BuildRefused(code, message);
}

function satsNumber(sats: bigint, what: string): number {
  if (sats < 0n || sats > 2n ** 53n - 1n) refuse("ARGUMENT", `${what} must fit a transaction amount`);
  return Number(sats);
}

function bytesOf(tx: Transaction): Uint8Array {
  return Uint8Array.from(tx.toBinary());
}

function unlockOf(bytes: Uint8Array): UnlockingScript {
  return UnlockingScript.fromHex(toHex(bytes));
}

export function p2pkhScript(hash160: string): Uint8Array {
  if (!isHex20(hash160)) refuse("ARGUMENT", "hash160 must be 20 bytes of hex");
  return concat(Uint8Array.of(0x76, 0xa9, 0x14), fromHex(hash160), Uint8Array.of(0x88, 0xac));
}

export function p2pkhLock(hash160: string): LockingScript {
  return LockingScript.fromBinary(Array.from(p2pkhScript(hash160)));
}

export function isP2pkh(script: Uint8Array, hash160?: string): boolean {
  if (script.length !== 25 || script[0] !== 0x76 || script[1] !== 0xa9 || script[2] !== 0x14 || script[23] !== 0x88 || script[24] !== 0xac) return false;
  return hash160 === undefined || toHex(script.subarray(3, 23)) === hash160;
}

export function hash160Of(key: PrivateKey): string {
  const hash = key.toPublicKey().toHash();
  return typeof hash === "string" ? hash : toHex(Uint8Array.from(hash));
}

/** The quoted fee of a transaction of `bytes` bytes (plan.ts quotedFee: ceil(bytes x sats / bytes)). */
function ceilFee(bytes: number, quote: FeeQuote): bigint {
  return quotedFee(bytes, quote);
}

/** Wallet policy, plan.ts: no usable fee quote, nothing is signed. */
function checkQuote(quote: FeeQuote): void {
  const decision = feeQuoteDecision(quote);
  if (!decision.ok) refuse("FEE_QUOTE", decision.message.replace(/^REJECTED: /, ""));
}

/** The unlock of `move`, in lib.js's exact layout. `signature` (8,192 B) and `publicKey` (16,384 B) are raw. */
export function moveUnlock(args: {
  action: number; signature: Uint8Array; publicKey: Uint8Array; target: string; manifest: string;
  newValue: bigint; amount: bigint; payHash160: string; changeAmount: bigint; changeHash160: string; preimage: Uint8Array;
}): Uint8Array {
  return concat(
    witnessInt(BigInt(args.action)),
    signaturePushes(args.signature),
    publicPushes(args.publicKey),
    witnessBytes(args.target, 32),
    witnessBytes(args.manifest, 32),
    witnessInt(args.newValue),
    witnessInt(args.amount),
    witnessBytes(args.payHash160, 20),
    witnessInt(args.changeAmount),
    witnessBytes(args.changeHash160, 20),
    pushData(args.preimage),
    Uint8Array.of(0x00),
  );
}

/** The unlock of `claim`: no owner signature, the claimant's key as target, then OP_1. */
export function claimUnlock(args: { target: string; changeAmount: bigint; changeHash160: string; preimage: Uint8Array }): Uint8Array {
  return concat(
    witnessInt(9n),
    witnessBytes(args.target, 32),
    witnessInt(args.changeAmount),
    witnessBytes(args.changeHash160, 20),
    pushData(args.preimage),
    Uint8Array.of(0x51), // OP_1: the claim path selector of the compiled ABI
  );
}

interface Frame {
  tx: Transaction;
  boxIndex: number;
  /** The spent Box's locking script (scriptCode), null for genesis. */
  scriptCode: Uint8Array | null;
  spent: { txid: string; vout: number; satoshis: bigint } | null;
}

/** The ALL|FORKID preimage of the Box input, derived by the SDK and again from the fields. Refuses on disagreement. */
function checkedPreimage(tx: Transaction, box: Pick<Frame, "boxIndex" | "scriptCode" | "spent">): Uint8Array {
  const fromSdk = Uint8Array.from(tx.preimage(box.boxIndex, SIGHASH_ALL_FORKID));
  const fromFields = forkidPreimage({
    version: TX_VERSION,
    lockTime: tx.lockTime ?? 0,
    inputs: tx.inputs.map((input) => ({
      txid: input.sourceTransaction ? input.sourceTransaction.id("hex") : String(input.sourceTXID),
      vout: input.sourceOutputIndex,
      sequence: input.sequence ?? SEQUENCE,
    })),
    inputIndex: box.boxIndex,
    scriptCode: box.scriptCode!,
    value: box.spent!.satoshis,
    outputs: tx.outputs.map((output) => ({ satoshis: BigInt(output.satoshis ?? 0), script: Uint8Array.from(output.lockingScript.toBinary()) })),
  });
  const expectedLength = 4 + 32 + 32 + 36 + compactSize(box.scriptCode!.length).length + box.scriptCode!.length + 8 + 4 + 32 + 4 + 4;
  if (!equalBytes(fromSdk, fromFields)) refuse("PLAN", "the SDK and the wallet derive different sighash preimages");
  if (fromSdk.length !== expectedLength || fromSdk[fromSdk.length - 4] !== SIGHASH_ALL_FORKID) refuse("PLAN", "the sighash preimage is not the legacy ALL|FORKID shape");
  return fromSdk;
}

/** One complete assembly with a given change output and Box unlock. Everything that affects the size is present. */
function compose(plan: BoxPlan, template: BoxTemplate, parent: Transaction | null, funding: Funding, changeSats: bigint | null, boxUnlock: (preimage: Uint8Array) => Uint8Array): Frame {
  const genesis = plan.method === "genesis";
  if (genesis ? parent !== null : parent === null) refuse("PARENT", genesis ? "a genesis transaction has no spent Box" : "the transaction holding the spent Box is required");
  const tx = new Transaction(TX_VERSION, [], [], 0);
  const frame: Frame = { tx, boxIndex: -1, scriptCode: null, spent: null };
  if (plan.spent && parent) {
    const output = parent.outputs[plan.spent.vout];
    if (!output) refuse("PARENT", `the parent transaction has no output ${plan.spent.vout}`);
    const locking = Uint8Array.from(output.lockingScript.toBinary());
    if (BigInt(output.satoshis ?? 0) !== plan.spent.satoshis || toHex(locking) !== plan.spent.scriptHex) refuse("PARENT", "the spent output does not match the plan (value or script)");
    if (parent.id("hex") !== plan.spent.txid) refuse("PARENT", "the parent transaction id does not match the plan");
    frame.scriptCode = locking;
    frame.spent = { txid: plan.spent.txid, vout: plan.spent.vout, satoshis: plan.spent.satoshis };
    tx.addInput({ sourceTransaction: parent, sourceOutputIndex: plan.spent.vout, unlockingScript: new UnlockingScript(), sequence: SEQUENCE });
    frame.boxIndex = 0;
  }
  const feeOutput = funding.input.source.outputs[funding.input.outputIndex];
  if (!feeOutput || feeOutput.satoshis === undefined || feeOutput.satoshis <= 0) refuse("FEE_INPUT", "the fee input does not exist or carries no sats");
  if (!isP2pkh(Uint8Array.from(feeOutput.lockingScript.toBinary()))) refuse("FEE_INPUT", "the fee input must be a P2PKH output");
  tx.addInput({ sourceTransaction: funding.input.source, sourceOutputIndex: funding.input.outputIndex, unlockingScript: new UnlockingScript(new Array(P2PKH_UNLOCK_BYTES).fill(0)), sequence: SEQUENCE });
  tx.addOutput({ satoshis: satsNumber(plan.successorValue, "Box value"), lockingScript: LockingScript.fromBinary(Array.from(fromHex(plan.successorScriptHex))), change: false });
  if (plan.payout) tx.addOutput({ satoshis: satsNumber(plan.payout.satoshis, "payout"), lockingScript: p2pkhLock(plan.payout.hash160), change: false });
  if (changeSats !== null) tx.addOutput({ satoshis: satsNumber(changeSats, "change"), lockingScript: p2pkhLock(funding.changeHash160 ?? hash160Of(funding.key)), change: true });
  if (frame.boxIndex >= 0) tx.inputs[frame.boxIndex]!.unlockingScript = unlockOf(boxUnlock(checkedPreimage(tx, frame)));
  return frame;
}

function settle(plan: BoxPlan, template: BoxTemplate, parent: Transaction | null, funding: Funding): { frame: Frame; settled: SettledFunding; changeInt: bigint } {
  checkQuote(funding.quote);
  const keyHash = hash160Of(funding.key);
  const changeHash160 = funding.changeHash160 ?? keyHash;
  const feeOutput = funding.input.source.outputs[funding.input.outputIndex];
  if (!feeOutput || !isP2pkh(Uint8Array.from(feeOutput.lockingScript.toBinary()), keyHash)) refuse("FEE_INPUT", "the fee input is not a P2PKH output of the fee key");
  const placeholderFor = (changeInt: bigint) => (preimage: Uint8Array): Uint8Array => plan.method === "claim"
    ? claimUnlock({ target: plan.message!.target, changeAmount: changeInt, changeHash160, preimage })
    : moveUnlock({ action: plan.actionByte, signature: new Uint8Array(8192), publicKey: new Uint8Array(16384), ...plan.witness!, changeAmount: changeInt, changeHash160, preimage });
  const spentValue = plan.spent ? plan.spent.satoshis : 0n;
  const payout = plan.payout ? plan.payout.satoshis : 0n;
  const extra = BigInt(feeOutput.satoshis!) + spentValue - plan.successorValue - payout;
  if (extra < 0n) refuse("UNDERFUNDED", "the fee input does not cover the value this transaction creates");
  // A: with a change output. The witness ints are at their widest, so this size is an upper bound.
  const budget = bytesOf(compose(plan, template, parent, funding, 1n, placeholderFor(WIDEST_INT)).tx).length;
  const feeWithChange = ceilFee(budget, funding.quote);
  const change = extra - feeWithChange;
  if (change >= MIN_CHANGE_SATS) {
    if (feeWithChange > funding.quote.maxFeeSats) refuse("FEE_CAP", `fee ${feeWithChange} sats exceeds the approved cap ${funding.quote.maxFeeSats}`);
    return {
      frame: compose(plan, template, parent, funding, change, placeholderFor(change)),
      settled: { budgetBytes: budget, feeSats: feeWithChange, changeSats: change, changeOutput: true, maxFeeSats: funding.quote.maxFeeSats },
      changeInt: change,
    };
  }
  // B: no change output; whatever is left of the fee input is the fee.
  const frame = compose(plan, template, parent, funding, null, placeholderFor(0n));
  const size = bytesOf(frame.tx).length;
  const fee = extra;
  if (fee < ceilFee(size, funding.quote)) refuse("UNDERFUNDED", `the fee input leaves ${fee} sats for a fee of at least ${ceilFee(size, funding.quote)} (${size} bytes at the quoted rate)`);
  if (fee > funding.quote.maxFeeSats) refuse("FEE_CAP", `fee ${fee} sats exceeds the approved cap ${funding.quote.maxFeeSats}`);
  return { frame, settled: { budgetBytes: size, feeSats: fee, changeSats: 0n, changeOutput: false, maxFeeSats: funding.quote.maxFeeSats }, changeInt: 0n };
}

async function signFeeInput(tx: Transaction, funding: Funding): Promise<void> {
  const index = tx.inputs.length - 1;
  const output = funding.input.source.outputs[funding.input.outputIndex]!;
  const script = await new P2PKH().unlock(funding.key, "all", false, output.satoshis, output.lockingScript).sign(tx, index);
  if (script.toBinary().length > P2PKH_UNLOCK_BYTES) refuse("SIZE", "P2PKH unlock exceeds the budgeted 107 bytes");
  tx.inputs[index]!.unlockingScript = script;
}

function finish(tx: Transaction, fee: SettledFunding): { txHex: string; bytes: number; txid: string } {
  const bytes = bytesOf(tx).length;
  if (bytes > fee.budgetBytes) refuse("SIZE", `signed transaction is ${bytes} bytes, over the budgeted ${fee.budgetBytes}`);
  return { txHex: tx.toHex(), bytes, txid: tx.id("hex") };
}

function receipt(plan: BoxPlan, tx: Transaction, fee: SettledFunding, lamport: BoxReceipt["lamport"]): BoxReceipt {
  const built = finish(tx, fee);
  return { action: plan.action, planDigest: plan.digest, txid: built.txid, txHex: built.txHex, bytes: built.bytes, feeSats: fee.feeSats, boxVout: 0, lamport };
}

function decided(decision: ReturnType<typeof planMove>, template: BoxTemplate): BoxPlan {
  if (!decision.ok) throw new PlanRejectedError(decision.code, decision.message.replace(/^REJECTED: /, ""));
  verifyPlan(decision.plan, template);
  return decision.plan;
}

/**
 * deposit / importGenesis: planned, assembled, fee input signed and returned. No Lamport key is used.
 */
export async function executeGenesis(args: ExecuteArgs<GenesisRequest>): Promise<BoxReceipt> {
  const plan = decided(planMove(args.request, args.template, args.policy), args.template);
  if (plan.method !== "genesis") refuse("PLAN", "executeGenesis expects deposit or importGenesis");
  const { frame, settled } = settle(plan, args.template, null, args.funding);
  await signFeeInput(frame.tx, args.funding);
  return receipt(plan, frame.tx, settled, null);
}

/**
 * The 8 owner actions. The order is the rule (G1): plan -> assemble (fee input signed) -> ledger.reserve
 * (durable) -> only then is the secret opened -> Lamport signature -> ledger.archive (durable) -> returned.
 * A failure between reserve and archive leaves a reservation without bytes: burned on the next open.
 */
export async function executeOwnerMove(args: ExecuteArgs<MoveRequest> & {
  ledger: KeyLedger; intentId: string; owner: LamportPrivateKey | (() => LamportPrivateKey); hooks?: MoveHooks;
}): Promise<SignedOwnerMove> {
  const plan = decided(planMove(args.request, args.template, args.policy), args.template);
  if (plan.method !== "move") refuse("PLAN", "executeOwnerMove expects one of the 8 owner actions");
  const ownerKeyId = plan.spent!.state.owner;
  const changeHash160 = args.funding.changeHash160 ?? hash160Of(args.funding.key);
  const { frame, settled, changeInt } = settle(plan, args.template, args.parent!, args.funding);
  const preimage = checkedPreimage(frame.tx, frame);
  await signFeeInput(frame.tx, args.funding);

  const grant = args.ledger.reserve(ownerKeyId, args.intentId);
  args.hooks?.afterReserve?.(grant);
  let built: { txHex: string; bytes: number; txid: string };
  let digestHex: string;
  const derived = typeof args.owner === "function";
  const owner = typeof args.owner === "function" ? args.owner() : args.owner;
  try {
    const secrets = owner.reveal();
    try {
      if (owner.keyId !== ownerKeyId) {
        args.ledger.burn(ownerKeyId, "the key presented does not hash to the Box owner key id; closed without signing");
        refuse("PLAN", "the key presented does not hash to the Box owner key id");
      }
      const digest = qps2Message({ ...plan.message!, preimage });
      const signature = signDigest(digest, secrets);
      frame.tx.inputs[frame.boxIndex]!.unlockingScript = unlockOf(moveUnlock({
        action: plan.actionByte, signature, publicKey: owner.publicKey.elements, ...plan.witness!, changeAmount: changeInt, changeHash160, preimage,
      }));
      built = finish(frame.tx, settled);
      digestHex = toHex(digest);
    } finally {
      zero(secrets);
    }
  } finally {
    if (derived) owner.destroy();
  }
  args.ledger.archive(grant, fromHex(built.txHex));
  args.hooks?.afterArchive?.(grant);
  return {
    receipt: { action: plan.action, planDigest: plan.digest, txid: built.txid, txHex: built.txHex, bytes: built.bytes, feeSats: settled.feeSats, boxVout: 0, lamport: { keyId: ownerKeyId, messageDigest: digestHex } },
    grant,
  };
}

/** claim: the claimant holds no Lamport key; target32 is the key the Box will belong to. */
export async function executeClaim(args: ExecuteArgs<MoveRequest & { action: "claim" }>): Promise<BoxReceipt> {
  const plan = decided(planMove(args.request, args.template, args.policy), args.template);
  if (plan.method !== "claim") refuse("PLAN", "executeClaim expects claim");
  const { frame, settled } = settle(plan, args.template, args.parent!, args.funding);
  await signFeeInput(frame.tx, args.funding);
  return receipt(plan, frame.tx, settled, null);
}

/** The unlock a completed transaction carries on its Box input, for evidence and the interop gate. */
export function boxUnlockOf(tx: Transaction, boxInputIndex = 0): Uint8Array {
  return Uint8Array.from(tx.inputs[boxInputIndex]!.unlockingScript!.toBinary());
}
