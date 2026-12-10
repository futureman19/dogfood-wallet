import { describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeClaim, executeGenesis, executeOwnerMove, type Funding } from "./build";
import { fromHex, toHex } from "./bytes";
import { KeyLedger } from "./ledger";
import { PlanRejectedError, planMove, verifyPlan, type BoxPlan, type MoveRequest, type WalletPolicy } from "./plan";
import { parseBoxScript, type BoxState } from "./state";
import { feeUtxo, rawMove, toParent, verifyInVm } from "./test-support/chain";
import { FIXTURE_BOX_ID, artifactText, fixtureHash, loadPinnedTemplate, testKey } from "./test-support/fixtures";

// THE INTEROP GATE. Every transaction is built by the wallet (plan.ts + build.ts + the ledger) and then
// run against the pinned compiled contract in the Script VM with scryptlib 2.2.6, the compiler the
// artifact was compiled with. Positives: deposit -> seal -> transfer -> open -> reseal -> list -> claim
// -> open -> withdraw -> addValue, each ACCEPTED. Negatives: the sabotage the published evidence names
// (testdata/boxsv/qps2-evidence.json), REJECTED at the same check: error, opcode, instruction pointer.

interface Evidence {
  artifact: string;
  template: Record<string, string | number | boolean>;
  positives: { id: string; name: string; ok: boolean; unlockChunks?: number; successorLockBytes: number }[];
  negatives: { id: string; name: string; kind: string; sabotage: string; rule: { success: boolean; error: string | null; pc: number | null; opcode: string | null }; check: string }[];
  checkPcs: Record<string, number[]>;
  summary: Record<string, string>;
}
const evidence = JSON.parse(readFileSync(new URL("../../../testdata/boxsv/qps2-evidence.json", import.meta.url), "utf8")) as Evidence;

const template = loadPinnedTemplate();
const policy: WalletPolicy = { network: 0 };
/** 0.005 sat/byte, the harness's rate: about 500 sats for a 100 KB move. Cap 2,000 sats. */
const QUOTE = { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2_000n };
const V = 1000n;
const MANIFEST = fixtureHash("boxsv42-g2-slice2b-manifest-1");
const MANIFEST_2 = fixtureHash("boxsv42-g2-slice2b-manifest-2");
const SELLER = fixtureHash("boxsv42-g2-slice2b-seller").slice(0, 40);
const EXIT = fixtureHash("boxsv42-g2-slice2b-exit").slice(0, 40);
/** Disposable deterministic test keys. NEVER FUND. */
const keys = Array.from({ length: 28 }, (_, i) => testKey(`interop-key-${i}`));
const keyId = (i: number) => keys[i]!.keyId;

interface Step {
  receipt: { action: string; txHex: string; txid: string; bytes: number; feeSats: bigint; lamport: { keyId: string; messageDigest: string } | null };
  /** Every parent a verifier needs: the chain so far and this transaction's fee input. */
  parents: string[];
  scriptHex: string;
  satoshis: bigint;
}

function spentOf(step: Step): { txid: string; vout: 0; satoshis: bigint; scriptHex: string } {
  return { txid: step.receipt.txid, vout: 0, satoshis: step.satoshis, scriptHex: step.scriptHex };
}

function stepOf(receipt: Step["receipt"], parents: string[]): Step {
  const output = toParent(receipt.txHex).outputs[0]!;
  return { receipt, parents, scriptHex: toHex(Uint8Array.from(output.lockingScript.toBinary())), satoshis: BigInt(output.satoshis!) };
}

function fundingFor(n: number, satoshis = 20_000): Funding {
  const utxo = feeUtxo(satoshis, n);
  return { quote: QUOTE, input: utxo.input, key: utxo.key };
}

/** The fee parent of a transaction built with `fundingFor(n)`. */
function feeParent(n: number, satoshis = 20_000): string {
  return (feeUtxo(satoshis, n).source.toHex());
}

function tempLedger(): { ledger: KeyLedger; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "boxsv-interop-"));
  return { ledger: KeyLedger.open(dir), dir };
}

async function genesis(n: number): Promise<Step> {
  const funding = fundingFor(n);
  const receipt = await executeGenesis({ request: { action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: V }, template, policy, parent: null, funding });
  return stepOf(receipt, [feeParent(n)]);
}

async function move(action: Exclude<MoveRequest["action"], "claim">, spent: Step, owner: number, target: number, n: number, params: Pick<MoveRequest, "manifestHash" | "amount" | "payHash160"> = {}): Promise<Step & { ledgerState: () => string }> {
  const funding = fundingFor(n);
  const { ledger, dir } = tempLedger();
  const order: string[] = [];
  const { receipt, grant } = await executeOwnerMove({
    request: { action, box: spentOf(spent), targetKeyId: keyId(target), ...params },
    template, policy, parent: toParent(spent.receipt.txHex), funding, ledger, intentId: `intent-${action}-${n}`, owner: keys[owner]!,
    hooks: { afterReserve: () => { order.push("reserve"); }, afterArchive: () => { order.push("archive"); } },
  });
  expect(order).toEqual(["reserve", "archive"]);
  const state = ledger.retrieve(grant.keyId)!.record.state;
  ledger.release(grant);
  rmSync(dir, { recursive: true, force: true });
  return { ...stepOf(receipt, [...spent.parents, spent.receipt.txHex, feeParent(n)]), ledgerState: () => state };
}

async function claim(spent: Step, target: number, n: number): Promise<Step> {
  const receipt = await executeClaim({ request: { action: "claim", box: spentOf(spent), targetKeyId: keyId(target) }, template, policy, parent: toParent(spent.receipt.txHex), funding: fundingFor(n) });
  return stepOf(receipt, [...spent.parents, spent.receipt.txHex, feeParent(n)]);
}

function accepted(step: Step, unlockChunks: number | null, id: string, spent: Step | null = null): void {
  const result = verifyInVm(step.receipt.txHex, step.parents);
  if (!result.success) throw new Error(`${id} was REJECTED by the pinned contract: ${result.error} at input ${result.input}, pc ${result.pc} (${result.opcode})`);
  expect(result.success).toBe(true);
  // a move spends the Box first: the spent lock is the previous step's successor script
  const boxInput = spent ? 0 : result.inputs.length - 1;
  if (spent) expect(result.inputs[0]!.lockBytes).toBe(spent.scriptHex.length / 2);
  if (unlockChunks !== null) expect(result.inputs[0]!.unlockChunks).toBe(unlockChunks);
  console.log(`INTEROP GATE ${id}: ACCEPTED, ${step.receipt.bytes} bytes, successor Box lock ${step.scriptHex.length / 2} B${spent ? `, spent lock ${result.inputs[0]!.lockBytes} B, Box unlock ${result.inputs[0]!.unlockBytes} B / ${result.inputs[0]!.unlockChunks} chunks` : ""}`);
}

/**
 * A rejection must land on the published evidence's check. Control-flow checks (phase, value, target,
 * selector, outputs rebuild) have one address, so the pc is compared exactly. A Lamport rejection has
 * 256 addresses, one per digest bit, and WHICH bit fails first depends on the digest values: the
 * contract compares byte by byte, bit 7 first, and stops at the first bit where the signed message
 * differs from the bound one. So for those the evidence's error and opcode are compared exactly and the
 * pc must be one of the 256 Lamport-bit assertions (13391 + 33k, k = 0..255).
 */
function rejectedAt(result: ReturnType<typeof verifyInVm>, id: string): string {
  const reference = evidence.negatives.find((x) => x.id === id)!;
  expect(result.success).toBe(false);
  expect(result.error).toBe(reference.rule.error);
  expect(result.opcode).toBe(reference.rule.opcode);
  if (reference.check.startsWith("Lamport bit")) {
    const k = (result.pc! - 13391) / 33;
    expect(Number.isInteger(k) && k >= 0 && k <= 255).toBe(true);
    expect(reference.check).toBe(`Lamport bit ${(reference.rule.pc! - 13391) / 33}`);
    return `${id} ${reference.check.replace(/bit \d+/, `byte ${Math.floor(k / 8)} bit ${7 - (k % 8)}`)} (first differing digest bit; the evidence's own run stopped at its bit ${(reference.rule.pc! - 13391) / 33})`;
  }
  expect(result.pc).toBe(reference.rule.pc);
  return `${id} ${reference.check}`;
}

const stateOf = (step: Step): BoxState => parseBoxScript(fromHex(step.scriptHex), template).state;

let chain: Step[] = [];
let grantState = "";

describe("interop gate: wallet-built transactions against the pinned compiled contract (scryptlib 2.2.6, Script VM)", () => {
  test("the pinned artifact is the one the published evidence was produced with", () => {
    expect(evidence.artifact).toBe("artifacts/qps2box.json");
    expect(evidence.template.artifactMd5).toBe(template.artifactMd5);
    expect(evidence.template.codePartBytes).toBe(template.codeRegion.length);
    expect(evidence.template.continuationLockBytes).toBe(37093);
    expect(evidence.summary.positives).toBe("25/25");
    expect(evidence.summary.negatives).toBe("78/78");
    expect(JSON.parse(artifactText()).md5).toBe("bfa1fd12a63e4d48aaad4ead6eca60ee");
    expect(evidence.checkPcs["move-selector"]).toEqual([3448]);
    expect(evidence.checkPcs["claim-selector"]).toEqual([29246]);
  });

  test("deposit -> seal -> transfer -> open -> reseal -> list -> claim -> open -> withdraw -> addValue are ACCEPTED", async () => {
    const deposit = await genesis(1);
    const sealed = await move("seal", deposit, 0, 1, 2, { manifestHash: MANIFEST });
    grantState = sealed.ledgerState();
    const transferred = await move("transfer", sealed, 1, 2, 3);
    const opened = await move("open", transferred, 2, 3, 4);
    const resealed = await move("reseal", opened, 3, 4, 5, { manifestHash: MANIFEST_2 });
    const listed = await move("list", resealed, 4, 5, 6, { amount: 700n, payHash160: SELLER });
    const claimed = await claim(listed, 6, 7);
    const claimedOpen = await move("open", claimed, 6, 7, 8);
    const withdrawn = await move("withdraw", claimedOpen, 7, 8, 9, { amount: 250n, payHash160: EXIT });
    const added = await move("addValue", withdrawn, 8, 9, 10, { amount: 500n });
    chain = [deposit, sealed, transferred, opened, resealed, listed, claimed, claimedOpen, withdrawn, added];
    // the gate line: each step accepted by the pinned contract in the Script VM
    accepted(deposit, null, "deposit");
    // an owner move: 778 unlock chunks; the claim: 6 (selector, target, change, hash160, preimage, OP_1)
    for (const [i, step] of chain.slice(1).entries()) accepted(step, step === claimed ? 6 : 778, step.receipt.action, chain[i]!);
  }, 240_000);

  test("the gate line: 10 of 10 wallet-built transactions ACCEPTED, unlock layout 778 chunks for every owner move", () => {
    expect(chain).toHaveLength(10);
    let acceptedCount = 0;
    for (const step of chain) if (verifyInVm(step.receipt.txHex, step.parents).success) acceptedCount++;
    expect(acceptedCount).toBe(10);
    expect(grantState).toBe("signed" as string);
  }, 240_000);

  test("the Box walks the launch state machine; payout and exit outputs are exact", () => {
    const [deposit, sealed, transferred, opened, resealed, listed, claimed, claimedOpen, withdrawn, added] = chain as [Step, Step, Step, Step, Step, Step, Step, Step, Step, Step];
    expect(stateOf(deposit)).toEqual({ owner: keyId(0), phase: 0n, sealNo: 0n, gen: 0n, contentRef: "00".repeat(32), price: 0n, sellerHash: "00".repeat(20) });
    expect(stateOf(sealed)).toMatchObject({ owner: keyId(1), phase: 1n, sealNo: 1n, gen: 1n, contentRef: MANIFEST });
    expect(stateOf(transferred)).toMatchObject({ owner: keyId(2), phase: 1n, sealNo: 1n, gen: 2n });
    expect(stateOf(opened)).toMatchObject({ owner: keyId(3), phase: 2n, gen: 3n });
    expect(stateOf(resealed)).toMatchObject({ owner: keyId(4), phase: 1n, sealNo: 2n, gen: 4n, contentRef: MANIFEST_2 });
    expect(stateOf(listed)).toMatchObject({ owner: keyId(5), gen: 5n, price: 700n, sellerHash: SELLER });
    expect(stateOf(claimed)).toMatchObject({ owner: keyId(6), phase: 1n, gen: 6n, price: 0n, sellerHash: "00".repeat(20) });
    expect(stateOf(claimedOpen)).toMatchObject({ owner: keyId(7), phase: 2n, gen: 7n });
    expect(stateOf(withdrawn)).toMatchObject({ owner: keyId(8), phase: 2n, gen: 8n });
    expect(stateOf(added)).toMatchObject({ owner: keyId(9), phase: 2n, sealNo: 2n, gen: 9n, price: 0n });
    expect(withdrawn.satoshis).toBe(750n);
    expect(added.satoshis).toBe(1250n);
    expect(withdrawn.receipt.lamport).toEqual({ keyId: keyId(7), messageDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(claimed.receipt.lamport).toBeNull();
    const claimedTx = toParent(claimed.receipt.txHex);
    expect(claimedTx.outputs[1]!.satoshis).toBe(700);
    expect(toHex(Uint8Array.from(claimedTx.outputs[1]!.lockingScript.toBinary()))).toBe(`76a914${SELLER}88ac`);
    const withdrawnTx = toParent(withdrawn.receipt.txHex);
    expect(withdrawnTx.outputs[1]!.satoshis).toBe(250);
    expect(toHex(Uint8Array.from(withdrawnTx.outputs[1]!.lockingScript.toBinary()))).toBe(`76a914${EXIT}88ac`);
    // 2^31-1 sats: the launch value cap, accepted
    expect(chain.every((step) => step.receipt.bytes < 120_000)).toBe(true);
  });

  test("every transaction keeps the shape the contract rebuilds: nVersion 2, Box first, fee from the fee input only", () => {
    for (const step of chain) {
      const tx = toParent(step.receipt.txHex);
      expect(toHex(Uint8Array.from(tx.toBinary()).subarray(0, 4))).toBe("02000000");
      expect(tx.inputs.length).toBe(step.receipt.lamport === null && step === chain[0] ? 1 : 2);
      expect(toHex(Uint8Array.from(tx.outputs[0]!.lockingScript.toBinary()))).toBe(step.scriptHex);
      // inputs = outputs + fee, read from the parents a verifier would use
      const parents = step.parents.map((hex) => toParent(hex));
      const incoming = tx.inputs.reduce((n, input) => n + BigInt(parents.find((x) => x.id("hex") === input.sourceTXID)!.outputs[input.sourceOutputIndex]!.satoshis!), 0n);
      const outgoing = tx.outputs.reduce((n, o) => n + BigInt(o.satoshis!), 0n);
      expect(incoming - outgoing).toBe(step.receipt.feeSats);
      expect(step.receipt.feeSats).toBeGreaterThan(0n);
      expect(step.receipt.feeSats).toBeLessThanOrEqual(QUOTE.maxFeeSats);
      const feeUnlock = Uint8Array.from(tx.inputs[tx.inputs.length - 1]!.unlockingScript!.toBinary());
      expect(feeUnlock.length).toBeLessThanOrEqual(107);
      expect(feeUnlock[0]).toBeGreaterThanOrEqual(71);
      expect(feeUnlock[0]).toBeLessThanOrEqual(73);
    }
  });

  test("D22: transfer -> relist -> claim works, and every old listing is unclaimable after a move", async () => {
    const [, , , opened, , listed, , claimedOpen] = chain as Step[];
    const rejected: string[] = [];
    const rejectOldClaim = async (spent: Step, target: number, fee: number, id: string): Promise<void> => {
      const state = stateOf(spent);
      expect(state).toMatchObject({ price: 0n, sellerHash: "00".repeat(20) });
      const built = await rawMove({
        template, parent: toParent(spent.receipt.txHex), vout: 0, action: 9, target: keyId(target),
        successor: { ...state, owner: keyId(target), gen: state.gen + 1n, price: 0n, sellerHash: "00".repeat(20) },
        successorSats: spent.satoshis, payout: { satoshis: 700n, hash160: SELLER }, funding: fundingFor(fee),
      });
      const result = verifyInVm(built.txHex, [spent.receipt.txHex, feeParent(fee)]);
      rejected.push(rejectedAt(result, id));
    };

    const transferred = await move("transfer", listed, 5, 14, 500);
    expect(stateOf(transferred)).toMatchObject({ owner: keyId(14), price: 0n, sellerHash: "00".repeat(20) });
    accepted(transferred, 778, "P19 transfer from listed", listed);
    const relisted = await move("list", transferred, 14, 15, 501, { amount: 700n, payHash160: SELLER });
    accepted(relisted, 778, "P20 relist by new owner", transferred);
    const claimed = await claim(relisted, 16, 502);
    accepted(claimed, 6, "P21 buyer claim after relist", relisted);
    await rejectOldClaim(transferred, 17, 503, "N74");

    const openedFromListed = await move("open", listed, 5, 18, 504);
    accepted(openedFromListed, 778, "D22 open from listed", listed);
    await rejectOldClaim(openedFromListed, 19, 505, "N75");

    const addedFromListed = await move("addValue", listed, 5, 20, 506, { amount: 500n });
    accepted(addedFromListed, 778, "D22 addValue from listed", listed);
    await rejectOldClaim(addedFromListed, 21, 507, "N77");

    const listedForReseal = await move("list", opened, 3, 22, 508, { amount: 700n, payHash160: SELLER });
    const resealed = await move("reseal", listedForReseal, 22, 23, 509, { manifestHash: MANIFEST_2 });
    accepted(resealed, 778, "D22 reseal from listed", listedForReseal);
    await rejectOldClaim(resealed, 24, 510, "N76");

    const listedForWithdraw = await move("list", claimedOpen, 7, 25, 511, { amount: 700n, payHash160: SELLER });
    const withdrawn = await move("withdraw", listedForWithdraw, 25, 26, 512, { amount: 250n, payHash160: EXIT });
    accepted(withdrawn, 778, "D22 withdraw from listed", listedForWithdraw);
    await rejectOldClaim(withdrawn, 27, 513, "N78");
    expect(rejected).toEqual(["N74", "N75", "N77", "N76", "N78"].map((id) => expect.stringContaining(id)));
    console.log(`INTEROP GATE D22: 9 successors accepted; ${rejected.length}/5 old-listing claims rejected at claim price > 0`);
  }, 240_000);

  test("NEGATIVES are REJECTED at the named check of the published evidence", async () => {
    const [deposit, sealed, transferred, , , listed, , claimedOpen] = chain as Step[];
    const run = async (m: Omit<Parameters<typeof rawMove>[0], "template" | "funding" | "vout"> & { fee: number }) => {
      const { fee, ...rest } = m;
      const built = await rawMove({ ...rest, vout: 0, template, funding: fundingFor(fee) });
      return verifyInVm(built.txHex, [m.parent.toHex(), feeParent(fee)]);
    };
    const next = (state: BoxState, target: string, extra: Partial<BoxState> = {}): BoxState => ({ ...state, owner: target, gen: state.gen + 1n, ...extra });
    const listedState = stateOf(listed);
    const claimedBy = (target: string): BoxState => ({ ...listedState, owner: target, gen: listedState.gen + 1n, price: 0n, sellerHash: "00".repeat(20) });
    const cases: [string, Parameters<typeof run>[0]][] = [
      ["N01", { fee: 201, parent: toParent(deposit.receipt.txHex), action: 1, target: keyId(1), manifest: MANIFEST, successor: next(stateOf(deposit), keyId(1), { phase: 1n, sealNo: 1n, contentRef: MANIFEST }), successorSats: V, newValue: V, key: keys[0], bitOrder: "lsb" }],
      ["N03", { fee: 204, parent: toParent(sealed.receipt.txHex), action: 2, target: keyId(2), successor: next(stateOf(sealed), keyId(2)), successorSats: V, newValue: V, key: keys[1], message: { gen: 0n } }],
      ["N04", { fee: 206, parent: toParent(sealed.receipt.txHex), action: 2, target: keyId(2), successor: next(stateOf(sealed), keyId(2)), successorSats: V, newValue: V, key: keys[1], message: { gen: 2n } }],
      ["N05", { fee: 202, parent: toParent(deposit.receipt.txHex), action: 2, target: keyId(0), successor: next(stateOf(deposit), keyId(0)), successorSats: V, newValue: V, key: keys[0] }],
      ["N06", { fee: 205, parent: toParent(transferred.receipt.txHex), action: 3, target: keyId(3), successor: next(stateOf(transferred), keyId(3), { phase: 2n }), successorSats: V, newValue: V, key: keys[1] }],
      ["N14", { fee: 203, parent: toParent(deposit.receipt.txHex), action: 2, target: "00".repeat(32), successor: next(stateOf(deposit), "11".repeat(32)), successorSats: V, newValue: V, key: keys[0] }],
      ["N19", { fee: 217, parent: toParent(sealed.receipt.txHex), action: 1, target: keyId(2), manifest: MANIFEST, successor: next(stateOf(sealed), keyId(2), { sealNo: 2n, contentRef: MANIFEST }), successorSats: V, newValue: V, key: keys[1] }],
      ["N21", { fee: 207, parent: toParent(sealed.receipt.txHex), action: 2, target: keyId(2), successor: next(stateOf(sealed), keyId(2)), successorSats: V, newValue: V, key: keys[1], message: { action: 1 } }],
      ["N22", { fee: 208, parent: toParent(sealed.receipt.txHex), action: 2, target: keyId(2), successor: next(stateOf(sealed), keyId(2)), successorSats: V, newValue: V, key: keys[1], message: { target: keyId(3) } }],
      ["N37", { fee: 216, parent: toParent(transferred.receipt.txHex), action: 4, target: keyId(3), successor: next(stateOf(transferred), keyId(3)), successorSats: V - 250n, newValue: V - 250n, amount: 250n, payHash160: EXIT, payout: { satoshis: 250n, hash160: EXIT }, key: keys[2] }],
      // the witness value is not V - R (751 for R = 250): the withdrawal arithmetic check itself
      ["N40", { fee: 215, parent: toParent(claimedOpen.receipt.txHex), action: 4, target: keyId(9), successor: next(stateOf(claimedOpen), keyId(9)), successorSats: V - 250n, newValue: 751n, amount: 250n, payHash160: EXIT, payout: { satoshis: 250n, hash160: EXIT }, key: keys[7] }],
      // the outputs do not preserve the Box value (one sat kept): the outputs rebuild
      ["N17", { fee: 218, parent: toParent(claimedOpen.receipt.txHex), action: 4, target: keyId(9), successor: next(stateOf(claimedOpen), keyId(9)), successorSats: V, newValue: 750n, amount: 250n, payHash160: EXIT, payout: { satoshis: 250n, hash160: EXIT }, key: keys[7] }],
      ["N58", { fee: 209, parent: toParent(listed.receipt.txHex), action: 9, target: keyId(6), successor: claimedBy(keyId(6)), successorSats: V }],
      ["N59", { fee: 210, parent: toParent(listed.receipt.txHex), action: 9, target: keyId(6), successor: claimedBy(keyId(6)), successorSats: V, payout: { satoshis: 699n, hash160: SELLER } }],
      ["N60", { fee: 211, parent: toParent(listed.receipt.txHex), action: 9, target: keyId(6), successor: claimedBy(keyId(6)), successorSats: V, payout: { satoshis: 700n, hash160: EXIT } }],
      ["N61", { fee: 214, parent: toParent(sealed.receipt.txHex), action: 9, target: keyId(6), successor: next(stateOf(sealed), keyId(6), { price: 0n, sellerHash: "00".repeat(20) }), successorSats: V }],
      ["N63", { fee: 212, parent: toParent(listed.receipt.txHex), action: 9, target: keyId(6), successor: claimedBy(keyId(6)), successorSats: V + 1n, payout: { satoshis: 700n, hash160: SELLER } }],
      ["N70", { fee: 213, parent: toParent(listed.receipt.txHex), action: 9, target: listedState.owner, successor: claimedBy(listedState.owner), successorSats: V, payout: { satoshis: 700n, hash160: SELLER } }],
    ];
    const lines: string[] = [];
    for (const [id, m] of cases) {
      const result = await run(m);
      const reference = evidence.negatives.find((x) => x.id === id)!;
      const lamportBit = reference.check.startsWith("Lamport bit") && Number.isInteger((result.pc! - 13391) / 33) && result.pc! >= 13391;
    if (result.success || result.error !== reference.rule.error || result.opcode !== reference.rule.opcode
        || (reference.check.startsWith("Lamport bit") ? !lamportBit : result.pc !== reference.rule.pc)) {
        throw new Error(`${id} (${reference.name}): wanted ${reference.rule.error} ${reference.rule.opcode} pc ${reference.rule.pc} [${reference.check}], got ${result.success ? "ACCEPTED" : `${result.error} ${result.opcode} pc ${result.pc}`}`);
      }
      const where = rejectedAt(result, id);
      lines.push(`${id} REJECTED ${result.error} ${result.opcode} pc ${result.pc} [${where}] ${evidence.negatives.find((x) => x.id === id)!.name}`);
    }
    expect(lines).toHaveLength(18);
    console.log(`INTEROP GATE negatives: ${lines.length}/${lines.length} rejected at the evidence's check\n  ${lines.join("\n  ")}`);
  }, 240_000);
});

describe("the wallet refuses before any signing what it must never build", () => {
  const listed = () => chain[5]!;
  const sealed = () => chain[1]!;

  test("policy in plan.ts: key rotation (claim included), phase rules, amounts, value cap, official script, network", () => {
    const box = spentOf(listed());
    const code = (request: Partial<MoveRequest>) => {
      const decision = planMove({ action: "transfer", box, targetKeyId: keyId(10), ...request } as MoveRequest, template, policy);
      return decision.ok ? "ok" : decision.code;
    };
    expect(code({ targetKeyId: stateOf(listed()).owner })).toBe("TARGET");
    expect(code({ action: "claim", targetKeyId: stateOf(listed()).owner })).toBe("TARGET");
    expect(code({ targetKeyId: "00".repeat(32) })).toBe("TARGET");
    expect(code({ action: "claim", targetKeyId: "00".repeat(32) })).toBe("TARGET");
    expect(code({ action: "seal", manifestHash: MANIFEST })).toBe("PHASE");
    expect(code({ action: "withdraw", amount: 250n, payHash160: EXIT })).toBe("PHASE");
    expect(code({ action: "delist" })).toBe("ok");
    expect(code({ action: "reseal", manifestHash: MANIFEST })).toBe("PHASE");
    expect(code({ box: { ...box, scriptHex: tampered(box.scriptHex) } })).toBe("UNOFFICIAL");
    expect(planMove({ action: "transfer", box, targetKeyId: keyId(10) }, template, { network: 1 })).toMatchObject({ ok: false, code: "NETWORK" });
    expect(planMove({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: 2n ** 31n }, template, policy)).toMatchObject({ ok: false, code: "VALUE_CAP" });
    expect(planMove({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: 2n ** 31n - 1n }, template, policy).ok).toBe(true);
    expect(planMove({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: 0n }, template, policy)).toMatchObject({ ok: false, code: "VALUE" });
    expect(planMove({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: "00".repeat(32), satoshis: V }, template, policy)).toMatchObject({ ok: false, code: "TARGET" });
    const sealedBox = spentOf(sealed());
    const withdraw = planMove({ action: "withdraw", box: sealedBox, targetKeyId: keyId(10), amount: 100n, payHash160: EXIT }, template, policy);
    expect(withdraw).toMatchObject({ ok: false, code: "PHASE" });
    expect((withdraw as { message: string }).message).toMatch(/^REJECTED: withdraw is not allowed while the Box is SEALED$/);
    expect(planMove({ action: "claim", box: sealedBox, targetKeyId: keyId(10) }, template, policy)).toMatchObject({ ok: false, code: "UNLISTED" });
    const openedBox = spentOf(chain[3]!);
    expect(planMove({ action: "withdraw", box: openedBox, targetKeyId: keyId(10), amount: 1000n, payHash160: EXIT }, template, policy)).toMatchObject({ ok: false, code: "AMOUNT" });
    expect(planMove({ action: "withdraw", box: openedBox, targetKeyId: keyId(10), amount: 100n }, template, policy)).toMatchObject({ ok: false, code: "PAYEE" });
    expect(planMove({ action: "withdraw", box: openedBox, targetKeyId: keyId(10), amount: 100n, payHash160: EXIT }, template, policy)).toMatchObject({ ok: true });
    expect(planMove({ action: "list", box: sealedBox, targetKeyId: keyId(10), amount: 700n }, template, policy)).toMatchObject({ ok: false, code: "PAYEE" });
    expect(planMove({ action: "addValue", box: sealedBox, targetKeyId: keyId(10), amount: 0n }, template, policy)).toMatchObject({ ok: false, code: "AMOUNT" });
    expect(planMove({ action: "addValue", box: { ...sealedBox, satoshis: 2n ** 31n - 1n }, targetKeyId: keyId(10), amount: 1n }, template, policy)).toMatchObject({ ok: false, code: "VALUE_CAP" });
    expect(planMove({ action: "transfer", box: { ...sealedBox, txid: "xyz" }, targetKeyId: keyId(10) }, template, policy)).toMatchObject({ ok: false, code: "ARGUMENT" });
    expect(planMove({ action: "importGenesis", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: V }, template, policy)).toMatchObject({ ok: false, code: "ARGUMENT" });
    expect(planMove({ action: "importGenesis", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: V, classic: { boxId: FIXTURE_BOX_ID, contentRef: MANIFEST, sealNo: 1n, phase: 1n } }, template, policy)).toMatchObject({ ok: true });
  });

  test("import genesis: the Classic box arrives SEALED with its seal number and manifest, accepted by the contract", async () => {
    const funding = fundingFor(400);
    const receipt = await executeGenesis({ request: { action: "importGenesis", boxId: FIXTURE_BOX_ID, ownerKeyId: keyId(0), satoshis: V, classic: { boxId: FIXTURE_BOX_ID, contentRef: MANIFEST, sealNo: 3n, phase: 1n } }, template, policy, parent: null, funding });
    const step = stepOf(receipt, [feeParent(400)]);
    expect(stateOf(step)).toMatchObject({ phase: 1n, sealNo: 3n, contentRef: MANIFEST, gen: 0n, owner: keyId(0) });
    accepted(step, null, "importGenesis");
    // and the imported Box can be opened by its first QPS2 owner
    const opened = await move("open", step, 0, 1, 401);
    accepted(opened, 778, "open after import", step);
  }, 120_000);

  test("nothing is signed unless the plan is complete: no fee quote, cap too low, bad fee input, wrong key, tampered plan", async () => {
    const opened = chain[3]!;
    const parent = toParent(opened.receipt.txHex);
    const box = spentOf(opened);
    const request: MoveRequest = { action: "reseal", box, targetKeyId: keyId(10), manifestHash: MANIFEST };
    const refuse = async (funding: Partial<Funding>, what: RegExp): Promise<void> => {
      const { ledger, dir } = tempLedger();
      let revealed = 0;
      const spy = new Proxy(keys[3]!, { get: (t, p) => (p === "reveal" ? () => { revealed++; return keys[3]!.reveal(); } : Reflect.get(t, p)) });
      await expect(executeOwnerMove({ request, template, policy, parent, funding: { quote: QUOTE, input: fundingFor(300).input, key: fundingFor(300).key, ...funding }, ledger, intentId: "intent-refuse", owner: spy as (typeof keys)[number] })).rejects.toThrow(what);
      expect(revealed).toBe(0);
      expect(ledger.isConsumed(keyId(3))).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    };
    const base = fundingFor(300);
    await refuse({ quote: undefined as unknown as Funding["quote"] }, /fee quote/);
    await refuse({ quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 100n } }, /approved cap/);
    await refuse({ input: { source: base.input.source, outputIndex: 3 } }, /fee input/);
    await refuse({ key: feeUtxo(20_000, 301).key }, /fee key/);
    await refuse({ input: feeUtxo(400, 300).input }, /fee of at least/);
    await expect(executeOwnerMove({ request: { ...request, action: "withdraw", amount: 1n }, template, policy, parent, funding: base, ledger: KeyLedger.open(mkdtempSync(join(tmpdir(), "boxsv-"))), intentId: "intent-phase", owner: keys[3]! })).rejects.toThrow(PlanRejectedError);
    // a tampered plan never reaches a signature
    const decision = planMove(request, template, policy);
    if (!decision.ok) throw new Error(decision.message);
    const plan: BoxPlan = decision.plan;
    expect(() => verifyPlan(plan, template)).not.toThrow();
    expect(() => verifyPlan({ ...plan, successorValue: plan.successorValue + 1n }, template)).toThrow(/digest/);
    expect(() => verifyPlan({ ...plan, successor: { ...plan.successor, owner: keyId(11) } }, template)).toThrow(/digest/);
    expect(() => verifyPlan({ ...plan, digest: "00".repeat(32) }, template)).toThrow(/digest/);
    // the wrong key: reserved, burned, never signed
    const { ledger, dir } = tempLedger();
    await expect(executeOwnerMove({ request, template, policy, parent, funding: base, ledger, intentId: "intent-wrong-key", owner: keys[4]! })).rejects.toThrow(/does not hash to the Box owner/);
    expect(ledger.retrieve(keyId(3))!.record.state).toBe("quarantined");
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test("a second spend of the same one-time key is refused by the ledger; bytes are archived before release", async () => {
    const added = chain[9]!;
    const { ledger, dir } = tempLedger();
    const { receipt, grant } = await executeOwnerMove({ request: { action: "delist", box: spentOf(added), targetKeyId: keyId(10) }, template, policy, parent: toParent(added.receipt.txHex), funding: fundingFor(303), ledger, intentId: "intent-once", owner: keys[9]! });
    const archived = ledger.retrieve(grant.keyId)!;
    expect(archived.record.state).toBe("signed");
    expect(toHex(archived.bytes!)).toBe(receipt.txHex);
    accepted(stepOf(receipt, [...added.parents, added.receipt.txHex, feeParent(303)]), 778, "delist", added);
    // the same Box spent again (a retry after the bytes exist): refused at the reservation, secret never opened
    let revealed = 0;
    const spy = new Proxy(keys[9]!, { get: (t, p) => (p === "reveal" ? () => { revealed++; return keys[9]!.reveal(); } : Reflect.get(t, p)) });
    await expect(executeOwnerMove({ request: { action: "delist", box: spentOf(added), targetKeyId: keyId(10) }, template, policy, parent: toParent(added.receipt.txHex), funding: fundingFor(304), ledger, intentId: "intent-once", owner: spy as (typeof keys)[number] })).rejects.toThrow(/already signed/);
    expect(revealed).toBe(0);
    ledger.release(grant);
    expect(ledger.retrieve(grant.keyId)!.record.state).toBe("released");
    expect(() => ledger.reserve(grant.keyId, "intent-again")).toThrow(/already released/);
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});

function tampered(scriptHex: string): string {
  const bytes = fromHex(scriptHex);
  bytes[1000]! ^= 0x01;
  return toHex(bytes);
}
