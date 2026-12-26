// `verify`: an independent re-check of a built plan file, with NO key, NO wallet and NO network.
// It reads the plan's own bytes, checks the plan hash, rebuilds the never-funded root from the public
// facts in the file, and runs EVERY transaction (splits, deposits, seals, lists) through the Script VM
// against the pinned compiled contract. Then it parses every Box output and checks that the state says
// what the plan claims (owner key ID, phase, seal number, contentRef, price, seller), that each move
// spends the previous one, and that the totals are the sums of the moves.
//
// What the hashes mean. The PLAN hash is the SHA-256 of the plan file as built: it covers the signed
// bytes, the key IDs, the wallet fingerprint, the timestamps and the paths, so it is unique to one build
// with one wallet. In the funded run the tool builds and signs ONCE, archives the bytes and prints that
// hash; the owner approves it; nothing is rebuilt or re-signed; the send is gated on this command
// passing and on the archived file hashing to the approved value. A plan file edited by one byte fails
// the hash check HERE (the recomputed hash differs); a file edited AND re-hashed is caught by the
// Script VM and the state checks below, not by the hash.
//
// The INTENT hash is wallet-independent (planfile.ts MintIntent): the collection, the content file, the
// parameters, and per Box the line, the boxId and the contentRef. A dry run and a funded run of the same
// mint share it, so a dry run's intent hash is what the owner reads to approve the INTENT; the funded
// run's exact bytes are approved separately, by the plan hash.
import { Transaction } from "@bsv/sdk";
import { sha256, isHex20, isHex32, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { loadTemplate, parseBoxScript, recogniseBox, type BoxState, type BoxTemplate } from "../../../src/boxsv/core/state";
import { verifyInVm } from "../../../src/boxsv/core/vm";
import { syntheticRoot } from "./coins";
import { contentRefOf, manifestJson, type LoadedContent } from "./content";
import { ARTIFACT_FILE, artifactText, boxIdOf, type LoadedCollection } from "./descriptor";
import { SEARCH_WINDOW } from "./mint";
import { PLAN_FORMAT, PLAN_VERSION, intentHashOf, planHashOf, short, totalsOf, type MintPlan, type PlanBox, type PlanCoin, type PlanMove } from "./planfile";

export class VerifyRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyRefused";
  }
}

function refuse(message: string): never {
  throw new VerifyRefused(message);
}

export interface VerifyResult {
  moves: number;
  splits: number;
  boxes: number;
  planHash: string;
  intentHash: string;
  lines: string[];
}

const NETWORK_NUMBER: Record<string, number> = { "00": 0, "01": 1, "02": 2 };

function templateOf(plan: MintPlan, descriptor: LoadedCollection | null): BoxTemplate {
  if (descriptor) {
    if (descriptor.collectionId !== plan.collection.collectionId || descriptor.issuerId !== plan.collection.issuerId) {
      refuse(`the descriptor names collection ${descriptor.collectionId}, the plan was built for ${plan.collection.collectionId}`);
    }
    return descriptor.template;
  }
  const c = plan.collection;
  if (c.issuerKind === "fixture") refuse("a plan of the fixture collection needs --descriptor: the fixture's Box IDs are literals, not derived");
  try {
    return loadTemplate(artifactText(), { artifactMd5: c.artifactMd5, network: NETWORK_NUMBER[c.network]!, issuerId: c.issuerId, collectionId: c.collectionId, maskedTemplateHash: c.maskedTemplateHash });
  } catch (error) {
    return refuse(`the compiled contract this repository carries does not match the plan's collection: ${(error as Error).message} (${ARTIFACT_FILE})`);
  }
}

function checkState(box: PlanBox, move: PlanMove, state: BoxState): void {
  const expect = (name: string, got: unknown, want: unknown): void => {
    if (got !== want) refuse(`Box #${box.n} ${move.action}: the output's ${name} is ${String(got)}, the plan says ${String(want)}`);
  };
  if (move.action === "deposit") {
    expect("owner", state.owner, box.keyIds[0]); expect("phase", state.phase, 0n); expect("sealNo", state.sealNo, 0n); expect("gen", state.gen, 0n);
    expect("contentRef", state.contentRef, "00".repeat(32)); expect("price", state.price, 0n);
  } else if (move.action === "seal") {
    expect("owner", state.owner, box.keyIds[1]); expect("phase", state.phase, 1n); expect("sealNo", state.sealNo, 1n); expect("gen", state.gen, 1n);
    expect("contentRef", state.contentRef, box.contentRef); expect("price", state.price, 0n);
  } else {
    expect("owner", state.owner, box.keyIds[2]); expect("phase", state.phase, 1n); expect("sealNo", state.sealNo, 1n); expect("gen", state.gen, 2n);
    expect("contentRef", state.contentRef, box.contentRef); expect("price", state.price, BigInt(move.price ?? "-1"));
    expect("sellerHash", state.sellerHash, move.sellerHash);
  }
  if (state.owner !== move.targetKeyId) refuse(`Box #${box.n} ${move.action}: the output's owner is not the key ID the move claims to install`);
  if (move.contentRef !== null && move.contentRef !== box.contentRef) refuse(`Box #${box.n}: the move's contentRef is not the Box's contentRef`);
}

function coinOf(tx: Transaction, vout: number): PlanCoin {
  return { txid: tx.id("hex"), vout, satoshis: satsOf(tx.outputs[vout]).toString() };
}

/** The value of an output as a bigint; refuses an output without a value. */
function satsOf(output: { satoshis?: number } | undefined): bigint {
  if (!output || output.satoshis === undefined) refuse("the transaction has an output without a value");
  return BigInt(output.satoshis);
}

/** What `verify` may compare the plan against: the inputs the plan says it was built from. */
export interface VerifyInputs {
  /** SHA-256 of the descriptor file as read (`--descriptor`): must be the file the plan was built from. */
  descriptorSha256?: string;
  /** The content file (`--content`): its hash and every entry's manifest must match the plan. */
  content?: LoadedContent;
}

/** Verifies a built plan. `descriptor`, when given, must be the collection the plan was built for. */
export function verifyPlan(planText: string, descriptor: LoadedCollection | null, inputs: VerifyInputs = {}): VerifyResult {
  let value: unknown;
  try { value = JSON.parse(planText); } catch { refuse("the plan file is not JSON"); }
  const plan = value as MintPlan;
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) refuse("the plan file is not a plan");
  if (plan.format !== PLAN_FORMAT || plan.version !== PLAN_VERSION) refuse(`not a ${PLAN_FORMAT} v${PLAN_VERSION} file`);
  if (plan.dryRun?.nothingSent !== true) refuse("the plan does not say that nothing was sent");
  if (plan.mode !== "build") refuse(`this is a ${String(plan.mode)} file: no transaction was built, there is nothing to verify. Run \`build\` first`);
  const { planHash: stored, ...rest } = plan;
  const body = rest as Omit<MintPlan, "planHash">;
  const recomputed = planHashOf(body);
  if (stored !== recomputed) refuse(`the plan hash is ${String(stored)}, but the file's bytes hash to ${recomputed}: the file was changed after it was built, or was not written by this tool`);
  if (!isHex32(plan.intentHash)) refuse("the plan carries no intent hash");
  const intent = intentHashOf(plan);
  if (plan.intentHash !== intent) refuse(`the plan's intent hash is ${plan.intentHash}, but its collection, content, parameters and Boxes hash to ${intent}: the plan was assembled, not built`);
  const template = templateOf(plan, descriptor);
  if (inputs.descriptorSha256 !== undefined && inputs.descriptorSha256 !== plan.collection.descriptorSha256) {
    refuse(`the descriptor file's SHA-256 is ${inputs.descriptorSha256}, the plan was built from a descriptor whose SHA-256 is ${plan.collection.descriptorSha256}: it is not the file this plan was built from`);
  }
  const lines: string[] = [];
  const payHash160 = plan.issuerWallet?.payHash160;
  if (!isHex20(payHash160)) refuse("the plan's issuer wallet has no pay key hash160");
  if (!isHex32(plan.content?.sha256)) refuse("the plan names no content file hash");
  if (!plan.parameters || !Array.isArray(plan.boxes) || !Array.isArray(plan.splits) || !plan.root) refuse("the plan lacks its parameters, Boxes, splits or root");
  if (!Array.isArray(plan.parameters.boxes)) refuse("the plan's parameters carry no Box list");
  if (plan.parameters.boxes.join(",") !== plan.boxes.map((box) => box.n).join(",")) {
    refuse(`the plan's Box list [${plan.parameters.boxes.join(", ")}] does not match its Box records [${plan.boxes.map((box) => box.n).join(", ")}]`);
  }
  if (inputs.content) {
    if (inputs.content.fileSha256 !== plan.content.sha256) refuse(`the content file's SHA-256 is ${inputs.content.fileSha256}, the plan was built from a content file whose SHA-256 is ${plan.content.sha256}: it is not the file this plan was built from`);
    if (inputs.content.entries.size !== plan.boxes.length) refuse(`the content file lists ${inputs.content.entries.size} Boxes, the plan has ${plan.boxes.length}`);
  }
  const boxValue = BigInt(plan.parameters.boxValue);
  // the fee of `bytes` bytes at the plan's stated rate, rounded up, as the wallet core computes it (plan.ts quotedFee)
  const rate = { sats: BigInt(plan.parameters.feeRate.sats), bytes: BigInt(plan.parameters.feeRate.bytes) };
  if (rate.bytes < 1n) refuse("the plan's fee rate names no byte count");
  const ceilFee = (bytes: number): bigint => (BigInt(bytes) * rate.sats + rate.bytes - 1n) / rate.bytes;

  // the never-funded root, rebuilt from the file's public facts
  const root = syntheticRoot(payHash160, BigInt(plan.root.satoshis), plan.root.label);
  if (root.txid !== plan.root.txid) refuse(`the root coin would be ${root.txid}, the plan names ${plan.root.txid}`);
  const parents = new Map<string, string>([[root.txid, root.hex]]);
  let vmChecks = 0;
  const run = (what: string, txHex: string, parentHex: string[]): { id: string; tx: Transaction } => {
    if (typeof txHex !== "string" || txHex.length === 0 || txHex.length % 2 !== 0) refuse(`${what}: the plan carries no transaction bytes`);
    const tx = Transaction.fromHex(txHex);
    const id = tx.id("hex");
    const result = verifyInVm(txHex, parentHex);
    if (!result.success) refuse(`${what} ${id} is REJECTED by the pinned contract in the Script VM: ${result.error}${result.input === null ? "" : ` (input ${result.input})`}`);
    vmChecks++;
    return { id, tx };
  };

  // the splits, in order: the first spends the root, each next the previous split's change
  let previousSplit: string | null = null;
  const coins = new Map<string, PlanCoin>();
  for (const [index, split] of plan.splits.entries()) {
    const what = `split ${index + 1}`;
    const expectedInput = index === 0 ? root.txid : previousSplit;
    if (split.input.txid !== expectedInput) refuse(`${what} spends ${split.input.txid}, not ${index === 0 ? "the root" : `the previous split's change ${previousSplit}`}`);
    const { id, tx } = run(what, split.txHex!, [parents.get(split.input.txid)!]);
    if (split.vm !== "ACCEPTED") refuse(`${what}: the build did not record a Script VM acceptance for it`);
    if (id !== split.txid) refuse(`${what}: its bytes hash to ${id}, the plan names ${split.txid}`);
    if (split.txHex!.length / 2 !== split.bytes) refuse(`${what}: the plan says ${split.bytes} bytes, the transaction is ${split.txHex!.length / 2}`);
    // the split's fee is its size at the stated rate (its quote is the transaction at its widest: up to 10 bytes over)
    if (BigInt(split.feeSats) < ceilFee(split.bytes) || BigInt(split.feeSats) > ceilFee(split.bytes + 10)) refuse(`${what}: the fee ${split.feeSats} sats is not ${split.bytes} bytes at ${rate.sats} sat per ${rate.bytes} bytes`);
    const incoming = index === 0 ? root.satoshis : BigInt(plan.splits[index - 1]!.changeSats);
    const outgoing = tx.outputs.reduce((sum, output) => sum + satsOf(output), 0n);
    if (incoming - outgoing !== BigInt(split.feeSats)) refuse(`${what}: the transaction pays ${incoming - outgoing} sats of fee, the plan says ${split.feeSats}`);
    if (outgoing - BigInt(split.changeSats) !== coinsOf(tx)) refuse(`${what}: the outputs other than the change do not sum to the coins the plan lists`);
    if (satsOf(tx.outputs[0]) !== BigInt(split.changeSats)) refuse(`${what}: output 0 is not the change the plan names`);
    previousSplit = id;
    parents.set(id, split.txHex!);
    for (let vout = 1; vout <= split.coins; vout++) coins.set(`${id}:${vout}`, coinOf(tx, vout));
    lines.push(`${what} ${id}: ${split.bytes} bytes, ${split.coins} coins, fee ${split.feeSats} sats - ACCEPTED`);
  }
  lines.push(`root ${root.txid} (${plan.root.satoshis} sats, never funded) rebuilt from the plan's public facts`);

  // the moves, Box by Box
  let moves = 0;
  const listedCoins: string[] = [];
  for (const box of plan.boxes) {
    if (box.boxId !== (descriptor ? descriptor.boxId(box.n) : boxIdOf(plan.collection.collectionId, box.n))) refuse(`Box #${box.n}: boxId ${box.boxId} is not what the collection derives`);
    if (!Array.isArray(box.keyIds) || box.keyIds.length !== 3 || box.keyIds.some((key) => !isHex32(key))) refuse(`Box #${box.n}: the plan's key IDs are not three 32-byte values`);
    if (new Set(box.keyIds).size !== 3) refuse(`Box #${box.n}: the three key IDs are not distinct`);
    if (box.line !== plan.parameters.firstLine + box.n - 1) refuse(`Box #${box.n}: the line index is not firstLine + (n - 1)`);
    if (box.line < plan.parameters.walletNextLine || box.line >= plan.parameters.walletNextLine + SEARCH_WINDOW) refuse(`Box #${box.n}: key line ${box.line} is outside the wallet app's search window [${plan.parameters.walletNextLine}, ${plan.parameters.walletNextLine + SEARCH_WINDOW})`);
    if (!Array.isArray(box.files) || box.files.length === 0) refuse(`Box #${box.n}: the plan lists no files`);
    const contentRef = toHex(sha256(utf8(manifestJson(plan.collection.collectionId, { n: box.n, label: box.label, files: box.files }))));
    if (contentRef !== box.contentRef) refuse(`Box #${box.n}: the files listed do not hash to the contentRef the seal carries`);
    if (inputs.content) {
      let entry: ReturnType<LoadedContent["entryOf"]>;
      try { entry = inputs.content.entryOf(box.n); } catch (error) { return refuse(`Box #${box.n}: the content file has no manifest for it (${(error as Error).message})`); }
      const fromFile = contentRefOf(plan.collection.collectionId, entry);
      if (fromFile !== box.contentRef) refuse(`Box #${box.n}: the content file's manifest hashes to ${fromFile}, the plan's Box carries ${box.contentRef}: the plan was not built from this content file`);
      const filesOf = (files: { path: string; sha256: string; bytes: number }[]): string => JSON.stringify([...files].sort((a, b) => (a.path < b.path ? -1 : 1)));
      if (filesOf(entry.files) !== filesOf(box.files)) refuse(`Box #${box.n}: the plan's files are not the content file's entry`);
    }
    let spent: PlanMove | null = null;
    let spentOwner: string | null = null;
    for (const move of [box.deposit, box.seal, box.list]) {
      if (!move) continue;
      moves++;
      const what = `Box #${box.n} ${move.action}`;
      const coin = coins.get(`${move.coin.txid}:${move.coin.vout}`);
      if (!coin) refuse(`${what}: the fee coin ${move.coin.txid}:${move.coin.vout} is not an output of the plan's splits`);
      if (coin.satoshis !== move.coin.satoshis) refuse(`${what}: the coin holds ${coin.satoshis} sats, the plan says ${move.coin.satoshis}`);
      if (listedCoins.includes(`${move.coin.txid}:${move.coin.vout}`)) refuse(`${what}: the coin ${move.coin.txid}:${move.coin.vout} is spent by two moves`);
      listedCoins.push(`${move.coin.txid}:${move.coin.vout}`);
      // the fee is the quote's budget at the stated rate, exactly; the budget stands over the signed size by 0 to 10 bytes
      if (BigInt(move.feeSats) !== ceilFee(move.quotedBytes)) refuse(`${what}: the fee ${move.feeSats} sats is not the quoted budget of ${String(move.quotedBytes)} bytes at ${rate.sats} sat per ${rate.bytes} bytes (${ceilFee(Number(move.quotedBytes))} sats)`);
      if (move.quotedBytes < move.bytes || move.quotedBytes - move.bytes > 10) refuse(`${what}: the quoted budget of ${move.quotedBytes} bytes does not stand over the transaction's ${move.bytes} bytes by 0 to 10`);
      const { id, tx } = run(what, move.txHex!, [parents.get(move.coin.txid)!, ...(spent ? [parents.get(spent.txid!)!] : [])]);
      if (id !== move.txid) refuse(`${what}: its bytes hash to ${id}, the plan names ${move.txid}`);
      if (move.txHex!.length / 2 !== move.bytes) refuse(`${what}: the plan says ${move.bytes} bytes, the transaction is ${move.txHex!.length / 2}`);
      const inputIds = tx.inputs.map((input) => (input.sourceTransaction ? input.sourceTransaction.id("hex") : String(input.sourceTXID)));
      // input 0 is the coin for a deposit; for an owner move input 0 is the Box and input 1 the coin
      const expected = spent ? [spent.txid, move.coin.txid] : [move.coin.txid];
      if (inputIds.join(",") !== expected.join(",")) refuse(`${what}: the transaction spends ${inputIds.join(", ")}, the plan says ${expected.join(", ")}`);
      const outgoing = tx.outputs.reduce((sum, output) => sum + satsOf(output), 0n);
      const incoming = BigInt(coin.satoshis) + (spent ? boxValue : 0n);
      if (incoming - outgoing !== BigInt(move.feeSats)) refuse(`${what}: the transaction pays ${incoming - outgoing} sats of fee, the plan says ${move.feeSats}`);
      if (move.changeSats !== "1000") refuse(`${what}: the change is not 1,000 sats`);
      const boxOutput = tx.outputs[0]!;
      if (satsOf(boxOutput) !== boxValue) refuse(`${what}: the Box output holds ${boxOutput.satoshis} sats, the plan says ${plan.parameters.boxValue}`);
      let parsed: ReturnType<typeof parseBoxScript>;
      try { parsed = parseBoxScript(Uint8Array.from(boxOutput.lockingScript.toBinary()), template); } catch (error) { return refuse(`${what}: the output is not a Box script (${(error as Error).message})`); }
      const recognition = recogniseBox(parsed, template);
      if (!recognition.official) refuse(`${what}: the Box output is not an official Box: ${recognition.reasons.join("; ")}`);
      if (parsed.identity.boxId !== box.boxId) refuse(`${what}: the output's boxId is ${parsed.identity.boxId}, the plan says ${box.boxId}`);
      if (parsed.identity.collectionId !== plan.collection.collectionId) refuse(`${what}: the output's collectionId is not the plan's`);
      checkState(box, move, parsed.state);
      if (move.action === "deposit" ? move.signingKeyId !== null : move.signingKeyId === null) refuse(`${what}: the signing key is recorded wrongly`);
      // an owner move is signed by the key that owns the SPENT output, compared with the output itself, not with the plan's key list
      if (spent && move.signingKeyId !== spentOwner) refuse(`${what}: the signing key ${short(String(move.signingKeyId))} is not the owner of the spent output (${spentOwner === null ? "none" : short(spentOwner)})`);
      lines.push(`${what} ${id}: ${move.bytes} bytes, fee ${move.feeSats} sats, owner ${short(move.targetKeyId)} - ACCEPTED`);
      spent = move;
      spentOwner = parsed.state.owner;
      parents.set(id, move.txHex!);
    }
    if (spent === null) refuse(`Box #${box.n}: the plan has no deposit`);
  }
  if (listedCoins.length !== coins.size) refuse(`the splits made ${coins.size} coins and the moves spent ${listedCoins.length}`);
  const totals = totalsOf(body);
  for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
    if (totals[key] !== plan.totals[key]) refuse(`totals.${key}: the moves sum to ${String(totals[key])}, the plan says ${String(plan.totals[key])}`);
  }
  if (plan.totals.moves !== moves) refuse(`the plan says ${String(plan.totals.moves)} moves, there are ${moves}`);
  lines.push(`${vmChecks} transactions accepted by the pinned contract in the Script VM (artifact md5 ${template.artifactMd5}); the totals are the sums of the moves; plan hash ${stored}; intent hash ${intent}`);
  return { moves, splits: plan.splits.length, boxes: plan.boxes.length, planHash: stored, intentHash: intent, lines };
}

/** The sats of every output but the first (the change is output 0). */
function coinsOf(tx: Transaction): bigint {
  return tx.outputs.slice(1).reduce((sum, output) => sum + satsOf(output), 0n);
}
