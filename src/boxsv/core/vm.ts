import { bsv, DEFAULT_FLAGS } from "scryptlib";

// The interop gate: transactions the wallet builds are run against the pinned compiled contract in the
// Script VM (scryptlib 2.2.6, the compiler the artifact was built with), with the same UTXO boundary
// and rule flags as the research harness (vault/qps2/lib.js verifyObserved): round-trip serialize,
// duplicate-input check, parents supplied by the caller (never an attacker-selected locking script), a
// fresh Interpreter per input, overspend check.
//
// As in the harness (lib.js lines 18-19), the interpreter's element-size limits are lifted:
// `bsv.Script.Interpreter.MAX_SCRIPT_ELEMENT_SIZE = MAXIMUM_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER`.
// A 37 KB Box script and its sighash preimage are single script elements; BSV removed the 520-byte
// element limit at Genesis (it survives only as relay policy), so the consensus VM accepts them. A
// node's standardness policy is NOT modelled here: that is a gap this gate does not close.

const I = bsv.Script.Interpreter as unknown as Record<string, number | undefined>;
const Limits = bsv.Script.Interpreter as unknown as Record<string, number>;
Limits.MAX_SCRIPT_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER;
Limits.MAXIMUM_ELEMENT_SIZE = Number.MAX_SAFE_INTEGER;
export const RULE_FLAGS: number = DEFAULT_FLAGS & ~((I.SCRIPT_VERIFY_MINIMALDATA ?? 0) | (I.SCRIPT_VERIFY_CLEANSTACK ?? 0) | (I.SCRIPT_VERIFY_NULLFAIL ?? 0)
  | (I.SCRIPT_VERIFY_LOW_S ?? 0) | (I.SCRIPT_VERIFY_NULLDUMMY ?? 0) | (I.SCRIPT_VERIFY_MINIMALIF ?? 0));

export interface VmResult {
  success: boolean;
  error: string | null;
  /** Lock-script chunk index and opcode where the script died: the "named check" of a rejection. */
  pc: number | null;
  opcode: string | null;
  input: number | null;
  inputs: { input: number; lockBytes: number; unlockBytes: number; unlockChunks: number }[];
}

/** Runs every input of a serialised transaction. `parentsHex` are the raw parent transactions. */
export function verifyInVm(txHex: string, parentsHex: string[]): VmResult {
  const tx = new bsv.Transaction(new bsv.Transaction(txHex).uncheckedSerialize());
  const parents = parentsHex.map((hex) => new bsv.Transaction(hex));
  const inputs: VmResult["inputs"] = [];
  const seen = new Set<string>();
  let incoming = 0;
  const fail = (error: string, input: number | null, pc: number | null = null, opcode: string | null = null): VmResult => ({ success: false, error, pc, opcode, input, inputs });
  for (let i = 0; i < tx.inputs.length; i++) {
    const input = tx.inputs[i];
    const id = input.prevTxId.toString("hex");
    const ref = `${id}:${input.outputIndex}`;
    if (seen.has(ref)) return fail("duplicate input", i);
    seen.add(ref);
    const parent = parents.find((p) => p.id === id);
    const output = parent && parent.outputs[input.outputIndex];
    if (!output) return fail("unknown outpoint", i);
    incoming += output.satoshis;
    const vm = new bsv.Script.Interpreter();
    inputs.push({ input: i, lockBytes: output.script.toBuffer().length, unlockBytes: input.script.toBuffer().length, unlockChunks: input.script.chunks.length });
    // As the research harness traces it (lib.js verifyTraced): evaluate() calls the step callback for the
    // failing step too, so the last step seen in the lock script is the failing opcode. pc = chunk index
    // of the lock script, which is the "named check" address the published evidence records.
    const trace: { last: { pc: number; opcode: string } | null } = { last: null };
    const step = vm as unknown as { _callbackStep: (s: { pc: number; opcode: { toString(): string; toNumber(): number }; fExec: boolean }) => void; script: unknown };
    step._callbackStep = (s) => {
      if (step.script === output.script) trace.last = { pc: s.pc, opcode: opName(s.opcode) };
    };
    const ok = vm.verify(input.script, output.script, tx, i, RULE_FLAGS, new bsv.crypto.BN(output.satoshis));
    if (!ok) return fail(vm.errstr ?? "script failed", i, trace.last?.pc ?? null, trace.last?.opcode ?? null);
  }
  if (tx.outputs.reduce((n, o) => n + o.satoshis, 0) > incoming) return fail("overspend", null);
  return { success: true, error: null, pc: null, opcode: null, input: null, inputs };
}

function opName(op: { toString(): string; toNumber(): number }): string {
  try { return op.toString(); } catch { return `OP_${op.toNumber()}`; }
}
