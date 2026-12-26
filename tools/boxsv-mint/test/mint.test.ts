// The proof of the dry run: three Boxes of the rehearsal collection are built with the wallet core's
// own code and disposable keys, every transaction is accepted by the pinned compiled contract in the
// Script VM, the Box states are what the mint sequence says, and the plan's totals are the sums of the
// built moves. Nothing is sent; nothing here is funded; every key is disposable and dies with its folder.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Transaction, UnlockingScript } from "@bsv/sdk";
import { sha256, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { KeyLedger } from "../../../src/boxsv/core/ledger";
import { parseBoxScript, recogniseBox } from "../../../src/boxsv/core/state";
import { verifyInVm } from "../../../src/boxsv/core/vm";
import { moveSums, planHashOf, type MintPlan, type PlanMove } from "../src/planfile";
import { loadDescriptorFile } from "../src/descriptor";
import { openWallet } from "../src/wallet";
import { FIXTURE_DESCRIPTOR, G3_DESCRIPTOR, TEST_PASSWORD, buildArgs, filesUnder, fixtureContentRef, planArgs, planHashAgain, readPlan, runCli, workdir } from "./support/harness";
import { MOVE_UNLOCK_LAYOUT, locateChecks, publicElement, signatureElement } from "./support/checks";

const HEX64 = /^[0-9a-f]{64}$/;
/** The template pinned to the rehearsal collection (network 01): what its Boxes are checked against. */
const template = loadDescriptorFile(G3_DESCRIPTOR).template;

const movesOf = (plan: MintPlan): PlanMove[] => plan.boxes.flatMap((box) => [box.deposit, box.seal, box.list].filter((move): move is PlanMove => move !== null));
const parentOf = (plan: MintPlan, move: PlanMove): string[] => (move.action === "deposit" ? [] : [plan.boxes.find((box) => box.n === move.n)![move.action === "seal" ? "deposit" : "seal"].txHex!, plan.splits.find((split) => split.txid === move.coin.txid)!.txHex!]);

describe("build: three Boxes of the rehearsal collection (testnet descriptor, disposable keys)", () => {
  let dir = "";
  let cleanup = () => {};
  let run: Awaited<ReturnType<typeof runCli>>;
  let plan: MintPlan;
  beforeAll(async () => {
    ({ dir, cleanup } = await workdir());
    run = await runCli(buildArgs(dir));
    if (run.exit === 0) plan = readPlan(join(dir, "build.json"));
  }, 300_000);
  afterAll(() => cleanup());

  test("the command did what it says: exit 0, two files written, and it says that nothing is sent", () => {
    expect(run.exit).toBe(0);
    expect(run.text).toContain("Nothing is sent.");
    expect(filesUnder(dir)).toContain("build.json");
    expect(filesUnder(dir)).toContain("build.md");
    expect(plan.mode).toBe("build");
    expect(plan.dryRun.nothingSent).toBe(true);
    expect(plan.collection.collectionId).toBe("47981964fd629511d9bec0b66dcaf6b80ae57119455e75526e778c8007c0f64b");
  });

  test("six moves were built: a deposit and a seal per Box, no list", () => {
    expect(plan.boxes.map((box) => box.n)).toEqual([1, 2, 3]);
    for (const box of plan.boxes) {
      expect(box.list).toBeNull();
      expect(box.boxId).toMatch(HEX64);
      expect(box.line).toBe(box.n - 1);
      expect(box.keyIds).toHaveLength(3);
      expect(new Set(box.keyIds).size).toBe(3);
      expect(box.deposit.targetKeyId).toBe(box.keyIds[0]);
      expect(box.seal.targetKeyId).toBe(box.keyIds[1]);
      expect(box.seal.signingKeyId).toBe(box.keyIds[0]);
      expect(box.deposit.signingKeyId).toBeNull();
      expect(box.deposit.contentRef).toBeNull();
      expect(box.seal.contentRef).toBe(fixtureContentRef(box.n));
      expect(box.contentRef).toBe(fixtureContentRef(box.n));
      expect(box.seal.messageDigest).toMatch(HEX64);
    }
    expect(plan.boxes[0]!.boxId).toBe("a569bb06ccfad7c08d34ff84edc690ba187524c41226ad491d037fe179315550");
  });

  test("every transaction was accepted by the pinned compiled contract in the Script VM", () => {
    const moves = movesOf(plan);
    expect(moves).toHaveLength(6);
    for (const move of moves) {
      expect(move.vm).toBe("ACCEPTED");
      expect(move.txid).toMatch(HEX64);
      expect(move.txHex).toMatch(/^[0-9a-f]+$/);
      expect(move.txHex!.length / 2).toBe(move.bytes);
      // run again, independently of what the build recorded
      const again = verifyInVm(move.txHex!, [plan.splits.find((split) => split.txid === move.coin.txid)!.txHex!, ...parentOf(plan, move)]);
      expect({ action: move.action, n: move.n, error: again.error, input: again.input }).toEqual({ action: move.action, n: move.n, error: null, input: null });
    }
    const split = plan.splits[0]!;
    expect(verifyInVm(split.txHex!, []).success).toBe(false); // its input (the never-funded root) is not in the plan's bytes
  });

  test("the split is one ordinary P2PKH transaction with one coin per move, and the root is the bill's coin", () => {
    expect(plan.splits).toHaveLength(1);
    const split = plan.splits[0]!;
    expect(split.coins).toBe(6);
    expect(split.bytes).toBe(split.txHex!.length / 2);
    // the fee was quoted on the longest transaction of this shape and never exceeds it
    expect(BigInt(split.feeSats) >= BigInt(split.bytes)).toBe(true);
    expect(BigInt(split.feeSats) <= BigInt(split.bytes) + 107n).toBe(true);
    expect(split.changeSats).toBe("1000");
    // build ran the split through the Script VM too, with the never-funded root as its parent
    expect(split.vm).toBe("ACCEPTED");
    expect(run.text).toMatch(/split 1: [0-9a-f]{64}, \d+ bytes, fee \d+ sats, 6 coins, change 1000 sats - Script VM ACCEPTED/);
    expect(plan.root.label).toBe("root");
    expect(plan.root.txid).toMatch(HEX64);
    expect(BigInt(plan.totals.issuerNeedsSats)).toBe(BigInt(plan.totals.coinsSats) + BigInt(plan.totals.splitFeeSats) + 1000n);
  });

  test("each Box output says what the mint sequence says: PACKED then SEALED with the manifest", () => {
    for (const box of plan.boxes) {
      const deposit = Transaction.fromHex(box.deposit.txHex!);
      const seal = Transaction.fromHex(box.seal.txHex!);
      const born = parseBoxScript(Uint8Array.from(deposit.outputs[0]!.lockingScript.toBinary()), template);
      const sealed = parseBoxScript(Uint8Array.from(seal.outputs[0]!.lockingScript.toBinary()), template);
      expect(recogniseBox(born, template).official).toBe(true);
      expect(recogniseBox(sealed, template).official).toBe(true);
      expect({ owner: born.state.owner, phase: born.state.phase, sealNo: born.state.sealNo, gen: born.state.gen, price: born.state.price }).toEqual({ owner: box.keyIds[0], phase: 0n, sealNo: 0n, gen: 0n, price: 0n });
      expect({ owner: sealed.state.owner, phase: sealed.state.phase, sealNo: sealed.state.sealNo, gen: sealed.state.gen, contentRef: sealed.state.contentRef }).toEqual({ owner: box.keyIds[1], phase: 1n, sealNo: 1n, gen: 1n, contentRef: fixtureContentRef(box.n) });
      expect(born.identity.boxId).toBe(box.boxId);
      expect(sealed.identity.boxId).toBe(box.boxId);
      expect(born.identity.collectionId).toBe(plan.collection.collectionId);
      // the seal spends the deposit's Box output
      expect(String(seal.inputs[0]!.sourceTransaction ? seal.inputs[0]!.sourceTransaction.id("hex") : seal.inputs[0]!.sourceTXID ?? "")).toBe(box.deposit.txid!);
      expect(seal.inputs[0]!.sourceOutputIndex).toBe(0);
      expect(deposit.outputs[0]!.satoshis).toBe(1000);
      expect(seal.outputs[0]!.satoshis).toBe(1000);
    }
  });

  test("the plan's totals are the sums of the built moves", () => {
    const sums = moveSums(plan.boxes);
    expect(plan.totals.moves).toBe(sums.moves);
    expect(plan.totals.bytes).toBe(sums.bytes);
    expect(plan.totals.feeSats).toBe(sums.feeSats.toString());
    expect(plan.totals.coinsSats).toBe(sums.coinsSats.toString());
    expect(plan.totals.boxes).toBe(3);
    expect(plan.totals.boxValueSats).toBe("3000");
    expect(plan.totals.changeReturnedSats).toBe(String(6 * 1000 + 1000));
    for (const move of movesOf(plan)) {
      expect(move.changeSats).toBe("1000");
      expect(BigInt(move.coin.satoshis)).toBe(BigInt(move.feeSats) + 1000n + (move.action === "deposit" ? 1000n : 0n));
    }
  });

  test("the plan hash commits to every byte of the plan", () => {
    expect(plan.planHash).toMatch(HEX64);
    expect(planHashAgain(plan)).toBe(plan.planHash);
    expect(run.text).toContain(plan.planHash);
  });

  test("the one-time keys are recorded as signed in the workdir's ledger, never released", () => {
    const ledger = KeyLedger.open(dir);
    for (const box of plan.boxes) {
      const record = ledger.retrieve(box.keyIds[0])!.record;
      expect(record.state).toBe("signed");
      expect(record.intentId).toBe(`boxsv-mint-${box.n}-seal`);
      expect(ledger.retrieve(box.keyIds[1])).toBeNull();
      expect(ledger.isConsumed(box.keyIds[0])).toBe(true);
    }
    expect(filesUnder(dir, "keys").length).toBeGreaterThan(0);
  });

  test("no secret is in any output: no WIF, no pay key, no box seed, no password", () => {
    const wallet = openWallet(dir, TEST_PASSWORD, "testnet");
    const wif = wallet.key.toWif();
    const payKey = wallet.key.toHex();
    const seed = toHex(wallet.boxSeed);
    expect(seed).not.toBe("00".repeat(32));
    wallet.destroy();
    const outputs = [JSON.stringify(plan), readFileSync(join(dir, "build.md"), "utf8"), run.text].join("\n");
    for (const secret of [wif, payKey, seed, TEST_PASSWORD]) expect(outputs.includes(secret)).toBe(false);
    expect(outputs).toContain("Nothing is sent");
  });

  test("verify passes on the built plan, with the descriptor and without it", async () => {
    const withDescriptor = await runCli(["verify", "--plan", join(dir, "build.json"), "--descriptor", G3_DESCRIPTOR]);
    expect(withDescriptor.exit).toBe(0);
    expect(withDescriptor.text).toContain("7 transactions accepted");
    expect(withDescriptor.text).toContain(plan.planHash);
    const without = await runCli(["verify", "--plan", join(dir, "build.json")]);
    expect(without.exit).toBe(0);
  });
});

describe("plan quotes what build then measures", () => {
  let dir = "";
  let cleanup = () => {};
  let planAloneHadNoLedger = false;
  let filesAfterPlan: string[] = [];
  beforeAll(async () => {
    ({ dir, cleanup } = await workdir());
    const quoted = await runCli(planArgs(dir));
    if (quoted.exit !== 0) throw new Error(quoted.text);
    planAloneHadNoLedger = filesUnder(join(dir, "keys")).length === 0;
    // Sorted: readdir order differs by OS (Linux lists password.txt before issuer.disposable).
    filesAfterPlan = filesUnder(dir).sort();
    const built = await runCli(buildArgs(dir));
    if (built.exit !== 0) throw new Error(built.text);
  }, 300_000);
  afterAll(() => cleanup());

  test("plan signs nothing: no transaction, no ledger record; build then measures fees equal to the quotes", () => {
    const quoted = readPlan(join(dir, "plan.json"));
    const built = readPlan(join(dir, "build.json"));
    expect(quoted.mode).toBe("plan");
    expect(planAloneHadNoLedger).toBe(true);
    expect(filesAfterPlan).toEqual(["issuer.disposable", "password.txt", "plan.json", "plan.md"]);
    for (const move of movesOf(quoted)) {
      expect(move.txid).toBeNull();
      expect(move.txHex).toBeNull();
      expect(move.vm).toBeNull();
    }
    for (const [qb, bb] of quoted.boxes.map((box, i) => [box, built.boxes[i]!] as const)) {
      expect(qb.boxId).toBe(bb.boxId);
      expect(qb.keyIds).toEqual(bb.keyIds);
      for (const action of ["deposit", "seal", "list"] as const) {
        const q = qb[action];
        const b = bb[action];
        if (q === null || b === null) { expect(q).toBe(b); continue; }
        expect(q.feeSats).toBe(b.feeSats);
        expect(BigInt(b.bytes) <= BigInt(q.bytes)).toBe(true);
        expect(q.coin.satoshis).toBe(b.coin.satoshis);
      }
    }
    expect(quoted.totals.feeSats).toBe(built.totals.feeSats);
    expect(quoted.totals.issuerNeedsSats).toBe(built.totals.issuerNeedsSats);
    expect(quoted.planHash).not.toBe(built.planHash);
    // the plan hash is unique to one build with one wallet; the intent hash is what both runs share
    expect(quoted.intentHash).toMatch(HEX64);
    expect(quoted.intentHash).toBe(built.intentHash);
  });

  test("the intent hash does not depend on the wallet: another disposable wallet, same intent, same intent hash, another plan hash", async () => {
    const other = await workdir();
    try {
      const run = await runCli(buildArgs(other.dir, [], "1-3"));
      expect(run.exit, run.text).toBe(0);
      const builtHere = readPlan(join(other.dir, "build.json"));
      const built = readPlan(join(dir, "build.json"));
      expect(builtHere.issuerWallet.payHash160).not.toBe(built.issuerWallet.payHash160);
      expect(builtHere.intentHash).toBe(built.intentHash);
      expect(builtHere.planHash).not.toBe(built.planHash);
      // build prints the hash of the file as written, the value a funded run's owner approves
      expect(run.text).toMatch(/file sha256 [0-9a-f]{64} \(of /);
      const fileHash = toHex(sha256(utf8(readFileSync(join(other.dir, "build.json"), "utf8"))));
      expect(run.text).toContain(`file sha256 ${fileHash}`);
    } finally {
      other.cleanup();
    }
  }, 300_000);
});

describe("tampered transactions are rejected, each at its named check", () => {
  const EVIDENCE = "testdata/boxsv/qps2-evidence.json";
  interface Rule { success: boolean; error: string; pc: number; opcode: string }
  const negatives = new Map<string, { rule: Rule; check: string }>(
    (JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "..", EVIDENCE), "utf8")) as { negatives: { id: string; rule: Rule; check: string }[] }).negatives.map((n) => [n.id, { rule: n.rule, check: n.check }]),
  );

  /** The seal of Box 1 of a fresh one-Box build, with its parents, its spent lock script and the check locator of that script. */
  async function builtSeal() {
    const { dir, cleanup } = await workdir();
    const built = await runCli(buildArgs(dir, [], "1"));
    expect(built.exit, built.text).toBe(0);
    const plan = readPlan(join(dir, "build.json"));
    const seal = plan.boxes[0]!.seal;
    const depositHex = plan.boxes[0]!.deposit.txHex!;
    const splitHex = plan.splits[0]!.txHex!;
    const spent = Transaction.fromHex(depositHex).outputs[0]!.lockingScript!.toHex();
    return { dir, cleanup, plan, seal, parents: [depositHex, splitHex], locator: locateChecks(spent) };
  }

  /** The seal transaction with one bit of its Box-input unlock flipped, as the Script VM judges it. */
  function flipped(seal: PlanMove, parents: string[], offset: number, bit: number) {
    const tx = Transaction.fromHex(seal.txHex!);
    const unlock = Uint8Array.from(tx.inputs[0]!.unlockingScript!.toBinary());
    const at = offset < 0 ? unlock.length + offset : offset;
    unlock[at] = (unlock[at] ?? 0) ^ (1 << bit);
    tx.inputs[0]!.unlockingScript = UnlockingScript.fromHex(toHex(unlock));
    return { tampered: tx.toHex(), result: verifyInVm(tx.toHex(), parents) };
  }

  test("a malformed unlock is rejected by the Script VM (the ABI selector byte changed), and verify refuses the plan", async () => {
    const { dir, cleanup, seal, parents } = await builtSeal();
    try {
      const { tampered, result } = flipped(seal, parents, -1, 0);
      expect(verifyInVm(seal.txHex!, parents).success).toBe(true);
      expect(result.success).toBe(false);
      // OP_1 is the claim selector: the claim path reads a push the unlock does not have, so the script
      // fails to parse. Determined by running the VM on 2026-12-25; there is no named check for it.
      expect(result.pc).toBeNull();
      expect(result.error).toContain("Length of push value");
      // a plan file edited by one byte fails the hash check
      const plan = readPlan(join(dir, "build.json"));
      plan.boxes[0]!.seal.txHex = tampered;
      writeFileSync(join(dir, "tampered.json"), `${JSON.stringify(plan, null, 2)}\n`);
      const first = await runCli(["verify", "--plan", join(dir, "tampered.json")]);
      expect(first.exit).toBe(1);
      expect(first.text).toContain("the plan hash is");
      // and if the hash is recomputed over the tampered bytes, the Script VM still rejects the seal
      const { planHash: _ignored, ...body } = plan;
      const rehashed = { ...body, planHash: planHashOf(body) };
      writeFileSync(join(dir, "rehashed.json"), `${JSON.stringify(rehashed, null, 2)}\n`);
      const second = await runCli(["verify", "--plan", join(dir, "rehashed.json")]);
      expect(second.exit).toBe(1);
      expect(second.text).toContain("REJECTED by the pinned contract");
    } finally {
      cleanup();
    }
  }, 300_000);

  test("(a) one flipped bit in a signature push: Lamport bit <element>, the core's own vector N26", async () => {
    const { cleanup, seal, parents, locator } = await builtSeal();
    try {
      expect(locator.loop).toHaveLength(256);
      expect(locator.keyId).toBe(13302);
      expect(locator.loop[0]).toBe(13391);
      expect(locator.loop[7]).toBe(13622);
      const cases: [element: number, bit: number][] = [[7, 7], [0, 0], [200, 3]];
      for (const [element, bit] of cases) {
        const { result } = flipped(seal, parents, signatureElement(element), bit);
        expect(result.success, `signature element ${element}`).toBe(false);
        expect(result.error).toBe("SCRIPT_ERR_EQUALVERIFY");
        expect(result.opcode).toBe("OP_EQUALVERIFY");
        expect(result.pc).toBe(locator.loop[element]);
        expect(locator.label(result.pc, result.error)).toBe(`Lamport bit ${element}`);
      }
      // the same check the pinned evidence records for one corrupted signature element (bit 7)
      const n26 = negatives.get("N26")!;
      const { result } = flipped(seal, parents, signatureElement(7), 7);
      expect({ error: result.error, opcode: result.opcode }).toEqual({ error: n26.rule.error, opcode: n26.rule.opcode });
      expect(locator.label(result.pc, result.error)).toBe(n26.check);
    } finally {
      cleanup();
    }
  }, 300_000);

  test("(b) one flipped bit in a public-key element: the Lamport key id check, the core's vectors N06/N07/N27", async () => {
    const { cleanup, seal, parents, locator } = await builtSeal();
    try {
      for (const element of [0, 300, 511]) {
        const { result } = flipped(seal, parents, publicElement(element), element % 8);
        expect(result.success, `public element ${element}`).toBe(false);
        expect(result.error).toBe("SCRIPT_ERR_EQUALVERIFY");
        expect(result.opcode).toBe("OP_EQUALVERIFY");
        expect(result.pc).toBe(locator.keyId);
        expect(locator.label(result.pc, result.error)).toBe("Lamport key id");
        for (const id of ["N06", "N07", "N27"]) {
          const vector = negatives.get(id)!;
          expect({ error: result.error, opcode: result.opcode, pc: result.pc }).toEqual({ error: vector.rule.error, opcode: vector.rule.opcode, pc: vector.rule.pc });
          expect(locator.label(result.pc, result.error)).toBe(vector.check);
        }
      }
    } finally {
      cleanup();
    }
  }, 300_000);

  test("(c) one flipped bit in the target witness: a Lamport bit (the digest changed), the core's vector N22", async () => {
    const { cleanup, seal, parents, locator } = await builtSeal();
    try {
      const n22 = negatives.get("N22")!;
      expect(locator.label(n22.rule.pc, n22.rule.error)).toBe(n22.check);
      for (const byte of [0, 12, 31]) {
        const { result } = flipped(seal, parents, MOVE_UNLOCK_LAYOUT.target + 1 + byte, byte % 8);
        expect(result.success, `target byte ${byte}`).toBe(false);
        expect(result.error).toBe(n22.rule.error);
        expect(result.opcode).toBe(n22.rule.opcode);
        // which bit fails depends on the digest (the key is fresh every run); it is one of the 256 assertions
        expect(result.pc).not.toBeNull();
        expect(locator.loop).toContain(result.pc!);
        expect(locator.label(result.pc!, result.error)).toMatch(/^Lamport bit \d{1,3}$/);
      }
    } finally {
      cleanup();
    }
  }, 300_000);

  test("(d) one flipped bit in the manifest witness: the outputs rebuild, the core's vector N24", async () => {
    const { cleanup, seal, parents, locator } = await builtSeal();
    try {
      const n24 = negatives.get("N24")!;
      const { result } = flipped(seal, parents, MOVE_UNLOCK_LAYOUT.manifest + 1, 0);
      expect(result.success).toBe(false);
      expect(result.pc).toBe(n24.rule.pc);
      expect({ error: result.error, opcode: result.opcode }).toEqual({ error: n24.rule.error, opcode: n24.rule.opcode });
      expect(locator.label(result.pc!, result.error)).toBe(n24.check);
    } finally {
      cleanup();
    }
  }, 300_000);
});

describe("a sale offer is a third move", () => {
  test("with --list-price, each Box gets deposit, seal and list at that price, paid to the issuer", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const run = await runCli(buildArgs(dir, ["--list-price", "2500"], "1"));
      expect(run.exit).toBe(0);
      const plan = readPlan(join(dir, "build.json"));
      const box = plan.boxes[0]!;
      expect(box.list).not.toBeNull();
      expect(box.list!.vm).toBe("ACCEPTED");
      expect(box.list!.price).toBe("2500");
      expect(box.list!.sellerHash).toBe(plan.issuerWallet.payHash160);
      expect(box.list!.signingKeyId).toBe(box.keyIds[1]);
      expect(box.list!.targetKeyId).toBe(box.keyIds[2]);
      const listed = parseBoxScript(Uint8Array.from(Transaction.fromHex(box.list!.txHex!).outputs[0]!.lockingScript.toBinary()), template);
      expect({ price: listed.state.price, seller: listed.state.sellerHash, owner: listed.state.owner, gen: listed.state.gen }).toEqual({ price: 2500n, seller: plan.issuerWallet.payHash160, owner: box.keyIds[2], gen: 2n });
      expect(plan.totals.moves).toBe(3);
      expect(plan.parameters.movesPerBox).toBe(3);
      const verified = await runCli(["verify", "--plan", join(dir, "build.json")]);
      expect(verified.exit).toBe(0);
    } finally {
      cleanup();
    }
  }, 300_000);
});

describe("the lib.js fixture collection (network 00) builds too", () => {
  test("Box #1 of the fixture: its Box ID is the suite's literal", async () => {
    const { dir, cleanup } = await workdir();
    try {
      const run = await runCli(["build", "--workdir", dir, "--descriptor", FIXTURE_DESCRIPTOR, "--content", join(import.meta.dir, "fixtures", "content-fixture.json"), "--boxes", "1", "--box-value", "1000", "--fee-rate", "1"]);
      expect(run.exit).toBe(0);
      const plan = readPlan(join(dir, "build.json"));
      expect(plan.boxes[0]!.boxId).toBe("ab44aef9778e395f43aa3fdb98e546a1cbdb10eea1de6f8c061380d0c61e928e");
      expect(plan.boxes[0]!.seal.vm).toBe("ACCEPTED");
      expect(plan.collection.networkName).toBe("fixture");
    } finally {
      cleanup();
    }
  }, 300_000);
});
