import { describe, expect, test } from "bun:test";
import { buildContractClass, bsv } from "scryptlib";
import { fromHex, toHex, writeLe } from "./bytes";
import { ZERO20, ZERO32 } from "./bytes";
import {
  codeRegionFor, depositState, genesisScript, importState, loadTemplate, maskedTemplateHashOf, parseBoxScript,
  recogniseBox, serialiseStateTail, successorScript, successorState, type BoxState, type BoxTemplate,
} from "./state";
import { ARTIFACT_MD5, CODE_REGION_BYTES, FIXTURE_IDENTITY, MASKED_TEMPLATE_HASH, artifactText, fixtureHash, fixturePin, loadPinnedTemplate, testKey } from "./test-support/fixtures";

// scryptlib is the reference the contract was compiled with; every byte the wallet writes for a Box
// output is compared to what scryptlib itself serialises for the same state.
const S = { buildContractClass, bsv } as unknown as { buildContractClass: (artifact: unknown) => any; bsv: any };

function reference(template: BoxTemplate, firstOwner = ZERO32): { deploy: string; continuation: (state: BoxState) => string; newScript: (hex: string, state: BoxState) => string } {
  const C = S.buildContractClass(JSON.parse(artifactText()));
  const id = template.identity;
  const zero = { owner: ZERO32, phase: 0n, sealNo: 0n, gen: 0n, contentRef: ZERO32, price: 0n, sellerHash: ZERO20 };
  const deploy = new C(id.network, id.issuerId, id.collectionId, id.boxId, firstOwner, zero.phase, zero.sealNo, zero.gen, zero.contentRef, zero.price, zero.sellerHash).lockingScript.toHex();
  return { deploy, continuation: (state) => C.fromHex(deploy).getNewStateScript({ ...state }).toHex(), newScript: (hex, state) => C.fromHex(hex).getNewStateScript({ ...state }).toHex() };
}

const RICH: BoxState = {
  owner: "ab".repeat(32), phase: 2n, sealNo: 7n, gen: 4294967296n, contentRef: "cd".repeat(32), price: 2147483648n, sellerHash: "ef".repeat(20),
};

describe("pinned template", () => {
  test("artifact md5, identity offsets and masked template hash are the published ones", () => {
    const template = loadPinnedTemplate();
    expect(template.artifactMd5).toBe(ARTIFACT_MD5);
    expect(template.maskedTemplateHash).toBe(MASKED_TEMPLATE_HASH);
    expect(template.codeRegion.length).toBe(CODE_REGION_BYTES);
    expect(template.codeRegion[template.codeRegion.length - 1]).toBe(0x6a);
    // vault/qps2/template.js: network 117 (OP_0), issuerId 119, collectionId 152, boxId 185; genesis literals 218..307
    expect(template.offsets).toEqual({ network: 117, issuerId: 119, collectionId: 152, boxId: 185, owner: 218, phase: 250, sealNo: 251, gen: 252, contentRef: 254, price: 286, sellerHash: 288 });
    expect(template.identity).toEqual({ ...FIXTURE_IDENTITY, boxId: template.identity.boxId });
    expect(template.identity.boxId).toBe(ZERO32);
    expect(fixtureHash("boxsv42-g2-slice2b-issuer")).toBe(FIXTURE_IDENTITY.issuerId);
    expect(fixtureHash("boxsv42-g2-slice2b-collection")).toBe(FIXTURE_IDENTITY.collectionId);
    // the identity the harness compiled its own vectors with is the same collection, another boxId slot
    expect(loadTemplate(artifactText(), { ...fixturePin(), maskedTemplateHash: MASKED_TEMPLATE_HASH }).maskedTemplateHash).toBe(MASKED_TEMPLATE_HASH);
  });

  test("the code region the wallet renders is scryptlib's codePart, byte for byte", () => {
    const template = loadPinnedTemplate();
    const ref = reference(template);
    expect(toHex(template.codeRegion)).toBe(ref.deploy.slice(0, CODE_REGION_BYTES * 2));
    expect(fromHex(ref.deploy).length).toBe(37012);
    // the deploy form carries the first owner's key ID in its code region; the canonical-zero one differs only there
    const deploy = fromHex(reference(template, testKey("deploy-owner").keyId).deploy);
    const differing: number[] = [];
    for (let i = 0; i < CODE_REGION_BYTES; i++) if (deploy[i] !== template.codeRegion[i]) differing.push(i);
    expect(differing.length).toBeGreaterThan(0);
    expect(differing.every((i) => i >= template.offsets.owner && i < template.offsets.owner + 32)).toBe(true);
  });

  test("a modified artifact or a wrong pin is refused", () => {
    const text = artifactText();
    expect(() => loadTemplate(text.replace("Qps2Box", "OtherBox"), fixturePin())).toThrow(/md5 .* is not the pinned/);
    expect(() => loadTemplate(text, { ...fixturePin(), maskedTemplateHash: "00".repeat(32) })).toThrow(/masked template hash/);
    expect(() => loadTemplate(text + "\n", fixturePin())).toThrow(/md5/);
    expect(() => loadTemplate(text, { ...fixturePin(), artifactMd5: "not-a-md5" })).toThrow(/pin/);
  });

  test("another boxId of the collection keeps the masked hash; another collection does not", () => {
    const template = loadPinnedTemplate();
    const other = codeRegionFor(template, "11".repeat(32));
    expect(toHex(maskedTemplateHashOf(other, template.offsets))).toBe(MASKED_TEMPLATE_HASH);
    const tampered = new Uint8Array(template.codeRegion);
    tampered[template.offsets.issuerId] ^= 1;
    expect(toHex(maskedTemplateHashOf(tampered, template.offsets))).not.toBe(MASKED_TEMPLATE_HASH);
    const slotOnly = codeRegionFor(template, "11".repeat(32));
    slotOnly[template.offsets.boxId + 3] ^= 0x80;
    expect(toHex(maskedTemplateHashOf(slotOnly, template.offsets))).toBe(MASKED_TEMPLATE_HASH);
    const codeByte = new Uint8Array(template.codeRegion);
    codeByte[template.offsets.boxId + 33] ^= 0x80;
    expect(toHex(maskedTemplateHashOf(codeByte, template.offsets))).not.toBe(MASKED_TEMPLATE_HASH);
    expect(() => codeRegionFor(template, "ab")).toThrow(/32 bytes/);
  });
});

describe("state tail serialisation", () => {
  test("matches scryptlib Stateful.buildState for every shape the compiler emits", () => {
    const template = loadPinnedTemplate();
    const ref = reference(template);
    const owner = testKey("tail-owner").keyId;
    const states: BoxState[] = [
      depositState(owner),
      { owner, phase: 1n, sealNo: 1n, gen: 1n, contentRef: "01".repeat(32), price: 0n, sellerHash: ZERO20 },
      { owner, phase: 2n, sealNo: 1n, gen: 127n, contentRef: "01".repeat(32), price: 0n, sellerHash: ZERO20 },
      { owner, phase: 2n, sealNo: 2n, gen: 128n, contentRef: "01".repeat(32), price: 0n, sellerHash: ZERO20 },
      { owner, phase: 2n, sealNo: 2n, gen: 255n, contentRef: "01".repeat(32), price: 0n, sellerHash: ZERO20 },
      { owner, phase: 2n, sealNo: 2n, gen: 256n, contentRef: "01".repeat(32), price: 0n, sellerHash: ZERO20 },
      { owner, phase: 1n, sealNo: 3n, gen: 65535n, contentRef: "01".repeat(32), price: 700n, sellerHash: "99".repeat(20) },
      RICH,
      { ...RICH, gen: 0x7fffffffffffffffn, price: 0x7fffffffffffffffn },
    ];
    for (const state of states) {
      const mine = toHex(serialiseStateTail(state));
      const theirs = ref.continuation(state).slice(CODE_REGION_BYTES * 2);
      expect(mine).toBe(theirs);
      const back = parseBoxScript(fromHex(ref.continuation(state)), template).state;
      expect({ ...back, phase: back.phase, gen: back.gen }).toEqual(state);
    }
    // the published sizes: continuation lock 37,093 B, 37,094 B while price > 0 (the harness's listed Box: gen 10, price 700)
    expect(fromHex(ref.continuation(states[1]!)).length).toBe(37093);
    expect(fromHex(ref.continuation(states[6]!)).length).toBe(37096); // gen 65535 and price 700 need 4 and 3 bytes
    const listed: BoxState = { owner, phase: 1n, sealNo: 1n, gen: 10n, contentRef: "01".repeat(32), price: 700n, sellerHash: "99".repeat(20) };
    expect(fromHex(ref.continuation(listed)).length).toBe(37094);
    expect(fromHex(ref.continuation(depositState(owner))).length).toBe(37093);
    expect(CODE_REGION_BYTES + serialiseStateTail(depositState(owner)).length).toBe(37093);
  });

  test("rejects malformed state", () => {
    const owner = testKey("tail-owner-2").keyId;
    const good = depositState(owner);
    expect(() => serialiseStateTail({ ...good, phase: 3n })).toThrow(/unknown phase/);
    expect(() => serialiseStateTail({ ...good, owner: "ab" })).toThrow(/owner/);
    expect(() => serialiseStateTail({ ...good, price: 5n })).toThrow(/sellerHash/);
    expect(() => serialiseStateTail({ ...good, price: -1n })).toThrow(/63-bit/);
    expect(() => serialiseStateTail({ ...good, gen: 0x8000000000000000n })).toThrow(/63-bit/);
    expect(() => serialiseStateTail({ ...good, phase: 1n })).toThrow(/sealNo/);
    expect(() => depositState(ZERO32)).toThrow(/non-zero/);
  });
});

describe("genesis and successor scripts", () => {
  test("deposit and import genesis equal scryptlib's canonical-zero continuation form", () => {
    const template = loadPinnedTemplate();
    const ref = reference(template);
    const owner = testKey("genesis-owner").keyId;
    expect(toHex(genesisScript(template, template.identity.boxId, depositState(owner)))).toBe(ref.continuation(depositState(owner)));
    const classic = { boxId: template.identity.boxId, contentRef: "23".repeat(32), sealNo: 3n, phase: 1n };
    const imported = importState(template, classic, owner);
    expect(toHex(genesisScript(template, template.identity.boxId, imported))).toBe(ref.continuation(imported));
    // a Box of the same collection with another boxId: only the slot differs, official as well
    const other = "71".repeat(32);
    const script = genesisScript(template, other, depositState(owner));
    const parsed = parseBoxScript(script, template);
    expect(parsed.identity.boxId).toBe(other);
    expect(recogniseBox(parsed, template)).toEqual({ official: true, reasons: [] });
    expect(() => genesisScript(template, other, { ...depositState(owner), gen: 1n })).toThrow(/gen 0/);
  });

  test("import builder refusals (B1-B3)", () => {
    const template = loadPinnedTemplate();
    const owner = testKey("genesis-owner").keyId;
    const good = { boxId: template.identity.boxId, contentRef: "23".repeat(32), sealNo: 3n, phase: 1n };
    expect(() => importState(template, { ...good, boxId: "44".repeat(32) }, owner)).toThrow(/boxId does not match/);
    expect(() => importState(template, { ...good, phase: 0n }, owner)).toThrow(/SEALED \(or OPENED\)/);
    expect(() => importState(template, { ...good, sealNo: 0n, contentRef: ZERO32 }, owner)).toThrow(/sealNo >= 1/);
    expect(() => importState(template, good, ZERO32)).toThrow(/non-zero/);
  });

  test("successors are built from the spent script's code region and equal scryptlib's", () => {
    const template = loadPinnedTemplate();
    const ref = reference(template);
    const a0 = testKey("A0").keyId, a1 = testKey("A1").keyId, b0 = testKey("B0").keyId;
    const manifest = "5e".repeat(32);
    const deposit = toHex(genesisScript(template, template.identity.boxId, depositState(a0)));
    const sealed = successorState(parseBoxScript(fromHex(deposit), template).state, "seal", { target: a1, manifest });
    const sealedScript = toHex(successorScript(deposit, template, sealed));
    expect(sealedScript).toBe(ref.newScript(deposit, sealed));
    const transferred = successorState(sealed, "transfer", { target: b0 });
    expect(toHex(successorScript(sealedScript, template, transferred))).toBe(ref.newScript(sealedScript, transferred));
    // the code region is carried over untouched
    expect(toHex(parseBoxScript(fromHex(sealedScript), template).codeRegion)).toBe(toHex(template.codeRegion));
    expect(successorScript(deposit, template, sealed).subarray(0, CODE_REGION_BYTES).every((b, i) => b === template.codeRegion[i])).toBe(true);
  });

  test("successorState mirrors the contract's writes", () => {
    const template = loadPinnedTemplate();
    const a = testKey("S0").keyId, t = testKey("S1").keyId;
    const manifest = "5e".repeat(32), manifest2 = "d5".repeat(32);
    let state = parseBoxScript(genesisScript(template, template.identity.boxId, depositState(a)), template).state;
    const step = (action: Parameters<typeof successorState>[1], params: Parameters<typeof successorState>[2]) => { state = successorState(state, action, params); return state; };
    expect(step("seal", { target: t, manifest })).toMatchObject({ owner: t, phase: 1n, sealNo: 1n, gen: 1n, contentRef: manifest });
    expect(step("open", { target: a })).toMatchObject({ phase: 2n, gen: 2n, contentRef: manifest });
    expect(step("reseal", { target: t, manifest: manifest2 })).toMatchObject({ phase: 1n, sealNo: 2n, gen: 3n, contentRef: manifest2 });
    expect(step("list", { target: a, amount: 700n, payHash160: "99".repeat(20) })).toMatchObject({ price: 700n, sellerHash: "99".repeat(20), gen: 4n, phase: 1n, sealNo: 2n });
    expect(step("claim", { target: t })).toMatchObject({ owner: t, price: 0n, sellerHash: ZERO20, gen: 5n, phase: 1n });
    expect(step("delist", { target: a })).toMatchObject({ price: 0n, sellerHash: ZERO20, gen: 6n });
    expect(step("withdraw", { target: t })).toMatchObject({ gen: 7n, phase: 1n });
    expect(step("addValue", { target: a })).toMatchObject({ gen: 8n });
    expect(() => successorState({ ...state, gen: 0xffffffffffffffffn }, "transfer", { target: t })).toThrow(/overflow/);
  });

  test("D22: every non-list move clears the listing and the new owner can relist", () => {
    const template = loadPinnedTemplate();
    const a = testKey("D22-A").keyId, t = testKey("D22-T").keyId;
    const manifest = "5e".repeat(32), manifest2 = "d5".repeat(32);
    const deposit = parseBoxScript(genesisScript(template, template.identity.boxId, depositState(a)), template).state;
    const sealed = successorState(deposit, "seal", { target: a, manifest });
    const listed = successorState(sealed, "list", { target: t, amount: 700n, payHash160: "99".repeat(20) });
    const actions = ["seal", "transfer", "open", "withdraw", "reseal", "addValue", "delist", "claim"] as const;
    for (const action of actions) {
      expect(successorState(listed, action, { target: a, manifest: manifest2 })).toMatchObject({ price: 0n, sellerHash: ZERO20 });
    }
    const moved = successorState(listed, "transfer", { target: a });
    const relisted = successorState(moved, "list", { target: t, amount: 900n, payHash160: "88".repeat(20) });
    expect(relisted).toMatchObject({ owner: t, price: 900n, sellerHash: "88".repeat(20), gen: moved.gen + 1n });
  });
});

describe("official-Box recogniser", () => {
  test("release shape is official; deploy form and owner-literal shape are not", () => {
    const template = loadPinnedTemplate();
    const C = S.buildContractClass(JSON.parse(artifactText()));
    const id = template.identity;
    const owner = testKey("A0").keyId;
    const state = depositState(owner);
    // deploy form: the constructor carries the first owner's key ID (never funded)
    const deploy = new C(id.network, id.issuerId, id.collectionId, id.boxId, state.owner, state.phase, state.sealNo, state.gen, state.contentRef, state.price, state.sellerHash).lockingScript.toBuffer();
    const parsedDeploy = parseBoxScript(new Uint8Array(deploy), template);
    expect(parsedDeploy.form).toBe("deploy");
    expect(parsedDeploy.state).toEqual(state);
    expect(parsedDeploy.canonicalZeroConstructor).toBe(false);
    expect(recogniseBox(parsedDeploy, template).official).toBe(false);
    // owner-literal continuation shape (script surgery): spendable by the contract, not official
    const release = genesisScript(template, id.boxId, state);
    const surgery = new Uint8Array(release);
    surgery.set(fromHex(owner), template.offsets.owner);
    const parsedSurgery = parseBoxScript(surgery, template);
    expect(parsedSurgery.form).toBe("continuation");
    expect(parsedSurgery.state).toEqual(state);
    expect(recogniseBox(parsedSurgery, template)).toEqual({ official: false, reasons: ["constructor genesis-state literals are not the canonical zeros", "masked template hash is not the published one"] });
    // another collection compiled into the code region
    const foreign = new Uint8Array(release);
    foreign.set(fromHex("77".repeat(32)), template.offsets.issuerId);
    const recognition = recogniseBox(parseBoxScript(foreign, template), template);
    expect(recognition.official).toBe(false);
    expect(recognition.reasons).toEqual(["masked template hash is not the published one"]);
    expect(recogniseBox(parseBoxScript(release, template), template)).toEqual({ official: true, reasons: [] });
  });

  test("fails closed on unknown or tampered state", () => {
    const template = loadPinnedTemplate();
    const release = genesisScript(template, template.identity.boxId, depositState(testKey("A0").keyId));
    const version = new Uint8Array(release); version[version.length - 1] = 0x01;
    expect(() => parseBoxScript(version, template)).toThrow(/unknown state version/);
    const length = new Uint8Array(release); length[length.length - 5] ^= 0x01;
    expect(() => parseBoxScript(length, template)).toThrow(/truncated|out of range|OP_RETURN|expected a push/);
    const genesis = new Uint8Array(release); genesis[CODE_REGION_BYTES] = 0x02;
    expect(() => parseBoxScript(genesis, template)).toThrow(/isGenesis/);
    // the release tail is 101 bytes: 00 | owner(33) | phase(2) | sealNo(2) | gen(2) | contentRef(33) | price(2) | sellerHash(21) | len(4) | version(1)
    expect(release.length).toBe(CODE_REGION_BYTES + 101);
    const tail = release.subarray(CODE_REGION_BYTES, CODE_REGION_BYTES + 96);
    // a non-minimal number in the tail (phase 0 written as 02 0100 instead of 01 00) is not the compiler's encoding
    const padded = fromHex(toHex(release.subarray(0, CODE_REGION_BYTES + 34)) + "020100" + toHex(tail.subarray(36)) + toHex(writeLe(BigInt(97), 4)) + "00");
    expect(() => parseBoxScript(padded, template)).toThrow(/minimally encoded/);
    // OP_1 where the compiler writes 01 01
    const phase = new Uint8Array(release); phase[CODE_REGION_BYTES + 34] = 0x51;
    expect(() => parseBoxScript(phase, template)).toThrow(/minimally encoded/);
    // OP_0 where the compiler writes 01 00 (scryptlib's own state parser cannot read this shape either)
    const zero = new Uint8Array(release); zero.set(tail.subarray(36), CODE_REGION_BYTES + 35);
    const shortZero = new Uint8Array(zero.subarray(0, zero.length - 5 - 1));
    expect(() => parseBoxScript(fromHex(toHex(shortZero) + toHex(writeLe(BigInt(95), 4)) + "00"), template)).toThrow(/minimally encoded/);
    const network = new Uint8Array(release); network[template.offsets.network] = 0x53;
    expect(() => parseBoxScript(network, template)).toThrow(/network literal/);
    expect(() => parseBoxScript(release.subarray(1), template)).toThrow(/QPS2 lock script|network literal/);
    expect(() => parseBoxScript(new Uint8Array(4), template)).toThrow(/too short/);
    expect(() => successorScript(toHex(release.subarray(1)), template, depositState(testKey("x").keyId))).toThrow();
  });
});
