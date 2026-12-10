import { createHash } from "node:crypto";
import { concat, equalBytes, fromHex, isHex20, isHex32, pushData, readLe, sha256, toHex, utf8, writeLe, ZERO20, ZERO32 } from "./bytes";
import { GEN_MAX } from "./message";

// QPS2 Box state, continuation-form scripts and the official-Box recogniser
// (design/issue42/G2.md sections 2, 4 and 7; vault/qps2/template.js).
//
// A lock script is `code region ‖ state tail`. The code region carries the constructor literals:
// network, issuerId, collectionId, boxId, then the genesis-state literals, then the compiled
// contract. The state tail is what every Box transaction rewrites, in the compiler's own
// serialisation (scryptlib Stateful.buildState):
//
//   00 (isGenesis = false) ‖ 20 owner ‖ phase ‖ sealNo ‖ gen ‖ 20 contentRef ‖ price ‖ 14 sellerHash
//   ‖ state length (4 B LE) ‖ state version (00)
//
// where every number is a push of its minimal little-endian sign-magnitude (zero is ONE zero byte,
// 01 00) and every byte string is a plain push. A deposit is built from the CANONICAL-ZERO
// constructor (every genesis-state literal zero) with the real state in the tail, so the code region
// of every Box of a collection is the same bytes except the boxId slot. That is a builder rule: the
// contract also spends the deploy form and an owner-literal shape, so "spendable" does not mean
// "official".

export const STATE_VERSION = 0x00;
export const PHASE = { PACKED: 0n, SEALED: 1n, OPENED: 2n } as const;
/** sCrypt ints are 64-bit signed; the wallet keeps every state number inside the positive half. */
export const INT64_MAX = 0x7fffffffffffffffn;

export const CONSTRUCTOR_PARAMS = [
  ["network", "int"], ["issuerId", "Sha256"], ["collectionId", "Sha256"], ["boxId", "Sha256"],
  ["owner", "Sha256"], ["phase", "int"], ["sealNo", "int"], ["gen", "int"],
  ["contentRef", "Sha256"], ["price", "int"], ["sellerHash", "bytes"],
] as const;

/** ABI order is the unlock order; the public-method order is the selector (OP_0 = move, OP_1 = claim). */
export const PUBLIC_METHODS = [
  { name: "move", params: [
    ["action", "int"], ["pqSig", "bytes[256]"], ["pqPk", "bytes[512]"], ["target", "Sha256"], ["manifest", "Sha256"],
    ["newValue", "int"], ["amount", "int"], ["payHash160", "bytes"], ["changeAmount", "int"], ["changeHash160", "bytes"],
    ["__scrypt_ts_txPreimage", "SigHashPreimage"],
  ] },
  { name: "claim", params: [
    ["action", "int"], ["target", "Sha256"], ["changeAmount", "int"], ["changeHash160", "bytes"], ["__scrypt_ts_txPreimage", "SigHashPreimage"],
  ] },
] as const;

export interface BoxState {
  /** Lamport key ID of the owner: SHA-256 of all 512 public elements. */
  owner: string;
  phase: bigint;
  sealNo: bigint;
  gen: bigint;
  contentRef: string;
  /** Sats, 0 = not for sale. */
  price: bigint;
  /** hash160 of the seller's payout address while price > 0. */
  sellerHash: string;
}

export interface BoxIdentity {
  network: number;
  issuerId: string;
  collectionId: string;
  boxId: string;
}

/** What a wallet pins per collection: the artifact file (by md5), the compiled identity and the published masked template hash. */
export interface TemplatePin {
  artifactMd5: string;
  network: number;
  issuerId: string;
  collectionId: string;
  maskedTemplateHash: string;
}

export interface TemplateOffsets {
  network: number;
  issuerId: number;
  collectionId: number;
  boxId: number;
  owner: number;
  phase: number;
  sealNo: number;
  gen: number;
  contentRef: number;
  price: number;
  sellerHash: number;
}

export interface BoxTemplate {
  readonly artifactMd5: string;
  readonly maskedTemplateHash: string;
  readonly identity: BoxIdentity;
  /** Canonical-zero code region (ends with OP_RETURN), boxId of the compiled fixture in its slot. */
  readonly codeRegion: Uint8Array;
  readonly offsets: TemplateOffsets;
}

export type OwnerAction = "seal" | "transfer" | "open" | "reseal" | "addValue" | "withdraw" | "list" | "delist";

export function validateBoxState(state: BoxState): BoxState {
  if (!isHex32(state.owner)) throw new Error("Box state: owner must be 32 bytes of hex");
  if (!isHex32(state.contentRef)) throw new Error("Box state: contentRef must be 32 bytes of hex");
  if (!isHex20(state.sellerHash)) throw new Error("Box state: sellerHash must be 20 bytes of hex");
  for (const [name, value] of [["phase", state.phase], ["sealNo", state.sealNo], ["gen", state.gen], ["price", state.price]] as const) {
    if (typeof value !== "bigint" || value < 0n || value > INT64_MAX) throw new Error(`Box state: ${name} must be a non-negative 63-bit integer`);
  }
  if (state.phase > PHASE.OPENED) throw new Error("Box state: unknown phase");
  if (state.price === 0n && state.sellerHash !== ZERO20) throw new Error("Box state: sellerHash must be zero while the Box is not for sale");
  if (state.price > 0n && state.sellerHash === ZERO20) throw new Error("Box state: a listed Box needs a sellerHash");
  if (state.phase === PHASE.PACKED && (state.sealNo !== 0n || state.contentRef !== ZERO32)) throw new Error("Box state: a PACKED Box has sealNo 0 and contentRef 0");
  if (state.phase !== PHASE.PACKED && (state.sealNo < 1n || state.contentRef === ZERO32)) throw new Error("Box state: a sealed or opened Box has sealNo >= 1 and a contentRef");
  return state;
}

/** BN.toSM({ endian: "little" }) of a non-negative integer: minimal magnitude plus a zero pad when bit 7 of the top byte is set. */
export function signMagnitudeLe(value: bigint): Uint8Array {
  if (typeof value !== "bigint" || value < 0n || value > INT64_MAX) throw new Error("Box state number must be a non-negative 63-bit integer");
  let length = 0;
  for (let v = value; v > 0n; v >>= 8n) length++;
  const out = new Uint8Array(length + 1);
  for (let i = 0; i < length; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out[length - 1]! & 0x80 ? out.subarray(0, length + 1) : out.subarray(0, length);
}

/**
 * State-tail number, exactly as scryptlib Stateful.int2hex emits it: zero is a push of ONE zero byte
 * (01 00, the empty little-endian magnitude), anything else a push of signMagnitudeLe.
 */
export function tailInt(value: bigint): Uint8Array {
  return pushData(value === 0n ? Uint8Array.of(0x00) : signMagnitudeLe(value));
}

/** Witness number (scryptlib serializer.int2hex): OP_0, OP_1..OP_16, else a push of signMagnitudeLe. */
export function witnessInt(value: bigint): Uint8Array {
  if (value === 0n) return Uint8Array.of(0x00);
  if (value >= 1n && value <= 16n) return Uint8Array.of(0x50 + Number(value));
  return pushData(signMagnitudeLe(value));
}

export function witnessBytes(hex: string, bytes: number): Uint8Array {
  if (hex.length !== bytes * 2 || !/^[0-9a-f]+$/.test(hex)) throw new Error(`witness: expected ${bytes} bytes of hex`);
  return pushData(fromHex(hex));
}

function readLe32(data: Uint8Array, at: number): number {
  if (at < 0 || at + 4 > data.length) throw new Error("Box script truncated");
  return Number(readLe(data.subarray(at, at + 4)));
}

function readPush(data: Uint8Array, at: number): { bytes: Uint8Array; next: number } {
  const op = data[at];
  if (op === undefined) throw new Error("Box script truncated");
  if (op <= 0x4e) {
    let length = op;
    let next = at + 1;
    if (op === 0x4c) { length = data[at + 1]!; next = at + 2; }
    else if (op === 0x4d) { length = readLe32(data.subarray(at + 1, at + 3), 0); next = at + 3; }
    else if (op === 0x4e) { length = readLe32(data, at + 1); next = at + 5; }
    if (next + length > data.length) throw new Error("Box script truncated");
    return { bytes: data.subarray(next, next + length), next: next + length };
  }
  if (op >= 0x51 && op <= 0x60) return { bytes: Uint8Array.of(op - 0x50), next: at + 1 };
  throw new Error("Box script: expected a push");
}

function readTailInt(data: Uint8Array, at: number): { value: bigint; next: number } {
  const push = readPush(data, at);
  if (push.bytes.length > 8) throw new Error("Box state tail: number longer than 8 bytes");
  const value = readLe(push.bytes);
  if (!equalBytes(tailInt(value), data.subarray(at, push.next))) throw new Error("Box state tail: number is not minimally encoded");
  return { value, next: push.next };
}

function readFixed(data: Uint8Array, at: number, length: number): { bytes: Uint8Array; next: number } {
  if (data[at] !== length || at + 1 + length > data.length) throw new Error(`Box state tail: expected a ${length}-byte push`);
  return { bytes: data.subarray(at + 1, at + 1 + length), next: at + 1 + length };
}

function readLiteral(data: Uint8Array, at: number): { value: bigint; encoded: Uint8Array } {
  const push = readPush(data, at);
  return { value: readLe(push.bytes), encoded: data.subarray(at, push.next) };
}

function readCanonicalState(data: Uint8Array, at: number): { state: BoxState; next: number } {
  const owner = readFixed(data, at, 32);
  const phase = readTailInt(data, owner.next);
  const sealNo = readTailInt(data, phase.next);
  const gen = readTailInt(data, sealNo.next);
  const contentRef = readFixed(data, gen.next, 32);
  const price = readTailInt(data, contentRef.next);
  const sellerHash = readFixed(data, price.next, 20);
  const state = validateBoxState({
    owner: toHex(owner.bytes), phase: phase.value, sealNo: sealNo.value, gen: gen.value,
    contentRef: toHex(contentRef.bytes), price: price.value, sellerHash: toHex(sellerHash.bytes),
  });
  return { state, next: sellerHash.next };
}

function renderTemplate(templateHex: string, values: ReadonlyMap<string, () => string>): { hex: string; offsets: Map<string, number> } {
  let out = "";
  const offsets = new Map<string, number>();
  let i = 0;
  while (i < templateHex.length) {
    if (templateHex[i] === "<") {
      const end = templateHex.indexOf(">", i);
      if (end < 0) throw new Error("BoxSV artifact: unterminated placeholder");
      const name = templateHex.slice(i + 1, end);
      const render = values.get(name);
      if (!render) throw new Error(`BoxSV artifact: unknown placeholder <${name}>`);
      if (offsets.has(name)) throw new Error(`BoxSV artifact: placeholder <${name}> occurs more than once`);
      if (out.length % 2 !== 0) throw new Error("BoxSV artifact: placeholder is not byte aligned");
      offsets.set(name, out.length / 2);
      out += render();
      i = end + 1;
    } else {
      const pair = templateHex.slice(i, i + 2);
      if (!/^[0-9a-f]{2}$/.test(pair)) throw new Error("BoxSV artifact: malformed hex");
      out += pair;
      i += 2;
    }
  }
  return { hex: out, offsets };
}

function expectAbi(artifact: { contract?: unknown; abi?: unknown; stateProps?: unknown }): void {
  if (artifact.contract !== "Qps2Box") throw new Error("BoxSV artifact: not the Qps2Box contract");
  const abi = artifact.abi;
  if (!Array.isArray(abi)) throw new Error("BoxSV artifact: abi missing");
  const ctor = abi.filter((entry) => entry?.type === "constructor");
  if (ctor.length !== 1) throw new Error("BoxSV artifact: expected one constructor");
  const params = (list: { name: string; type: string }[]) => list.map((p) => `${p.name}:${p.type}`).join(",");
  const expected = (list: readonly (readonly [string, string])[]) => list.map(([name, type]) => `${name}:${type}`).join(",");
  if (params(ctor[0].params) !== expected(CONSTRUCTOR_PARAMS)) throw new Error("BoxSV artifact: constructor params differ from the QPS2 layout");
  const functions = abi.filter((entry) => entry?.type === "function");
  if (functions.map((f) => f.name).join(",") !== PUBLIC_METHODS.map((m) => m.name).join(",")) {
    throw new Error("BoxSV artifact: public methods differ from move,claim in selector order");
  }
  functions.forEach((f, index) => {
    if (params(f.params) !== expected(PUBLIC_METHODS[index]!.params)) throw new Error(`BoxSV artifact: params of ${f.name} differ from the QPS2 layout`);
  });
  const stateProps = artifact.stateProps;
  if (!Array.isArray(stateProps) || stateProps.map((p) => `${p.name}:${p.type}`).join(",") !== "owner:Sha256,phase:int,sealNo:int,gen:int,contentRef:Sha256,price:int,sellerHash:bytes") {
    throw new Error("BoxSV artifact: state props differ from the QPS2 layout");
  }
}

function md5(data: Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
}

/** SHA-256 of the code region with the boxId slot zeroed: one value per collection (network, issuerId, collectionId, templateKind). */
export function maskedTemplateHashOf(codeRegion: Uint8Array, offsets: TemplateOffsets): Uint8Array {
  const masked = new Uint8Array(codeRegion);
  masked.fill(0, offsets.boxId, offsets.boxId + 32);
  return sha256(masked);
}

export function serialiseStateTail(state: BoxState): Uint8Array {
  validateBoxState(state);
  const body = concat(
    Uint8Array.of(0x00),
    witnessBytes(state.owner, 32), tailInt(state.phase), tailInt(state.sealNo), tailInt(state.gen),
    witnessBytes(state.contentRef, 32), tailInt(state.price), witnessBytes(state.sellerHash, 20),
  );
  return concat(body, writeLe(BigInt(body.length), 4), Uint8Array.of(STATE_VERSION));
}

/**
 * Loads the pinned compiled artifact and derives the collection template from it. Fails closed on any
 * mismatch: the artifact bytes (md5), the ABI/state layout, and the masked template hash.
 */
export function loadTemplate(artifactText: string, pin: TemplatePin): BoxTemplate {
  if (!/^[0-9a-f]{32}$/.test(pin.artifactMd5) || !isHex32(pin.maskedTemplateHash) || !isHex32(pin.issuerId) || !isHex32(pin.collectionId)
    || ![0, 1, 2].includes(pin.network)) throw new Error("BoxSV template: pin must carry the artifact md5, the collection identity and the masked template hash");
  const artifactMd5 = md5(utf8(artifactText));
  if (artifactMd5 !== pin.artifactMd5) throw new Error(`BoxSV template: artifact md5 ${artifactMd5} is not the pinned ${pin.artifactMd5}`);
  let artifact: unknown;
  try { artifact = JSON.parse(artifactText); } catch { throw new Error("BoxSV artifact: not JSON"); }
  if (!artifact || typeof artifact !== "object" || typeof (artifact as { hex?: unknown }).hex !== "string") throw new Error("BoxSV artifact: compiled hex missing");
  const art = artifact as { contract?: unknown; abi?: unknown; stateProps?: unknown; hex: string };
  expectAbi(art);
  // The compiled identity (network, issuerId, collectionId) is pinned per collection; the boxId slot and
  // every genesis-state literal are zero: the canonical-zero constructor.
  const rendered = renderTemplate(art.hex, new Map([
    ["network", () => pin.network === 0 ? "00" : (0x50 + pin.network).toString(16)],
    ["issuerId", () => `20${pin.issuerId}`],
    ["collectionId", () => `20${pin.collectionId}`],
    ["boxId", () => `20${ZERO32}`],
    ["owner", () => `20${ZERO32}`],
    ["phase", () => "00"],
    ["sealNo", () => "00"],
    ["gen", () => "00"],
    ["contentRef", () => `20${ZERO32}`],
    ["price", () => "00"],
    ["sellerHash", () => `14${ZERO20}`],
  ]));
  // scryptlib's codePart is the rendered constructor script followed by the OP_RETURN separator.
  const codeRegion = fromHex(rendered.hex + "6a");
  // Offsets are byte offsets of the literal VALUES (template.js convention): a byte-string placeholder sits on
  // its push opcode, so its value starts one byte later; a number placeholder is the opcode itself.
  const at = (name: string) => {
    const offset = rendered.offsets.get(name);
    if (offset === undefined) throw new Error(`BoxSV artifact: placeholder <${name}> missing`);
    return offset;
  };
  const literal = (name: string) => at(name) + 1;
  const offsets: TemplateOffsets = {
    network: at("network"), issuerId: literal("issuerId"), collectionId: literal("collectionId"), boxId: literal("boxId"),
    owner: literal("owner"), phase: at("phase"), sealNo: at("sealNo"), gen: at("gen"), contentRef: literal("contentRef"),
    price: at("price"), sellerHash: literal("sellerHash"),
  };
  if (offsets.network + 2 !== offsets.issuerId || offsets.issuerId + 33 !== offsets.collectionId || offsets.collectionId + 33 !== offsets.boxId
    || offsets.boxId + 33 !== offsets.owner || offsets.owner + 32 !== offsets.phase || offsets.phase + 1 !== offsets.sealNo
    || offsets.sealNo + 1 !== offsets.gen || offsets.gen + 2 !== offsets.contentRef || offsets.contentRef + 32 !== offsets.price || offsets.price + 2 !== offsets.sellerHash) {
    throw new Error("BoxSV artifact: constructor literals are not laid out as network, issuerId, collectionId, boxId, state");
  }
  if (toHex(maskedTemplateHashOf(codeRegion, offsets)) !== pin.maskedTemplateHash) throw new Error("BoxSV template: masked template hash does not match the pinned value");
  const template: BoxTemplate = {
    artifactMd5, maskedTemplateHash: pin.maskedTemplateHash,
    identity: { network: 0, issuerId: ZERO32, collectionId: ZERO32, boxId: ZERO32 },
    codeRegion, offsets,
  };
  // The compiled fixture identity is read back from the rendered bytes, never assumed.
  const renderedIdentity = readIdentityAndLiterals(codeRegion, offsets);
  if (!renderedIdentity.canonicalZero) throw new Error("BoxSV artifact: the rendered code region is not the canonical-zero constructor");
  return { ...template, identity: { ...renderedIdentity.identity } };
}

function networkLiteral(code: Uint8Array, at: number): number {
  const first = code[at];
  if (first === 0x00) return 0;
  if (first === 0x51 || first === 0x52) return first - 0x50;
  throw new Error("Box script: unknown network literal");
}

function readIdentityAndLiterals(code: Uint8Array, offsets: TemplateOffsets): { identity: BoxIdentity; literals: BoxState; canonicalZero: boolean } {
  const fixed = (at: number, opcode: number, length: number) => {
    if (at < 1 || code[at - 1] !== opcode || at + length > code.length) throw new Error("Box script: not a QPS2 lock script of this template family");
    return code.subarray(at, at + length);
  };
  const identity: BoxIdentity = {
    network: networkLiteral(code, offsets.network),
    issuerId: toHex(fixed(offsets.issuerId, 0x20, 32)),
    collectionId: toHex(fixed(offsets.collectionId, 0x20, 32)),
    boxId: toHex(fixed(offsets.boxId, 0x20, 32)),
  };
  const phase = readLiteral(code, offsets.phase);
  const sealNo = readLiteral(code, offsets.sealNo);
  const gen = readLiteral(code, offsets.gen);
  const price = readLiteral(code, offsets.price);
  const literals: BoxState = {
    owner: toHex(fixed(offsets.owner, 0x20, 32)), phase: phase.value, sealNo: sealNo.value, gen: gen.value,
    contentRef: toHex(fixed(offsets.contentRef, 0x20, 32)), price: price.value, sellerHash: toHex(fixed(offsets.sellerHash, 0x14, 20)),
  };
  const canonicalZero = literals.owner === ZERO32 && literals.contentRef === ZERO32 && literals.sellerHash === ZERO20
    && [phase, sealNo, gen, price].every((n) => n.value === 0n && n.encoded.length === 1);
  return { identity, literals, canonicalZero };
}

export type ScriptForm = "continuation" | "deploy";

export interface ParsedBoxScript {
  form: ScriptForm;
  identity: BoxIdentity;
  state: BoxState;
  codeRegion: Uint8Array;
  stateTail: Uint8Array;
  canonicalZeroConstructor: boolean;
  maskedTemplateHash: string;
}

/**
 * Parses a QPS2 lock script. The tail is located by the trailing length, then read with the fixed layout;
 * the identity literals are read at the template's offsets and must be structurally valid there.
 * Throws on anything else (unknown state version, non-minimal numbers, an unknown isGenesis marker).
 */
export function parseBoxScript(script: Uint8Array, template: BoxTemplate): ParsedBoxScript {
  if (script.length < 6) throw new Error("Box script too short");
  if (script[script.length - 1] !== STATE_VERSION) throw new Error(`Box script: unknown state version ${script[script.length - 1]}`);
  const stateLength = readLe32(script, script.length - 5);
  const tailStart = script.length - 5 - stateLength;
  if (stateLength < 1 || tailStart < 1) throw new Error("Box script: state tail length is out of range");
  const codeRegion = script.subarray(0, tailStart);
  const stateTail = script.subarray(tailStart);
  if (codeRegion[codeRegion.length - 1] !== 0x6a) throw new Error("Box script: code region does not end with OP_RETURN");
  const { identity, literals, canonicalZero } = readIdentityAndLiterals(codeRegion, template.offsets);
  const form: ScriptForm | "unknown" = stateTail[0] === 0x00 ? "continuation" : stateTail[0] === 0x01 ? "deploy" : "unknown";
  if (form === "unknown") throw new Error("Box script: unknown isGenesis marker");
  let state: BoxState;
  if (form === "continuation") {
    const parsed = readCanonicalState(stateTail, 1);
    if (parsed.next !== stateTail.length - 5) throw new Error("Box script: state tail does not end where its length says");
    state = parsed.state;
  } else {
    // Deploy form: the constructor literals are the state and the tail holds placeholders.
    let next = 1;
    for (let i = 0; i < 7; i++) next = readPush(stateTail, next).next;
    if (next !== stateTail.length - 5) throw new Error("Box script: deploy-form tail does not parse");
    state = validateBoxState(literals);
  }
  return { form, identity, state, codeRegion, stateTail, canonicalZeroConstructor: canonicalZero, maskedTemplateHash: toHex(maskedTemplateHashOf(codeRegion, template.offsets)) };
}

export interface Recognition {
  official: boolean;
  reasons: string[];
}

/** G2 section 7: official iff the code region (boxId slot zeroed) hashes to the published template AND the genesis-state literals are the canonical zeros. */
export function recogniseBox(script: ParsedBoxScript, template: BoxTemplate): Recognition {
  const reasons: string[] = [];
  if (script.form !== "continuation") reasons.push("deploy form: the state is compiled into the code region");
  if (!script.canonicalZeroConstructor) reasons.push("constructor genesis-state literals are not the canonical zeros");
  if (script.codeRegion.length !== template.codeRegion.length) reasons.push(`code region is ${script.codeRegion.length} bytes, the template is ${template.codeRegion.length}`);
  if (script.maskedTemplateHash !== template.maskedTemplateHash) reasons.push("masked template hash is not the published one");
  return { official: reasons.length === 0, reasons };
}

/** The code region of the collection with a boxId written into its slot (the only byte range the masked template hash leaves free). */
export function codeRegionFor(template: BoxTemplate, boxId: string): Uint8Array {
  if (!isHex32(boxId)) throw new Error("boxId must be 32 bytes of hex");
  const code = new Uint8Array(template.codeRegion);
  code.set(fromHex(boxId), template.offsets.boxId);
  return code;
}

/** Lock script of a genesis output: canonical-zero code region ‖ state tail. */
export function genesisScript(template: BoxTemplate, boxId: string, state: BoxState): Uint8Array {
  if (state.gen !== 0n) throw new Error("a genesis state has gen 0");
  if (state.price !== 0n) throw new Error("a genesis Box is not for sale");
  return concat(codeRegionFor(template, boxId), serialiseStateTail(state));
}

/** Successor lock script from the spent script's own code region, never from a fresh constructor. */
export function successorScript(spentScriptHex: string, template: BoxTemplate, next: BoxState): Uint8Array {
  const spent = parseBoxScript(fromHex(spentScriptHex), template);
  if (spent.form !== "continuation") throw new Error("a successor is only built from a continuation-form Box");
  return concat(spent.codeRegion, serialiseStateTail(next));
}

export function depositState(ownerKeyId: string): BoxState {
  if (!isHex32(ownerKeyId) || ownerKeyId === ZERO32) throw new Error("deposit: the first owner's key ID must be non-zero");
  return { owner: ownerKeyId, phase: PHASE.PACKED, sealNo: 0n, gen: 0n, contentRef: ZERO32, price: 0n, sellerHash: ZERO20 };
}

export interface ClassicBox {
  boxId: string;
  contentRef: string;
  sealNo: bigint;
  phase: bigint;
}

/** import (0A): the QPS2-side genesis of a Classic Box. The on-chain link is the Classic `upgrade` transition (slice 5). */
export function importState(template: BoxTemplate, classic: ClassicBox, ownerKeyId: string): BoxState {
  if (classic.boxId !== template.identity.boxId) throw new Error("import: the Classic boxId does not match the template boxId");
  if (classic.phase !== PHASE.SEALED && classic.phase !== PHASE.OPENED) throw new Error(`import: a Classic box is SEALED (or OPENED), not ${classic.phase}`);
  if (classic.sealNo < 1n || classic.contentRef === ZERO32) throw new Error("import: a Classic box has sealNo >= 1 and a non-zero contentRef");
  if (!isHex32(ownerKeyId) || ownerKeyId === ZERO32) throw new Error("import: the first QPS2 owner's key ID must be non-zero");
  return { owner: ownerKeyId, phase: classic.phase, sealNo: classic.sealNo, gen: 0n, contentRef: classic.contentRef, price: 0n, sellerHash: ZERO20 };
}

export interface TransitionParams {
  target: string;
  manifest?: string;
  amount?: bigint;
  payHash160?: string;
}

/**
 * The successor state of one transition, mirroring the contract's writes (G2 section 4). Output-side
 * construction only: the on-chain rules live in the contract and the wallet rules in plan.ts.
 */
export function successorState(spent: BoxState, action: OwnerAction | "claim", params: TransitionParams): BoxState {
  // D22 / bsv-vault-box#51: only list carries a listing into the successor. Clearing both fields
  // before dispatch mirrors the contract, so no owner action can accidentally preserve the old terms.
  const next: BoxState = { ...spent, owner: params.target, gen: spent.gen + 1n, price: 0n, sellerHash: ZERO20 };
  switch (action) {
    case "seal":
      next.phase = PHASE.SEALED; next.sealNo = 1n; next.contentRef = params.manifest ?? ZERO32;
      break;
    case "open":
      next.phase = PHASE.OPENED;
      break;
    case "reseal":
      next.phase = PHASE.SEALED; next.sealNo = spent.sealNo + 1n; next.contentRef = params.manifest ?? ZERO32;
      break;
    case "list":
      next.price = params.amount ?? 0n; next.sellerHash = params.payHash160 ?? ZERO20;
      break;
    case "delist":
    case "claim":
      next.price = 0n; next.sellerHash = ZERO20;
      break;
    case "transfer":
    case "withdraw":
    case "addValue":
      break;
    default:
      throw new Error("unknown action");
  }
  if (next.gen > GEN_MAX) throw new Error("generation overflow");
  return validateBoxState(next);
}

/** Canonical JSON of a state (sorted keys, integers as decimal strings) for plan digests and receipts. */
export function stateJson(state: BoxState): string {
  return JSON.stringify({
    contentRef: state.contentRef, gen: state.gen.toString(), owner: state.owner, phase: state.phase.toString(),
    price: state.price.toString(), sealNo: state.sealNo.toString(), sellerHash: state.sellerHash,
  });
}

export function sameState(a: BoxState, b: BoxState): boolean {
  return a.owner === b.owner && a.phase === b.phase && a.sealNo === b.sealNo && a.gen === b.gen
    && a.contentRef === b.contentRef && a.price === b.price && a.sellerHash === b.sellerHash;
}
