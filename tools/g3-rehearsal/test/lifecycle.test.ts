// The rehearsal itself, against a scripted node (offline: the only `fetch` is the scripted node's):
// the whole journey through every command, and the lost-device drill.
//
// Disposable, never funded test keys in a temp dir. No command reaches a real node and nothing is
// broadcast anywhere: every "broadcast" is a POST to the scripted node in memory.
import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Transaction } from "@bsv/sdk";
import { toHex } from "../../../src/boxsv/core/bytes";
import { deriveKeyId } from "../../../src/boxsv/core/derive";
import { parseBoxScript, type BoxState } from "../../../src/boxsv/core/state";
import type { WalletName } from "../src/backup";
import { loadRehearsalTemplate, manifestOf, RESEAL_MANIFEST_TEXT, SEAL_MANIFEST_TEXT } from "../src/collection";
import type { StepAction } from "../src/store";
import { Rehearsal } from "./support/rehearsal";

/**
 * Every command once, in an order the contract allows (plan.ts): seal needs PACKED, open and list need
 * SEALED, reseal and withdraw need OPENED, claim needs a listed Box. Step 7 transfers a LISTED Box,
 * which is the step rule D22 is read after.
 */
const JOURNEY: readonly (readonly [WalletName, StepAction])[] = [
  ["issuer", "deposit"], ["amy", "seal"], ["amy", "transfer"], ["amy", "open"], ["amy", "reseal"], ["amy", "list"], ["amy", "transfer"],
  ["amy", "list"], ["ben", "claim"], ["ben", "open"], ["ben", "withdraw"], ["ben", "list"], ["ben", "delist"], ["ben", "addValue"],
];
const OWNER_STEPS = JOURNEY.map(([wallet, action], index) => (wallet !== "issuer" && action !== "claim" ? index + 1 : null));

/** The Box's on-chain state in output `vout` of a transaction the scripted node holds. */
function boxState(h: Rehearsal, txid: string, vout = 0): BoxState {
  const tx = Transaction.fromHex(h.node.txHex(txid));
  return parseBoxScript(Uint8Array.from(tx.outputs[vout]!.lockingScript.toBinary()), loadRehearsalTemplate()).state;
}

test("a full scripted lifecycle: every command from deposit to addValue, with the claim and the D22 row", async () => {
  const h = new Rehearsal();
  try {
    const facts = await h.start(800_000, 800_000);
    const payment = h.state().transactions.find((tx) => tx.action === "fund-split")!;
    const paid = Transaction.fromHex(h.node.txHex(payment.txid));
    const amyAddress = facts.addresses.amy;
    expect(toHex(Uint8Array.from(paid.outputs[0]!.lockingScript.toBinary()))).toBe(`76a914${h.node.hash160Of(amyAddress)}88ac`);
    expect(paid.outputs[0]!.satoshis).toBe(800_000);
    expect(paid.outputs[1]!.satoshis).toBe(800_000);

    for (const [wallet, action] of JOURNEY) {
      const before = h.node.posts();
      const code = await h.step(wallet, action);
      expect({ step: action, err: h.lastErr(), code }).toEqual({ step: action, err: "", code: 0 });
      // A step sends exactly one transaction: its own.
      expect(h.node.posts()).toBe(before + 1);
    }

    const amy = await h.open("amy");
    const ben = await h.open("ben");
    try {
      const rows = h.rows();
      const state = h.state();
      const txidOf = (step: number): string => rows[step]!.txid!;
      expect(rows).toHaveLength(JOURNEY.length + 1);
      expect(state.transactions.map((tx) => tx.txid)).toEqual(rows.map((row) => row.txid!));
      expect(state.nextStep).toBe(JOURNEY.length + 1);
      expect(state.pending).toBeNull();
      // The first wallet's line starts at generation 0; the second wallet received the Box at generation 8.
      expect(state.lines).toEqual({ amy: { startGen: "0" }, ben: { startGen: "8" } });
      expect(state.genesisTxid).toBe(txidOf(1));
      expect(new Set(h.node.broadcasts).size).toBe(JOURNEY.length + 1);
      for (const tx of state.transactions) expect(h.node.confirmations(tx.txid)).toBeGreaterThanOrEqual(6);

      // The evidence row of every step, fact by fact.
      expect(rows[0]).toMatchObject({ step: 0, wallet: "issuer", action: "fund-split", outcome: "sent", broadcastOutcome: "accepted", vm: "ACCEPTED", spentOutpoint: null });
      for (const [index, [wallet, action]] of JOURNEY.entries()) {
        const row = rows[index + 1]!;
        const ownerMove = OWNER_STEPS[index] !== null;
        expect({ step: row.step, wallet: row.wallet, action: row.action, outcome: row.outcome, vm: row.vm }).toEqual({
          step: index + 1, wallet, action, outcome: "applied", vm: "ACCEPTED",
        });
        expect(row.txid).toBe(state.transactions[index + 1]!.txid);
        expect(row.generationBefore).toBe(index === 0 ? null : String(index - 1));
        expect(row.generationAfter).toBe(String(index));
        expect(row.bytes).toBe(h.node.txHex(row.txid!).length / 2);
        expect(BigInt(row.feeSats!)).toBeGreaterThan(0n);
        expect(row.satsPerByte).toBe("1.000");
        expect(row.spentOutpoint).toBe(index === 0 ? null : `${txidOf(index)}:0`);
        expect(row.feeOutpoint).toMatch(/^[0-9a-f]{64}:\d+$/);
        expect(row.blockHeight).toBe(h.node.blockOf(row.txid!));
        expect(row.blockHash).toBe(h.node.blockHash(row.blockHeight!));
        expect(row.confirmations).toBeGreaterThanOrEqual(6);
        expect(row.firstSeenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(row.watchStatus).toBe("applied");
        expect(row.broadcastOutcome).toBe("accepted");
        expect(row.broadcastText).toContain("accepted");
        expect(row.explorerUrl).toBe(`https://test.whatsonchain.com/tx/${row.txid}`);
        expect(row.reason).toBeNull();
        expect(row.ledgerState).toBe(ownerMove ? "released" : null);
        if (ownerMove) {
          // The key of the spent generation: its index is that generation minus the one the wallet's line started at.
          const startGen = wallet === "ben" ? 8 : 0;
          expect(row.signingKeyId).toBe(deriveKeyId((wallet === "ben" ? ben : amy).boxSeed!, 0, index - 1 - startGen));
          expect(row.messageDigest).toMatch(/^[0-9a-f]{64}$/);
        } else {
          expect(row.signingKeyId).toBeNull();
          expect(row.messageDigest).toBeNull();
        }
      }

    // The journey's values, as the chain shows them.
      const zero20 = "00".repeat(20);
      expect(facts.firstKeyIds).toEqual({ amy: deriveKeyId(amy.boxSeed!, 0, 0), ben: deriveKeyId(ben.boxSeed!, 0, 0) });
      expect(boxState(h, txidOf(1))).toEqual({ owner: facts.firstKeyIds.amy, phase: 0n, sealNo: 0n, gen: 0n, contentRef: "00".repeat(32), price: 0n, sellerHash: zero20 });
      // every Box transaction rotates the key: after the seal the owner is amy's key 1
      expect(boxState(h, txidOf(2))).toMatchObject({ owner: deriveKeyId(amy.boxSeed!, 0, 1), phase: 1n, sealNo: 1n, gen: 1n, contentRef: manifestOf(SEAL_MANIFEST_TEXT) });
      expect(boxState(h, txidOf(3)).owner).toBe(deriveKeyId(amy.boxSeed!, 0, 2));
      expect(boxState(h, txidOf(4)).phase).toBe(2n);
      expect(boxState(h, txidOf(5))).toMatchObject({ phase: 1n, sealNo: 2n, contentRef: manifestOf(RESEAL_MANIFEST_TEXT) });
      expect(boxState(h, txidOf(6))).toMatchObject({ price: 2500n, sellerHash: amy.hash160 });
      // Rule D22: a move ends the listing.
      expect(rows[7]!.d22).toEqual({ wasListed: true, priceAfter: "0", sellerHashAfter: zero20, listingEnded: true });
      expect(boxState(h, txidOf(7))).toMatchObject({ price: 0n, sellerHash: zero20 });
      expect(boxState(h, txidOf(8))).toMatchObject({ price: 2500n, sellerHash: amy.hash160 });
      // the claim paid amy the price, and moved the Box to ben's first key at generation 8
      const claim = Transaction.fromHex(h.node.txHex(txidOf(9)));
      expect(claim.outputs[1]!.satoshis).toBe(2500);
      expect(toHex(Uint8Array.from(claim.outputs[1]!.lockingScript.toBinary()))).toBe(`76a914${amy.hash160}88ac`);
      expect(boxState(h, txidOf(9))).toMatchObject({ owner: facts.firstKeyIds.ben, gen: 8n, price: 0n, sellerHash: zero20 });
      // withdraw paid ben 500 sats and took them out of the Box: 1,000 -> 500
      const withdraw = Transaction.fromHex(h.node.txHex(txidOf(11)));
      expect(withdraw.outputs[1]!.satoshis).toBe(500);
      expect(toHex(Uint8Array.from(withdraw.outputs[1]!.lockingScript.toBinary()))).toBe(`76a914${ben.hash160}88ac`);
      expect(boxState(h, txidOf(11)).gen).toBe(10n);
      expect(Transaction.fromHex(h.node.txHex(txidOf(11))).outputs[0]!.satoshis).toBe(500);
      expect(boxState(h, txidOf(12))).toMatchObject({ price: 2500n, sellerHash: ben.hash160 });
      expect(rows[13]!.d22?.listingEnded).toBe(true);
      const last = boxState(h, txidOf(14));
      expect(last).toMatchObject({ phase: 2n, sealNo: 2n, gen: 13n, price: 0n, sellerHash: zero20, contentRef: manifestOf(RESEAL_MANIFEST_TEXT) });
      expect(last.owner).toBe(deriveKeyId(ben.boxSeed!, 0, 13 - 8));
      // addValue added 1,000 sats: 500 -> 1,500
      expect(Transaction.fromHex(h.node.txHex(txidOf(14))).outputs[0]!.satoshis).toBe(1500);

      // No secret in any output or public file: not a key, a seed, a WIF or the password.
      const issuer = await h.open("issuer");
      try {
        const secrets = [h.password()];
        for (const wallet of [issuer, amy, ben]) {
          secrets.push(toHex(Uint8Array.from(wallet.key.toArray("be", 32))), wallet.key.toWif(), wallet.key.toWif([0xef]));
          if (wallet.boxSeed) secrets.push(toHex(wallet.boxSeed));
        }
        const publicText = `${h.allOutput()}\n${h.file("state.json")}\n${h.file("evidence.json")}\n${h.file("summary.md")}`;
        for (const secret of secrets) expect({ secret: secret.slice(0, 4), leaked: publicText.includes(secret) }).toEqual({ secret: secret.slice(0, 4), leaked: false });
        expect(publicText).not.toContain("DOGFOODW");
      } finally {
        issuer.destroy();
      }
    // summary.md is the same rows as a table.
    const summary = h.file("summary.md");
    expect(summary.split("\n").filter((line) => line.startsWith("|"))).toHaveLength(rows.length + 2);
    for (const row of rows) expect(summary).toContain(row.txid!);
    expect(h.files()).toEqual(["amy.g3bak", "ben.g3bak", "evidence.json", "issuer.g3bak", "keys", "password.txt", "state.json", "summary.md"]);
    } finally {
      amy.destroy();
      ben.destroy();
    }
  } finally {
    h.cleanup();
  }
}, 240_000);

test("the lost-device drill: with the backups and the password only, the next move is made from the chain", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    expect(await h.step("amy", "seal")).toBe(0);
    expect(await h.step("amy", "list")).toBe(0);
    expect(await h.step("ben", "claim")).toBe(0);
    const deposit = h.state().genesisTxid!;
    const claim = h.rows().at(-1)!.txid!;
    // The device is lost: state file, evidence and key ledger are gone; the backups and the password survive.
    h.loseDevice();
    expect(h.files()).toEqual(["amy.g3bak", "ben.g3bak", "issuer.g3bak", "password.txt"]);
    // Without the chain there is nothing to read the Box's outpoint from, so nothing is signed.
    expect(await h.step("ben", "open")).toBe(1);
    expect(h.lastErr()).toContain("does not record where the Box is");
    expect(h.node.posts()).toBe(5);
    // status --genesis rebuilds the state file from the chain.
    expect(await h.status("--genesis", deposit)).toBe(0);
    expect(h.lastOut()).toContain("recovered from the chain: 4 output(s)");
    expect(h.lastOut()).toContain("ben holds the Box since generation 3");
    expect(h.lastOut()).toContain("amy does not hold the Box");
    expect(h.state()).toMatchObject({
      genesisTxid: deposit, box: { txid: claim, vout: 0 }, lines: { amy: null, ben: { startGen: "3" } }, nextStep: 5, pending: null,
    });
    expect(h.state().transactions.map((tx) => tx.step)).toEqual([1, 2, 3, 4]);
    // And the next move is made: the first key of ben's line, which starts at generation 3. From here the
    // node answers the unspent route in its other documented shape (/unspent/all): the same move is made.
    h.node.unspentShape = "all";
    expect(await h.step("ben", "open", "--genesis", deposit)).toBe(0);
    expect(h.node.posts()).toBe(6);
    const row = h.rows().at(-1)!;
    const ben = await h.open("ben");
    try {
      expect(row).toMatchObject({ step: 5, wallet: "ben", action: "open", outcome: "applied", generationBefore: "3", generationAfter: "4" });
      expect(row.signingKeyId).toBe(deriveKeyId(ben.boxSeed!, 0, 0));
      expect(boxState(h, row.txid!).owner).toBe(deriveKeyId(ben.boxSeed!, 0, 1));
    } finally {
      ben.destroy();
    }
    // amy's line left the Box at the claim: her next key is not the on-chain owner, so she signs nothing.
    expect(await h.step("amy", "transfer")).toBe(1);
    expect(h.lastErr()).toContain("does not hold the Box");
    expect(h.node.posts()).toBe(6);
  } finally {
    h.cleanup();
  }
}, 180_000);

test("a damaged state file is refused, never read as empty; --genesis rebuilds it and agrees with an intact one", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    const deposit = h.state().genesisTxid!;
    const intact = h.state();
    // Damaged: refused without a single request, so nothing can be signed on a guess.
    writeFileSync(join(h.dir, "state.json"), "{ this is not the state file");
    const requests = h.node.requests.length;
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain("refused, not read as empty");
    expect(h.node.requests.length).toBe(requests);
    expect(h.node.posts()).toBe(2);
    // --genesis rebuilds it from the chain, and the rebuilt file says what the lost one said.
    expect(await h.status("--genesis", deposit)).toBe(0);
    expect(h.state()).toMatchObject({ genesisTxid: deposit, box: intact.box, lines: intact.lines, nextStep: intact.nextStep, pending: null });
    // The Box's transactions come back from the chain. The fund-split payment is not part of the Box's
    // history, so a recovered state file does not list it.
    expect(h.state().transactions.map((tx) => tx.txid)).toEqual(intact.transactions.filter((tx) => tx.step >= 1).map((tx) => tx.txid));
    // --genesis on an intact state file walks the chain anyway and changes nothing it did not know.
    expect(await h.step("amy", "seal", "--genesis", deposit)).toBe(0);
    const seal = h.rows().at(-1)!.txid!;
    expect(h.state().box!.txid).toBe(seal);
    expect(h.node.posts()).toBe(3);
    // A state file that is gone altogether, with the evidence file still there: rebuilt the same way,
    // and no evidence row is lost.
    rmSync(join(h.dir, "state.json"));
    expect(await h.status("--genesis", deposit)).toBe(0);
    expect(h.state()).toMatchObject({ genesisTxid: deposit, box: { txid: seal, vout: 0 }, lines: { amy: { startGen: "0" }, ben: null }, pending: null });
    expect(h.rows().at(-1)!.txid).toBe(seal);
    expect(h.node.posts()).toBe(3);
  } finally {
    h.cleanup();
  }
}, 120_000);
