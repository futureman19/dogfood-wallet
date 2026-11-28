import { ATOMIC_BEEF, BEEF_V1, Beef, Hash, Transaction, Utils, type ChainTracker } from "@bsv/sdk";

export const MAX_PROOF = 64 * 1024;
/** Standard trackers can verify inclusion. Negative knowledge is an optional, separate claim. */
export interface EvidenceTracker extends ChainTracker {
  /** Return noncanonical only for a known conflicting canonical root at this height in the current view. */
  classifyRejectedRoot?(root: string, height: number, signal: AbortSignal): Promise<"noncanonical" | "unknown">;
}
export interface EvidenceInput {
  payload: Uint8Array | { hex: string } | { base64: string };
  txid: string;
  outputIndex: number;
  satoshis?: number;
  lockingScriptHex?: string;
}
export interface Evidence {
  txid: string;
  outputIndex: number;
  satoshis: number;
  lockingScriptHex: string;
  rawTxHex: string;
  atomicHex: string;
  blockHeight: number;
  merkleRoot: string;
}
export class EvidenceError extends Error {
  constructor(readonly code: "invalid evidence" | "noncanonical" | "unavailable") {
    super(code);
  }
}
function valid(value: unknown): asserts value {
  if (!value) throw new EvidenceError("invalid evidence");
}
export function validTxid(id: unknown): id is string {
  return typeof id === "string" && id.length === 64 && !/[^0-9a-f]/.test(id);
}
function decode(value: EvidenceInput["payload"]) {
  if (value instanceof Uint8Array) {
    valid(value.length > 0 && value.length <= MAX_PROOF);
    return Buffer.from(value);
  }
  valid(value && typeof value === "object" && Object.keys(value).length === 1);
  const hex = "hex" in value,
    text = hex ? value.hex : value.base64;
  valid(
    typeof text === "string" &&
      text.length > 0 &&
      text.length <= (hex ? MAX_PROOF * 2 : Math.ceil(MAX_PROOF / 3) * 4),
  );
  const encoding = hex ? "hex" : "base64";
  const bytes = Buffer.from(text, encoding);
  valid(bytes.length <= MAX_PROOF && bytes.toString(encoding) === text);
  return bytes;
}
// No tracker calls until all immutable bytes, local invariants and expectations agree.
function inspect({ payload, txid, outputIndex, satoshis, lockingScriptHex }: EvidenceInput) {
  valid(validTxid(txid) && Number.isSafeInteger(outputIndex) && outputIndex >= 0);
  const bytes = decode(payload);
  valid(
    bytes.length >= 40 && bytes.readUInt32LE(0) === ATOMIC_BEEF && bytes.readUInt32LE(36) === BEEF_V1,
  );
  const beef = Beef.fromBinaryStrict(bytes);
  valid(beef.atomicTxid === txid && beef.isAtomic(txid));
  const writer = new Utils.Writer();
  beef.toWriter(writer);
  valid(bytes.subarray(36).equals(Buffer.from(writer.toArray())));
  const subject = beef.findTxid(txid),
    raw = subject?.rawTxUint8Array;
  valid(raw && subject?.bumpIndex !== undefined && !subject.isTxidOnly);
  valid(Buffer.from(Hash.hash256(raw)).reverse().toString("hex") === txid);
  const tx = Transaction.fromBinary(Array.from(raw)),
    output = tx.outputs[outputIndex];
  valid(
    output &&
      typeof output.satoshis === "number" &&
      Number.isSafeInteger(output.satoshis) &&
      output.satoshis >= 0,
  );
  const script = output.lockingScript.toHex();
  valid(
    (satoshis === undefined || satoshis === output.satoshis) &&
      (lockingScriptHex === undefined || lockingScriptHex === script),
  );
  const bump = beef.bumps[subject.bumpIndex];
  valid(bump?.path[0]?.some((leaf) => leaf.hash === txid && leaf.txid === true));
  const blockHeight = bump.blockHeight,
    merkleRoot = bump.computeRoot(txid);
  const structure = beef.verifyValid(false);
  valid(structure.valid && structure.roots[blockHeight] === merkleRoot);
  const evidence: Evidence = {
    txid,
    outputIndex,
    satoshis: output.satoshis,
    lockingScriptHex: script,
    rawTxHex: Buffer.from(raw).toString("hex"),
    atomicHex: bytes.toString("hex"),
    blockHeight,
    merkleRoot,
  };
  return { beef, evidence };
}
/** Parse an archived observation; this does not check current chain inclusion. */
export function archivedEvidence(input: EvidenceInput): Evidence {
  try {
    return inspect(input).evidence;
  } catch {
    throw new EvidenceError("invalid evidence");
  }
}
export async function verifyEvidence(input: EvidenceInput, tracker: EvidenceTracker): Promise<Evidence> {
  let parsed: ReturnType<typeof inspect>;
  try {
    parsed = inspect(input);
  } catch {
    throw new EvidenceError("invalid evidence");
  }
  const { beef, evidence } = parsed;
  const controller = new AbortController(),
    signal = controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error());
    }, 3000);
  });
  async function check() {
    const context = tracker.getVerificationContext?.();
    const token = await tracker.getVerificationContextToken?.(signal);
    if (tracker.getVerificationContextToken && (typeof token !== "string" || !token.length))
      throw new Error();
    if (
      tracker.getVerificationContext &&
      !((typeof context === "string" && context.length) || Number.isSafeInteger(context))
    )
      throw new Error();
    // SDK false can mean missing data. Only affirmative negative knowledge may orphan.
    let orphan = false;
    const accepted = await beef.verify(
      {
        currentHeight: tracker.currentHeight,
        isValidRootForHeight: async (root, height) => {
          signal.throwIfAborted();
          const ok = await tracker.isValidRootForHeight(root, height, signal);
          if (ok === false && root === evidence.merkleRoot && height === evidence.blockHeight)
            orphan = (await tracker.classifyRejectedRoot?.(root, height, signal)) === "noncanonical";
          return ok === true;
        },
      },
      false,
    );
    if (
      (await tracker.getVerificationContextToken?.(signal)) !== token ||
      tracker.getVerificationContext?.() !== context
    )
      throw new Error();
    signal.throwIfAborted();
    return accepted ? "verified" : orphan ? "noncanonical" : "unavailable";
  }
  let result;
  try {
    result = await Promise.race([check(), deadline]);
  } catch {
    throw new EvidenceError("unavailable");
  } finally {
    clearTimeout(timer);
  }
  if (result !== "verified") throw new EvidenceError(result === "noncanonical" ? result : "unavailable");
  return evidence;
}
