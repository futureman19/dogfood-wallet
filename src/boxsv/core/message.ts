import { compactSize, concat, fromHex, isHex32, sha256, utf8, writeLe } from "./bytes";

// The QPS2 message (design/issue42/G2.md section 3, G1.md byte contract) and the legacy
// ALL|FORKID sighash preimage it commits to.
//
//   M = SHA256( "BoxSV/QPS2" ‖ 0x00 ‖ network ‖ boxId32 ‖ genLE8 ‖ action ‖ role ‖ target32 ‖ D(preimage) )
//   D(x) = SHA256(SHA256(x));  preimage = legacy ALL|FORKID (0x41) sighash preimage ending 41000000.
//
// The G2 release encoding differs from the research harness on purpose: a raw ASCII domain
// (no trailing NUL beyond the specified 0x00 separator), the generation as uint64 LE, and the
// role byte (always 0x00 in the one-output template).

export const QPS2_DOMAIN = "BoxSV/QPS2";
export const QPS2_ROLE = 0x00;
export const SIGHASH_ALL_FORKID = 0x41;
/** Transaction version the compiled contract asserts: nVersion 2, little-endian on the wire as 02000000. */
export const TX_VERSION = 2;
export const TX_NVERSION_HEX = "02000000";
export const GEN_MAX = 0xffffffffffffffffn;

export interface Qps2Message {
  network: number;
  boxId: string;
  gen: bigint;
  action: number;
  role: number;
  target: string;
  preimage: Uint8Array;
}

function byte(value: number, name: string): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new Error(`QPS2 message: ${name} must be a byte`);
  return Uint8Array.of(value);
}

export function doubleSha256(data: Uint8Array): Uint8Array {
  return sha256(sha256(data));
}

/** The bytes hashed by the QPS2 message, before the final SHA-256. */
export function qps2MessagePreimage(message: Qps2Message): Uint8Array {
  if (typeof message.gen !== "bigint" || message.gen < 0n || message.gen > GEN_MAX) throw new Error("QPS2 message: gen must be uint64");
  if (!isHex32(message.boxId)) throw new Error("QPS2 message: boxId must be 32 bytes of hex");
  if (!isHex32(message.target)) throw new Error("QPS2 message: target must be 32 bytes of hex");
  if (!(message.preimage instanceof Uint8Array) || message.preimage.length === 0) throw new Error("QPS2 message: preimage required");
  return concat(
    utf8(QPS2_DOMAIN),
    byte(0x00, "separator"),
    byte(message.network, "network"),
    fromHex(message.boxId),
    writeLe(message.gen, 8),
    byte(message.action, "action"),
    byte(message.role, "role"),
    fromHex(message.target),
    doubleSha256(message.preimage),
  );
}

export function qps2Message(message: Qps2Message): Uint8Array {
  return sha256(qps2MessagePreimage(message));
}

export interface ParsedPreimage {
  version: number;
  hashPrevouts: Uint8Array;
  hashSequence: Uint8Array;
  outpoint: Uint8Array;
  scriptCode: Uint8Array<ArrayBufferLike>;
  value: bigint;
  sequence: number;
  hashOutputs: Uint8Array;
  lockTime: number;
  sigHashType: number;
}

function readCompactSize(data: Uint8Array, at: number): { value: number; next: number } {
  const first = data[at]!;
  if (first <= 0xfc) return { value: first, next: at + 1 };
  const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
  if (data.length < at + 1 + width) throw new Error("preimage truncated");
  let value = 0n;
  for (let i = 0; i < width; i++) value |= BigInt(data[at + 1 + i]!) << BigInt(8 * i);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("preimage length overflow");
  return { value: Number(value), next: at + 1 + width };
}

/**
 * Structural read of a legacy FORKID preimage. Throws on anything but the shape the contract
 * accepts: sighash type 0x41 and nVersion 02000000. The Lamport message commits to D(preimage),
 * so a preimage that is not the executing input's must never reach the signer.
 */
export function parseForkidPreimage(preimage: Uint8Array): ParsedPreimage {
  const view = new DataView(preimage.buffer, preimage.byteOffset, preimage.byteLength);
  const u32 = (at: number) => {
    if (at + 4 > preimage.length) throw new Error("preimage truncated");
    return view.getUint32(at, true);
  };
  if (preimage.length < 4 + 32 + 32 + 36 + 1 + 8 + 4 + 32 + 4 + 4) throw new Error("preimage too short");
  const version = u32(0);
  const hashPrevouts = preimage.slice(4, 36);
  const hashSequence = preimage.slice(36, 68);
  const outpoint = preimage.slice(68, 104);
  const codeLength = readCompactSize(preimage, 104);
  if (codeLength.value === 0 || preimage.length < codeLength.next + codeLength.value) throw new Error("preimage scriptCode truncated");
  const scriptCode = preimage.slice(codeLength.next, codeLength.next + codeLength.value);
  const at = codeLength.next + codeLength.value;
  const value = view.getBigUint64(at, true);
  const sequence = u32(at + 8);
  const hashOutputs = preimage.slice(at + 12, at + 44);
  const lockTime = u32(at + 44);
  const sigHashType = u32(at + 48);
  if (at + 52 !== preimage.length) throw new Error("preimage has trailing bytes");
  if (sigHashType !== SIGHASH_ALL_FORKID) throw new Error("preimage sighash type must be ALL|FORKID 0x41");
  if (version !== TX_VERSION) throw new Error("preimage nVersion must be 02000000");
  return { version, hashPrevouts, hashSequence, outpoint, scriptCode, value, sequence, hashOutputs, lockTime, sigHashType };
}

export interface PreimageInput {
  /** Transaction id in display (big-endian) hex, as wallets and explorers show it. */
  txid: string;
  vout: number;
  sequence: number;
}

export interface PreimageOutput {
  satoshis: bigint;
  script: Uint8Array<ArrayBufferLike>;
}

export interface PreimageTransaction {
  version: number;
  lockTime: number;
  inputs: PreimageInput[];
  /** Index of the protected (Box) input. */
  inputIndex: number;
  /** The spent locking script of that input (its scriptCode). */
  scriptCode: Uint8Array<ArrayBufferLike>;
  /** Value of the spent output, sats. */
  value: bigint;
  outputs: PreimageOutput[];
}

/** Serialized output: value LE64 ‖ CompactSize(script) ‖ script. */
export function serializeOutput(satoshis: bigint, script: Uint8Array): Uint8Array {
  return concat(writeLe(satoshis, 8), compactSize(script.length), script);
}

/** Display txid hex (big-endian) → the 32-byte little-endian wire order. */
export function txidWire(txid: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error("txid must be 64 hex characters");
  const bytes = fromHex(txid);
  bytes.reverse();
  return bytes;
}

/**
 * The legacy ALL|FORKID preimage derived from transaction fields, independently of any SDK call.
 * build.ts computes it both ways and refuses to sign when they disagree.
 */
export function forkidPreimage(tx: PreimageTransaction): Uint8Array {
  if (tx.inputIndex < 0 || tx.inputIndex >= tx.inputs.length) throw new Error("preimage: inputIndex out of range");
  if (tx.version !== TX_VERSION) throw new Error("preimage: nVersion must be 02000000");
  const prevouts = concat(...tx.inputs.map((input) => {
    if (!Number.isSafeInteger(input.vout) || input.vout < 0) throw new Error("preimage: invalid vout");
    return concat(txidWire(input.txid), writeLe(BigInt(input.vout), 4));
  }));
  const sequences = concat(...tx.inputs.map((input) => writeLe(BigInt(input.sequence >>> 0), 4)));
  const outputs = concat(...tx.outputs.map((output) => serializeOutput(output.satoshis, output.script)));
  const spent = tx.inputs[tx.inputIndex]!;
  return concat(
    writeLe(BigInt(tx.version), 4),
    doubleSha256(prevouts),
    doubleSha256(sequences),
    txidWire(spent.txid),
    writeLe(BigInt(spent.vout), 4),
    compactSize(tx.scriptCode.length),
    tx.scriptCode,
    writeLe(tx.value, 8),
    writeLe(BigInt(spent.sequence >>> 0), 4),
    doubleSha256(outputs),
    writeLe(BigInt(tx.lockTime), 4),
    writeLe(BigInt(SIGHASH_ALL_FORKID), 4),
  );
}

export function preimageTransactionView(parsed: ParsedPreimage): { txid: string; vout: number } {
  const txid = new Uint8Array(parsed.outpoint.slice(0, 32));
  txid.reverse();
  return { txid: Array.from(txid, (b) => b.toString(16).padStart(2, "0")).join(""), vout: new DataView(parsed.outpoint.buffer, parsed.outpoint.byteOffset + 32, 4).getUint32(0, true) };
}
