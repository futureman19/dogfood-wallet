import { describe, expect, test } from "bun:test";
import { concat, fromHex, toHex } from "./bytes";
import {
  ACTION_BYTE, MAX_BOX_VALUE, MOVE_ACTIONS, PlanRejectedError, feeQuoteDecision, planDigest, planMove, quotedFee,
  targetDecision, verifyPlan, type BoxPlan, type MoveRequest, type PlanCode, type WalletPolicy,
} from "./plan";
import { depositState, genesisScript, parseBoxScript, recogniseBox, successorScript, successorState, type BoxState, type TransitionParams } from "./state";
import { FIXTURE_BOX_ID, fixtureHash, loadPinnedTemplate } from "./test-support/fixtures";

// Pure planning: no key is generated and no transaction is built here. A Box "at some state" is made
// from the state tail alone (state.ts), which is all plan.ts is allowed to read.

const template = loadPinnedTemplate();
const POLICY = { network: 0 };
const ZERO32 = "00".repeat(32);
const ZERO20 = "00".repeat(20);
const MANIFEST = fixtureHash("manifest");
const PAYEE = fixtureHash("payee").slice(0, 40);
const O0 = fixtureHash("owner-0");
const K = (n: number | bigint): string => fixtureHash(`owner-${n.toString()}`);

/** A spend request of `box`: the action, its parameters, and the next key of the rotation. */
function out(box: Box, action: MoveRequest["action"], extra: Record<string, unknown> = {}): MoveRequest {
  return { action, box: box.outpoint, targetKeyId: K(box.state.gen + 1n), ...extra } as MoveRequest;
}

function planOf(request: unknown, policy: WalletPolicy = POLICY): BoxPlan {
  const decision = planMove(request as MoveRequest, template, policy);
  if (!decision.ok) throw new PlanRejectedError(decision.code, decision.message);
  return decision.plan;
}

function codeOf(request: unknown, policy: WalletPolicy = POLICY): PlanCode {
  const decision = planMove(request as MoveRequest, template, policy);
  if (decision.ok) throw new Error(`expected a refusal, got a plan for ${decision.plan.action}`);
  return decision.code;
}

/** A Box output at some state: what the wallet sees on chain. */
class Box {
  constructor(readonly state: BoxState, readonly satoshis: bigint, readonly scriptHex: string, readonly txid: string = fixtureHash("box-txid"), readonly vout = 0) {}
  static deposit(ownerKeyId = O0, satoshis = 1000n): Box {
    const state = depositState(ownerKeyId);
    return new Box(state, satoshis, toHex(genesisScript(template, FIXTURE_BOX_ID, state)));
  }
  get outpoint(): MoveRequest["box"] {
    return { txid: this.txid, vout: this.vout, satoshis: this.satoshis, scriptHex: this.scriptHex };
  }
  /** The Box after a transition, built from the state tail alone. */
  after(action: MoveRequest["action"], params: TransitionParams, satoshis = this.satoshis): Box {
    const state = successorState(this.state, action, params);
    return new Box(state, satoshis, toHex(successorScript(this.scriptHex, template, state)), fixtureHash(`tx-gen-${state.gen}`), 2);
  }
}

describe("plan.ts: genesis plans (deposit, import)", () => {
  test("deposit: continuation form from the canonical-zero constructor, genesis method, a plan that re-derives", () => {
    const decision = planMove({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, template, POLICY);
    expect(decision.ok).toBe(true);
    const plan = (decision as { plan: BoxPlan }).plan;
    expect(plan.method).toBe("genesis");
    expect(plan.actionByte).toBe(ACTION_BYTE.deposit);
    expect(plan.actionByte).toBe(0);
    expect(plan.spent).toBeNull();
    expect(plan.successor).toEqual(depositState(O0));
    expect(plan.successor).toEqual({ owner: O0, phase: 0n, sealNo: 0n, gen: 0n, contentRef: ZERO32, price: 0n, sellerHash: ZERO20 });
    expect(plan.successorValue).toBe(1000n);
    expect(plan.payout).toBeNull();
    expect(plan.witness).toBeNull();
    expect(plan.message).toBeNull();
    expect(plan.network).toBe(0);
    expect(plan.boxId).toBe(FIXTURE_BOX_ID);
    // the script is the published code region with this boxId in its slot, followed by the state tail
    const parsed = parseBoxScript(fromHex(plan.successorScriptHex), template);
    expect(parsed.form).toBe("continuation");
    expect(parsed.state).toEqual(depositState(O0));
    expect(recogniseBox(parsed, template).official).toBe(true);
    expect(plan.successorScriptHex.length).toBe(37085 * 2);
    const { digest: genesisDigest, ...genesisBody } = plan;
    expect(plan.digest).toBe(planDigest(genesisBody));
    expect(() => verifyPlan(plan, template)).not.toThrow();
    // pure and deterministic
    expect(planMove({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, template, POLICY)).toEqual({ ok: true, plan });
  });

  test("importGenesis: the QPS2-side genesis of a Classic Box", () => {
    const classic = { boxId: FIXTURE_BOX_ID, contentRef: MANIFEST, sealNo: 3n, phase: 1n };
    const plan = planOf({ action: "importGenesis", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 5000n, classic });
    expect(plan.actionByte).toBe(0x0a);
    expect(plan.method).toBe("genesis");
    expect(plan.successor).toEqual({ owner: O0, phase: 1n, sealNo: 3n, gen: 0n, contentRef: MANIFEST, price: 0n, sellerHash: ZERO20 });
    expect(plan.successorValue).toBe(5000n);
    expect(parseBoxScript(fromHex(plan.successorScriptHex), template).state).toEqual(plan.successor);
    expect(() => verifyPlan(plan, template)).not.toThrow();
    const opened = planOf({ action: "importGenesis", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1n, classic: { ...classic, phase: 2n } });
    expect(opened.successor.phase).toBe(2n);
    // a Classic Box is SEALED or OPENED with sealNo >= 1 and a content reference
    const bad = (patch: Partial<typeof classic>): PlanCode => codeOf({ action: "importGenesis", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1n, classic: { ...classic, ...patch } });
    expect(bad({ phase: 0n })).toBe("ARGUMENT");
    expect(bad({ phase: 3n })).toBe("ARGUMENT");
    expect(bad({ sealNo: 0n })).toBe("ARGUMENT");
    expect(bad({ contentRef: ZERO32 })).toBe("ARGUMENT");
    expect(bad({ boxId: fixtureHash("another-box") })).toBe("ARGUMENT");
  });

  test("genesis refusals: value cap, zero or missing owner, boxId, network, policy arguments", () => {
    const deposit = (patch: Record<string, unknown>): PlanCode => codeOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n, ...patch });
    expect(MAX_BOX_VALUE).toBe(2n ** 31n - 1n);
    expect(planOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: MAX_BOX_VALUE }).successorValue).toBe(MAX_BOX_VALUE);
    expect(deposit({ satoshis: MAX_BOX_VALUE + 1n })).toBe("VALUE_CAP");
    expect(deposit({ satoshis: 2n ** 200n })).toBe("VALUE_CAP");
    expect(deposit({ satoshis: 0n })).toBe("VALUE");
    expect(deposit({ satoshis: -5n })).toBe("VALUE");
    expect(deposit({ satoshis: 1000 })).toBe("ARGUMENT");
    expect(deposit({ satoshis: 1000.5 })).toBe("ARGUMENT");
    expect(deposit({ ownerKeyId: ZERO32 })).toBe("TARGET");
    expect(deposit({ ownerKeyId: "00" })).toBe("TARGET");
    expect(deposit({ ownerKeyId: O0.toUpperCase() })).toBe("TARGET");
    expect(deposit({ ownerKeyId: undefined })).toBe("TARGET");
    expect(deposit({ boxId: "00" })).toBe("ARGUMENT");
    expect(deposit({ boxId: undefined })).toBe("ARGUMENT");
    expect(codeOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 1 })).toBe("NETWORK");
    expect(codeOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 3 })).toBe("ARGUMENT");
    expect(codeOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 0, maxBoxValue: 0n })).toBe("ARGUMENT");
    expect(codeOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 0, maxBoxValue: MAX_BOX_VALUE + 1n })).toBe("ARGUMENT");
    expect(codeOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 0, maxBoxValue: 999n })).toBe("VALUE_CAP");
    expect(planOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 0, maxBoxValue: 1000n }).successorValue).toBe(1000n);
    expect(planOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }, { network: 0 }).digest).toBe(planOf({ action: "deposit", boxId: FIXTURE_BOX_ID, ownerKeyId: O0, satoshis: 1000n }).digest);
    expect(codeOf({})).toBe("ARGUMENT");
    expect(codeOf(null)).toBe("ARGUMENT");
    expect(codeOf({ action: "mint", box: Box.deposit().outpoint, targetKeyId: K(1) })).toBe("ARGUMENT");
  });
});

describe("plan.ts: every launch action plans the successor the contract will write", () => {
  test("deposit -> seal -> transfer -> open -> reseal -> list -> claim -> open -> withdraw -> addValue", () => {
    let box = Box.deposit();
    const steps: [MoveRequest["action"], (plan: BoxPlan, box: Box) => void][] = [
      ["seal", (plan) => {
        expect(plan.method).toBe("move");
        expect(plan.successor).toMatchObject({ owner: K(1), phase: 1n, sealNo: 1n, contentRef: MANIFEST, gen: 1n, price: 0n });
        expect(plan.witness).toEqual({ target: K(1), manifest: MANIFEST, newValue: 1000n, amount: 0n, payHash160: ZERO20 });
        expect(plan.payout).toBeNull();
      }],
      ["transfer", (plan) => {
        expect(plan.successor).toMatchObject({ owner: K(2), phase: 1n, sealNo: 1n, contentRef: MANIFEST, gen: 2n });
        expect(plan.witness).toEqual({ target: K(2), manifest: ZERO32, newValue: 1000n, amount: 0n, payHash160: ZERO20 });
      }],
      ["open", (plan) => { expect(plan.successor).toMatchObject({ owner: K(3), phase: 2n, sealNo: 1n, gen: 3n }); }],
      ["reseal", (plan) => {
        expect(plan.successor).toMatchObject({ owner: K(4), phase: 1n, sealNo: 2n, contentRef: fixtureHash("manifest-2"), gen: 4n });
        expect(plan.witness!.manifest).toBe(fixtureHash("manifest-2"));
      }],
      ["list", (plan) => {
        expect(plan.successor).toMatchObject({ owner: K(5), phase: 1n, sealNo: 2n, price: 700n, sellerHash: PAYEE, gen: 5n });
        expect(plan.witness).toEqual({ target: K(5), manifest: ZERO32, newValue: 1000n, amount: 700n, payHash160: PAYEE });
        expect(plan.payout).toBeNull();
        expect(plan.params).toEqual({ manifestHash: ZERO32, amount: 700n, payHash160: PAYEE });
      }],
      ["claim", (plan) => {
        expect(plan.method).toBe("claim");
        expect(plan.witness).toBeNull();
        expect(plan.payout).toEqual({ satoshis: 700n, hash160: PAYEE });
        expect(plan.successor).toMatchObject({ owner: K(6), phase: 1n, sealNo: 2n, price: 0n, sellerHash: ZERO20, gen: 6n });
        expect(plan.successorValue).toBe(1000n);
      }],
      ["open", (plan) => { expect(plan.successor).toMatchObject({ owner: K(7), phase: 2n, gen: 7n }); }],
      ["withdraw", (plan) => {
        expect(plan.successorValue).toBe(400n);
        expect(plan.payout).toEqual({ satoshis: 600n, hash160: PAYEE });
        expect(plan.successor).toMatchObject({ owner: K(8), phase: 2n, gen: 8n });
        expect(plan.witness).toEqual({ target: K(8), manifest: ZERO32, newValue: 400n, amount: 600n, payHash160: PAYEE });
      }],
      ["addValue", (plan) => {
        expect(plan.successorValue).toBe(1400n);
        expect(plan.payout).toBeNull();
        expect(plan.successor).toMatchObject({ owner: K(9), phase: 2n, gen: 9n });
        expect(plan.witness).toEqual({ target: K(9), manifest: ZERO32, newValue: 1400n, amount: 1000n, payHash160: ZERO20 });
      }],
    ];
    const extras: Record<string, Record<string, unknown>> = {
      seal: { manifestHash: MANIFEST }, reseal: { manifestHash: fixtureHash("manifest-2") }, list: { amount: 700n, payHash160: PAYEE },
      withdraw: { amount: 600n, payHash160: PAYEE }, addValue: { amount: 1000n },
    };
    const values: Record<string, bigint> = { withdraw: 400n, addValue: 1400n };
    for (const [action, check] of steps) {
      const request = out(box, action, extras[action]);
      const plan = planOf(request);
      expect(plan.action).toBe(action);
      expect(plan.actionByte).toBe(ACTION_BYTE[action]);
      expect(plan.spent).toEqual({ txid: box.txid, vout: box.vout, satoshis: box.satoshis, scriptHex: box.scriptHex, state: box.state });
      // the Lamport message binds the SPENT generation, the action byte and the target key id
      expect(plan.message).toEqual({ network: 0, boxId: FIXTURE_BOX_ID, gen: box.state.gen, action: ACTION_BYTE[action], role: 0, target: K(box.state.gen + 1n) });
      // the successor script is the spent code region followed by the new state tail
      expect(plan.successorScriptHex).toBe(toHex(successorScript(box.scriptHex, template, plan.successor)));
      expect(plan.successor.gen).toBe(box.state.gen + 1n);
      const { digest, ...body } = plan;
      expect(planDigest(body)).toBe(plan.digest);
      void digest;
      expect(() => verifyPlan(plan, template)).not.toThrow();
      check(plan, box);
      box = box.after(action, { target: plan.successor.owner, manifest: extras[action]?.manifestHash as string | undefined, amount: extras[action]?.amount as bigint | undefined, payHash160: extras[action]?.payHash160 as string | undefined }, values[action] ?? box.satoshis);
    }
    expect(box.state.gen).toBe(9n);
    expect(MOVE_ACTIONS).toEqual(["seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist"]);
    // delist: a listed Box goes back to price 0 in either phase
    const listed = Box.deposit().after("seal", { target: K(1), manifest: MANIFEST }).after("list", { target: K(2), amount: 700n, payHash160: PAYEE });
    const delist = planOf(out(listed, "delist"));
    expect(delist.successor).toMatchObject({ owner: K(3), price: 0n, sellerHash: ZERO20, phase: 1n, gen: 3n });
    expect(delist.witness).toEqual({ target: K(3), manifest: ZERO32, newValue: 1000n, amount: 0n, payHash160: ZERO20 });
    expect(() => verifyPlan(delist, template)).not.toThrow();
  });

  test("withdraw only while OPENED, with 1 <= R <= V - 1 and an exit hash160", () => {
    const packed = Box.deposit();
    const sealed = packed.after("seal", { target: K(1), manifest: MANIFEST });
    const opened = sealed.after("open", { target: K(2) });
    const withdraw = (box: Box, extra: Record<string, unknown> = {}): PlanCode => codeOf(out(box, "withdraw", { amount: 600n, payHash160: PAYEE, ...extra }));
    expect(withdraw(packed)).toBe("PHASE");
    expect(withdraw(sealed)).toBe("PHASE");
    expect(planOf(out(opened, "withdraw", { amount: 999n, payHash160: PAYEE })).successorValue).toBe(1n);
    expect(withdraw(opened, { amount: 0n })).toBe("AMOUNT");
    expect(withdraw(opened, { amount: 1000n })).toBe("AMOUNT");
    expect(withdraw(opened, { amount: 1001n })).toBe("AMOUNT");
    expect(withdraw(opened, { amount: -1n })).toBe("AMOUNT");
    expect(withdraw(opened, { amount: undefined })).toBe("AMOUNT");
    expect(withdraw(opened, { payHash160: ZERO20 })).toBe("PAYEE");
    expect(withdraw(opened, { payHash160: "00" })).toBe("PAYEE");
    expect(withdraw(opened, { payHash160: undefined })).toBe("PAYEE");
  });

  test("phase rules, amounts, manifest and payee of the other actions", () => {
    const packed = Box.deposit();
    const sealed = packed.after("seal", { target: K(1), manifest: MANIFEST });
    const opened = sealed.after("open", { target: K(2) });
    const listed = sealed.after("list", { target: K(2), amount: 700n, payHash160: PAYEE });
    expect(codeOf(out(sealed, "seal", { manifestHash: MANIFEST }))).toBe("PHASE");
    expect(codeOf(out(opened, "seal", { manifestHash: MANIFEST }))).toBe("PHASE");
    expect(codeOf(out(packed, "seal", {}))).toBe("MANIFEST");
    expect(codeOf(out(packed, "seal", { manifestHash: ZERO32 }))).toBe("MANIFEST");
    expect(codeOf(out(packed, "seal", { manifestHash: "00" }))).toBe("MANIFEST");
    expect(codeOf(out(packed, "transfer"))).toBe("PHASE");
    expect(codeOf(out(opened, "open"))).toBe("PHASE");
    expect(codeOf(out(sealed, "reseal", { manifestHash: MANIFEST }))).toBe("PHASE");
    expect(codeOf(out(opened, "reseal", {}))).toBe("MANIFEST");
    expect(codeOf(out(packed, "list", { amount: 1n, payHash160: PAYEE }))).toBe("PHASE");
    expect(codeOf(out(sealed, "list", { amount: 0n, payHash160: PAYEE }))).toBe("AMOUNT");
    expect(codeOf(out(sealed, "list", { amount: 1n }))).toBe("PAYEE");
    expect(codeOf(out(packed, "delist"))).toBe("PHASE");
    expect(codeOf(out(sealed, "claim"))).toBe("UNLISTED");
    expect(codeOf(out(packed, "claim"))).toBe("PHASE");
    expect(codeOf(out(sealed, "addValue", { amount: 0n }))).toBe("AMOUNT");
    expect(codeOf(out(sealed, "addValue", {}))).toBe("AMOUNT");
    // addValue is allowed in every phase
    for (const box of [packed, sealed, opened, listed]) expect(planOf(out(box, "addValue", { amount: 1n })).successorValue).toBe(1001n);
  });

  test("the key-rotation rule: target32 is non-zero and never the current owner, for claim too", () => {
    expect(targetDecision(K(9), O0)).toEqual({ ok: true, plan: K(9) });
    expect(targetDecision(ZERO32, O0)).toMatchObject({ ok: false, code: "TARGET" });
    expect(targetDecision(O0, O0)).toMatchObject({ ok: false, code: "TARGET", message: "REJECTED: target32 equals the current owner key; every Box transaction rotates the key" });
    expect(targetDecision("00", O0)).toMatchObject({ ok: false, code: "TARGET" });
    expect(targetDecision(undefined, O0)).toMatchObject({ ok: false, code: "TARGET" });
    expect(targetDecision(O0.toUpperCase(), O0)).toMatchObject({ ok: false, code: "TARGET" });
    // every action that spends a Box, claim included: the current owner's key is refused, a fresh key plans
    const packed = Box.deposit();
    const sealed = packed.after("seal", { target: K(1), manifest: MANIFEST });
    const opened = sealed.after("open", { target: K(2) });
    const listed = sealed.after("list", { target: K(2), amount: 700n, payHash160: PAYEE });
    const sources: Record<string, Box> = { seal: packed, transfer: sealed, open: sealed, reseal: opened, addValue: sealed, list: sealed, delist: listed, withdraw: opened, claim: listed };
    const extras: Record<string, Record<string, unknown>> = { seal: { manifestHash: MANIFEST }, reseal: { manifestHash: MANIFEST }, list: { amount: 1n, payHash160: PAYEE }, withdraw: { amount: 1n, payHash160: PAYEE }, addValue: { amount: 1n } };
    const all: MoveRequest["action"][] = [...MOVE_ACTIONS, "claim"];
    for (const action of all) {
      const box = sources[action]!;
      expect(codeOf({ ...out(box, action, extras[action]), targetKeyId: box.state.owner })).toBe("TARGET");
      expect(codeOf({ ...out(box, action, extras[action]), targetKeyId: ZERO32 })).toBe("TARGET");
      expect(planOf(out(box, action, extras[action])).action).toBe(action);
    }
  });

  test("the Box value limit: at most 2^31-1 sats on the spent Box and on the successor", () => {
    const sealed = Box.deposit().after("seal", { target: K(1), manifest: MANIFEST });
    const big = Box.deposit(O0, MAX_BOX_VALUE).after("seal", { target: K(1), manifest: MANIFEST });
    expect(planOf(out(big, "transfer")).successorValue).toBe(MAX_BOX_VALUE);
    expect(codeOf(out(big, "addValue", { amount: 1n }))).toBe("VALUE_CAP");
    expect(codeOf(out(big, "addValue", { amount: 1n }), { network: 0, maxBoxValue: MAX_BOX_VALUE })).toBe("VALUE_CAP");
    const openedBig = big.after("open", { target: K(2) });
    expect(planOf(out(openedBig, "withdraw", { amount: 1n, payHash160: PAYEE })).successorValue).toBe(MAX_BOX_VALUE - 1n);
    const tooBig = Box.deposit(O0, MAX_BOX_VALUE + 1n).after("seal", { target: K(1), manifest: MANIFEST });
    expect(codeOf(out(tooBig, "transfer"))).toBe("VALUE_CAP");
    expect(codeOf(out(tooBig, "addValue", { amount: 1n }))).toBe("VALUE_CAP");
    const zero = Box.deposit(O0, 0n).after("seal", { target: K(1), manifest: MANIFEST });
    expect(codeOf(out(zero, "transfer"))).toBe("VALUE");
    expect(codeOf(out(zero, "transfer"), { network: 0, maxBoxValue: MAX_BOX_VALUE })).toBe("VALUE");
    // a tighter wallet policy applies to the spent value and to the successor alike
    expect(planOf(out(sealed, "transfer"), { network: 0, maxBoxValue: 1000n }).successorValue).toBe(1000n);
    expect(codeOf(out(sealed, "transfer"), { network: 0, maxBoxValue: 999n })).toBe("VALUE_CAP");
    expect(codeOf(out(sealed, "addValue", { amount: 1n }), { network: 0, maxBoxValue: 1000n })).toBe("VALUE_CAP");
    // the value read from the outpoint must be an integer
    const asNumber = { ...out(sealed, "transfer"), box: { ...sealed.outpoint, satoshis: 1000 } };
    expect(codeOf(asNumber)).toBe("ARGUMENT");
  });

  test("fail closed on anything that is not an official Box of this collection on this network", () => {
    const box = Box.deposit();
    const request = out(box, "seal", { manifestHash: MANIFEST });
    const patch = (what: (r: Record<string, any>) => void): PlanCode => { const r = { ...request, box: { ...request.box } } as Record<string, any>; what(r); return codeOf(r); };
    expect(patch((r) => { r.box.txid = "00"; })).toBe("ARGUMENT");
    expect(patch((r) => { r.box.txid = undefined; })).toBe("ARGUMENT");
    expect(patch((r) => { r.box.txid = r.box.txid.toUpperCase(); })).toBe("ARGUMENT");
    expect(patch((r) => { r.box.vout = -1; })).toBe("ARGUMENT");
    expect(patch((r) => { r.box.vout = 0.5; })).toBe("ARGUMENT");
    expect(patch((r) => { r.box.vout = undefined; })).toBe("ARGUMENT");
    expect(patch((r) => { r.box = undefined; })).toBe("ARGUMENT");
    expect(patch((r) => { r.box.scriptHex = "zz"; })).toBe("SCRIPT");
    expect(patch((r) => { r.box.scriptHex = undefined; })).toBe("SCRIPT");
    expect(patch((r) => { r.box.scriptHex = ""; })).toBe("SCRIPT");
    expect(patch((r) => { r.box.scriptHex = toHex(concat(fromHex("76a914"), fromHex(PAYEE), fromHex("88ac"))); })).toBe("SCRIPT");
    expect(patch((r) => { r.box.scriptHex = request.box.scriptHex + "00"; })).toBe("SCRIPT");
    expect(patch((r) => { r.box.scriptHex = request.box.scriptHex.slice(0, -2); })).toBe("SCRIPT");
    // another collection's identity in the code region: a QPS2 script, but not this one
    const other = Box.deposit();
    const flip = (offset: number): string => { const script = fromHex(other.scriptHex); script[offset]! ^= 0x01; return toHex(script); };
    // the boxId slot is MASKED in the template hash: another boxId is another official Box of this collection
    const reidentified = { ...request, box: { ...request.box, scriptHex: flip(template.offsets.boxId) } };
    expect(reidentified.box.scriptHex).not.toBe(request.box.scriptHex);
    expect(planOf(reidentified).boxId).not.toBe(FIXTURE_BOX_ID);
    expect(parseBoxScript(fromHex(reidentified.box.scriptHex), template).identity.boxId).toBe(planOf(reidentified).boxId);
    expect(patch((r) => { r.box.scriptHex = flip(template.offsets.issuerId); })).toBe("UNOFFICIAL");
    expect(patch((r) => { r.box.scriptHex = flip(template.offsets.collectionId); })).toBe("UNOFFICIAL");
    // every genesis-state literal of the constructor must be the canonical zero: an owner (or any other
    // state) compiled into the code region is the research builder's shape, not the release shape
    for (const name of ["owner", "phase", "sealNo", "gen", "contentRef", "price", "sellerHash"] as const) {
      expect(patch((r) => { r.box.scriptHex = flip(template.offsets[name]); })).toBe("UNOFFICIAL");
    }
    // the current owner is STATE, read from the tail: another owner there is simply another owner
    const tailOwnerAt = template.codeRegion.length + 2; // 00 (not genesis) | push32 | owner bytes
    expect(toHex(fromHex(request.box.scriptHex).subarray(tailOwnerAt, tailOwnerAt + 32))).toBe(O0);
    const reowned = { ...request, box: { ...request.box, scriptHex: flip(tailOwnerAt) } };
    const reownedPlan = planOf(reowned);
    expect(reownedPlan.spent!.state.owner).not.toBe(O0);
    expect(reownedPlan.spent!.state.owner).toBe(toHex(fromHex(reowned.box.scriptHex).subarray(tailOwnerAt, tailOwnerAt + 32)));
    expect(reownedPlan.successor.owner).toBe(K(1));
    expect(codeOf({ ...reowned, targetKeyId: reownedPlan.spent!.state.owner })).toBe("TARGET");
    expect(codeOf(request, { network: 1 })).toBe("NETWORK");
    expect(codeOf(request, { network: 2 })).toBe("NETWORK");
  });

  test("the spent outpoint's satoshis and the spent generation are the wallet's responsibility: plan refuses the impossible", () => {
    const sealed = Box.deposit().after("seal", { target: K(1), manifest: MANIFEST });
    // generation overflow is refused before anything is built; the generation is read from the script
    // (gen is a signed 64-bit contract property: 2^63-1 is the last representable generation)
    const TOP = 0x7fffffffffffffffn;
    const penultimate = new Box({ ...sealed.state, gen: TOP - 1n }, 1000n, toHex(successorScript(sealed.scriptHex, template, { ...sealed.state, gen: TOP - 1n })));
    const last = penultimate.after("transfer", { target: K(2) });
    expect(last.state.gen).toBe(TOP);
    expect(parseBoxScript(fromHex(last.scriptHex), template).state.gen).toBe(TOP);
    expect(codeOf(out(last, "transfer"))).toBe("GEN");
    expect(codeOf(out(last, "addValue", { amount: 1n }))).toBe("GEN");
    expect(() => new Box({ ...sealed.state, gen: TOP + 1n }, 1000n, sealed.scriptHex).after("transfer", { target: K(2) })).toThrow(/63-bit/);
    // plan is deterministic for the same inputs
    expect(planOf(out(sealed, "transfer")).digest).toBe(planOf(out(sealed, "transfer")).digest);
    expect(planOf(out(sealed, "transfer")).digest).not.toBe(planOf({ ...out(sealed, "transfer"), targetKeyId: K(5) }).digest);
    expect(new PlanRejectedError("TARGET", "nope").message).toBe("REJECTED: nope");
    expect(new PlanRejectedError("TARGET", "nope").code).toBe("TARGET");
  });
});

describe("plan.ts: nothing is signed unless the plan is complete", () => {
  const sealed = Box.deposit().after("seal", { target: K(1), manifest: MANIFEST });
  const plan = planOf(out(sealed, "transfer"));

  test("verifyPlan re-derives the plan and refuses every alteration", () => {
    expect(() => verifyPlan(plan, template)).not.toThrow();
    const alterations: [string, (p: Record<string, any>) => void][] = [
      ["successor owner", (p) => { p.successor.owner = K(8); }],
      ["successor generation", (p) => { p.successor.gen = 5n; }],
      ["successor phase", (p) => { p.successor.phase = 2n; }],
      ["successor value", (p) => { p.successorValue = 1n; }],
      ["successor script", (p) => { p.successorScriptHex = p.successorScriptHex + "00"; }],
      ["spent script", (p) => { p.spent.scriptHex = p.spent.scriptHex.slice(0, -2); }],
      ["spent outpoint", (p) => { p.spent.vout = 3; }],
      ["payout", (p) => { p.payout = { satoshis: 1n, hash160: PAYEE }; }],
      ["witness", (p) => { p.witness.newValue = 1n; }],
      ["message", (p) => { p.message.gen = 0n; }],
      ["message target", (p) => { p.message.target = K(8); }],
      ["action byte", (p) => { p.actionByte = 3; }],
      ["method", (p) => { p.method = "claim"; }],
      ["box id", (p) => { p.boxId = fixtureHash("box-2"); }],
      ["network", (p) => { p.network = 1; }],
      ["version", (p) => { p.version = 2; }],
      ["digest", (p) => { p.digest = ZERO32; }],
      ["missing", (p) => { delete p.witness; }],
    ];
    for (const [name, alter] of alterations) {
      const copy = structuredClone(plan) as unknown as Record<string, any>;
      // an altered copy of the plan
      const restored = copy as BoxPlan;
      expect(() => verifyPlan(restored, template)).not.toThrow();
      alter(restored as unknown as Record<string, any>);
      expect(() => verifyPlan(restored, template)).toThrow(/digest mismatch|does not re-derive|generation mismatch|action byte mismatch/);
      void name;
    }
  });

  test("a fee quote is required before any signing: a rate in sats per byte and the approved cap", () => {
    const good = { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n };
    expect(feeQuoteDecision(good)).toEqual({ ok: true, plan: good });
    expect(feeQuoteDecision({ rate: { sats: 2n, bytes: 100n }, maxFeeSats: 0n })).toMatchObject({ ok: true });
    expect(feeQuoteDecision(undefined)).toMatchObject({ ok: false, code: "FEE_QUOTE", message: "REJECTED: a miner-fee quote (rate sats per byte, and the approved cap) is required before anything is signed" });
    expect(feeQuoteDecision(null)).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({})).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: 1, bytes: 200n }, maxFeeSats: 1n })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: 1n, bytes: 0n }, maxFeeSats: 1n })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: -1n, bytes: 200n }, maxFeeSats: 1n })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: 1n }, maxFeeSats: 1n })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: 1n, bytes: 200n } })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: 1n, bytes: 200n }, maxFeeSats: -1n })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    expect(feeQuoteDecision({ rate: { sats: 1n, bytes: 200n }, maxFeeSats: 1000 })).toMatchObject({ ok: false, code: "FEE_QUOTE" });
    // the fee of a transaction, rounded up: ceil(bytes x sats / bytes)
    expect(quotedFee(100_000, good)).toBe(500n);
    expect(quotedFee(100_001, good)).toBe(501n);
    expect(quotedFee(1, good)).toBe(1n);
    expect(quotedFee(0, good)).toBe(0n);
    expect(quotedFee(100_000, { rate: { sats: 0n, bytes: 1n }, maxFeeSats: 0n })).toBe(0n);
    expect(quotedFee(300, { rate: { sats: 1n, bytes: 3n }, maxFeeSats: 1n })).toBe(100n);
    expect(quotedFee(301, { rate: { sats: 2n, bytes: 3n }, maxFeeSats: 1n })).toBe(201n);
  });
});
