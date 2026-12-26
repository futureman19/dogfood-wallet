// Names the check a Script VM rejection died at, the way the research harness does (bsv-vault-box
// vault/qps2/lib.js `makeLocator`): the Lamport section of a Box lock script is located by its shape,
// and a failing chunk index is named "Lamport bit k" (its index among the 256 loop EQUALVERIFYs),
// "Lamport key id", "OP_PUSH_TX gadget (preimage binding)" or "outputs rebuild (hashOutputs)".
// Test support only: the tool itself reports the raw error, pc and opcode.
import { LockingScript } from "@bsv/sdk";

export interface CheckLocator {
  /** Chunk index of the key-ID comparison, or -1 when the script has none. */
  keyId: number;
  /** Chunk indices of the 256 Lamport-bit assertions, in digest-bit order. */
  loop: number[];
  /** Chunk index of the gadget's last check: anything at or before it is the preimage binding. */
  gadgetEnd: number;
  /** The name of the check a rejection died at, as the evidence files name it. */
  label(pc: number | null, error: string | null): string;
}

const OP_EQUALVERIFY = 0x88;
const OP_CAT = 0x7e;
const OP_CHECKSIG = 0xac;
const OP_VERIFY = 0x69;

/** Locates the named checks of a continuation-form Box lock script (the spent output's script). */
export function locateChecks(spentScriptHex: string): CheckLocator {
  const chunks = LockingScript.fromHex(spentScriptHex).chunks;
  const idx = (op: number): number[] => chunks.map((chunk, i) => (chunk.op === op ? i : -1)).filter((i) => i >= 0);
  const eqv = idx(OP_EQUALVERIFY);
  const cats = idx(OP_CAT);
  const cs = idx(OP_CHECKSIG);
  const gadgetEnd = idx(OP_VERIFY).find((i) => i > cs[0]!) ?? -1;
  const gapAt = eqv.findIndex((p, k) => k > 0 && p - eqv[k - 1]! > 500);
  const hasKeyId = gapAt > 0 && cats.some((c) => c < eqv[gapAt]! && eqv[gapAt]! - c <= 12);
  const keyId = hasKeyId ? eqv[gapAt]! : -1;
  const loop = eqv.slice(gapAt + (hasKeyId ? 1 : 0), gapAt + (hasKeyId ? 1 : 0) + 256);
  return {
    keyId, loop, gadgetEnd,
    label(pc, error) {
      if (pc === null) return `unnamed check (${error ?? "no error"})`;
      if (error === "SCRIPT_ERR_EVAL_FALSE_IN_STACK") return "outputs rebuild (hashOutputs)";
      if (gadgetEnd >= 0 && pc <= gadgetEnd) return "OP_PUSH_TX gadget (preimage binding)";
      if (pc === keyId) return "Lamport key id";
      const bit = loop.indexOf(pc);
      if (bit >= 0) return `Lamport bit ${bit}`;
      return `unnamed check (${pc})`;
    },
  };
}

/** The layout of a `move` unlock (core/build.ts moveUnlock), as byte offsets into the unlock script. */
export const MOVE_UNLOCK_LAYOUT = {
  /** witnessInt(action): one byte, OP_1 for seal. */
  action: 0,
  /** 256 pushes of (0x20 | 32 bytes): element i's first byte is at 1 + 33 i + 1. */
  signature: 1,
  /** 512 pushes of (0x20 | 32 bytes), after the signature pushes: element e at 1 + 8448 + 33 e + 1. */
  publicKey: 1 + 256 * 33,
  /** 0x20 | target (32): after the public pushes. */
  target: 1 + 256 * 33 + 512 * 33,
  /** 0x20 | manifest (32): right after the target. */
  manifest: 1 + 256 * 33 + 512 * 33 + 33,
  /** The ABI selector: the last byte, OP_0 for an owner move. */
  selector: -1,
} as const;

export const signatureElement = (element: number): number => MOVE_UNLOCK_LAYOUT.signature + 33 * element + 1;
export const publicElement = (element: number): number => MOVE_UNLOCK_LAYOUT.publicKey + 33 * element + 1;
