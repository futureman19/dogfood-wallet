// The refusals: everything that must stop before anything is signed or sent, and the rule that a
// transaction is broadcast exactly once, whatever the node answers. Offline: a scripted node, a fake
// clock, temp dirs, disposable never funded test keys. Nothing here opens a socket.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { toHex } from "../../../src/boxsv/core/bytes";
import { hash160Of } from "../../../src/boxsv/core/build";
import { verifyInVm } from "../../../src/boxsv/core/test-support/chain";
import { chooseFeeInput } from "../src/fund";
import { openNode } from "../src/node";
import { BASE, fakeTxid } from "./support/fake-node";
import { Rehearsal } from "./support/rehearsal";

const S = (hex: string): string => `${hex.slice(0, 8)}…${hex.slice(-4)}`;

/** Why a fee candidate was passed over, without its outpoint. */
function why(line: string): string {
  if (line.includes("a 1-sat output")) return "1-sat";
  if (line.includes("not a P2PKH output of this key")) return "not this key's P2PKH";
  if (line.includes("not in a block yet")) return "not in a block";
  if (line.includes("could not be read")) return "unreadable";
  if (line.includes("carries")) return "another value than the list said";
  if (line.includes("does not answer that it is unspent")) return "spent";
  return line;
}

/** The transaction the step POSTed with the fee input's signature removed. */
function withoutFeeSignature(txHex: string): string {
  const tx = Transaction.fromHex(txHex);
  tx.inputs[tx.inputs.length - 1]!.unlockingScript = new UnlockingScript();
  return tx.toHex();
}

test("a spent outpoint stops the step at the chain gate: nothing is signed", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    const box = h.state().box!;
    // Another transaction spent the Box output after the state file was written.
    h.node.racer(box.txid, box.vout);
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain(`stopped at (d): the chain does not answer that the Box output ${S(box.txid)}:0 is unspent (answer: spent)`);
    expect(h.lastErr()).toContain("status --genesis <deposit txid>");
    expect(h.lastErr()).toContain("Nothing was signed");
    expect(h.node.posts()).toBe(2);
    expect(h.has("keys")).toBe(false);
    expect(h.rows().at(-1)).toMatchObject({ step: 2, wallet: "amy", action: "seal", outcome: "stopped at (d)", txid: null, signingKeyId: null, broadcastOutcome: null });
    expect(h.state().nextStep).toBe(2);
  } finally {
    h.cleanup();
  }
}, 60_000);

test("too few confirmations, a wallet that is not the on-chain owner and a refused plan stop before anything is signed", async () => {
  const h = new Rehearsal();
  try {
    const facts = await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit", "--min-confirmations", "1")).toBe(0);
    const deposit = h.state().genesisTxid!;
    expect(h.node.confirmations(deposit)).toBeLessThan(6);
    // (d) the confirmations the chain shows are what counts, not the state file's word that the step applied.
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain("stopped at (d): the transaction holding the Box has");
    expect(h.lastErr()).toContain("6 are needed before anything is signed. Nothing was signed");
    for (let i = 0; i < 6; i++) h.node.mine();
    // (d) a wallet whose key line never received the Box.
    expect(await h.step("ben", "seal")).toBe(1);
    expect(h.lastErr()).toContain("stopped at (d): ben's key line does not hold the Box: it never received it, or it no longer holds it. Nothing was signed");
    // (d) a state file that claims ben holds the Box cannot make him the on-chain owner: the one-time protection.
    const forged = h.state();
    forged.lines.ben = { startGen: "0" };
    writeFileSync(join(h.dir, "state.json"), JSON.stringify(forged));
    expect(await h.step("ben", "seal")).toBe(1);
    expect(h.lastErr()).toContain("is not the Box's on-chain owner");
    expect(h.lastErr()).toContain("this wallet does not hold the Box. Nothing was signed");
    // The chain rebuilds the state file without the forged line.
    expect(await h.status("--genesis", deposit)).toBe(0);
    expect(h.state().lines).toEqual({ amy: { startGen: "0" }, ben: null });
    // (f) the wallet policy refuses a plan the contract's phase rules do not allow: open needs a SEALED Box.
    expect(await h.step("amy", "open")).toBe(1);
    expect(h.lastErr()).toContain("stopped at (f): the wallet policy refused the plan");
    expect(h.node.posts()).toBe(2);
    expect(h.has("keys")).toBe(false);
    expect(h.rows().filter((row) => row.outcome.startsWith("stopped")).map((row) => row.outcome)).toEqual([
      "stopped at (d)", "stopped at (d)", "stopped at (d)", "stopped at (f)",
    ]);
    // Nothing above touched the Box: the right action still goes through.
    expect(await h.step("amy", "seal")).toBe(0);
    expect(h.node.posts()).toBe(3);
    expect(h.state().box!.txid).toBe(h.rows().at(-1)!.txid!);
    expect(facts.firstKeyIds.amy).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    h.cleanup();
  }
}, 90_000);

test("the fee input is the largest confirmed P2PKH output of the wallet's own key, whatever else the list offers", async () => {
  const h = new Rehearsal();
  // What the node's list offers amy besides her own outputs: kept for the run through the real command.
  const offered: { tx_hash: string; tx_pos: number; value: number }[] = [];
  /** The transaction of her newest output. */
  let newest = "";
  try {
    await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    const payment = h.state().transactions[0]!;
    const amy = await h.open("amy");
    try {
      // No block is mined as time passes: the test decides what is in a block.
      h.node.autoMine = false;
      const boxScript = toHex(Uint8Array.from(Transaction.fromHex(h.node.txHex(h.state().genesisTxid!)).outputs[0]!.lockingScript.toBinary()));
      const boxShaped = h.node.mineScriptOutput(boxScript, 5_000_000);
      const lying = h.node.fundHash160(amy.hash160, 2_000);
      const stranger = h.node.fundHash160("11".repeat(20), 1_500_000);
      const unconfirmed = h.node.mempoolPay(amy.hash160, 1_100_000);
      newest = unconfirmed.txid;
      const boxRow = { tx_hash: boxShaped.txid, tx_pos: 0, value: 5_000_000 };
      const strangerRow = { tx_hash: stranger.txid, tx_pos: 0, value: 1_500_000 };
      offered.push(boxRow, strangerRow);
      // The node's list for amy's address, largest first. Every row but hers is a problem: a Box-shaped
      // output, another key's output, her own output that is not in a block, one whose row lies about
      // its value, and one whose transaction the node does not have.
      h.node.overrides.push((method, url) => (method === "GET" && url === `${BASE}/address/${amy.address}/unspent`
        ? new Response(JSON.stringify([
          boxRow, strangerRow, { tx_hash: unconfirmed.txid, tx_pos: 0, value: 1_100_000 },
          { tx_hash: lying.txid, tx_pos: 0, value: 990_000 }, { tx_hash: fakeTxid("unknown"), tx_pos: 0, value: 950_000 },
          { tx_hash: payment.txid, tx_pos: 0, value: 800_000 },
        ]))
        : undefined));
      const node = openNode({ fetchFn: h.node.fetchLike(), sleep: h.node.clock.sleep, now: h.node.clock.now });
      const choice = await chooseFeeInput(node.reader, node.fetch, amy.key, amy.address);
      expect({ txid: choice.coin.txid, vout: choice.coin.vout, value: choice.coin.value }).toEqual({ txid: payment.txid, vout: 0, value: 800_000n });
      expect(choice.skipped.map(why)).toEqual(["not this key's P2PKH", "not this key's P2PKH", "not in a block", "another value than the list said", "unreadable"]);
      expect(choice.skipped[0]).toContain(`${S(boxShaped.txid)}:0 (5000000 sats): not a P2PKH output of this key`);
      expect(choice.skipped[1]).toContain(`${S(stranger.txid)}:0 (1500000 sats): not a P2PKH output of this key`);
      expect(choice.skipped[2]).toContain(`${S(unconfirmed.txid)}:0 (1100000 sats): known to the node, not in a block yet`);
      expect(choice.skipped[3]).toBe(`${S(lying.txid)}:0 (990000 sats): the output carries 2000 sats`);
      expect(choice.skipped[4]).toContain(`${S(fakeTxid("unknown"))}:0 (950000 sats): its transaction could not be read (`);
      h.node.overrides.length = 0;

      // A wallet whose only output is a 1-sat output has no fee input at all: refused, by name.
      const poor = new PrivateKey(0x5a17);
      const dust = h.node.fundHash160(hash160Of(poor), 1);
      const refused = await chooseFeeInput(node.reader, node.fetch, poor, poor.toAddress("testnet")).then(() => null, (error: unknown) => error as { code: string; message: string });
      expect(refused?.code).toBe("FEE_INPUT");
      expect(refused?.message).toContain(`can pay a fee: ${S(dust.txid)}:0 (1 sats): a 1-sat output is never a fee input. Send testnet satoshis to the address and wait for a block`);
    } finally {
      amy.destroy();
    }
    // The same offers through the real command, in another answer shape, now that her newest output
    // is in a block: it is her largest confirmed output, the decoys are named, and it pays the fee.
    h.node.mine();
    h.node.autoMine = true;
    h.node.extraUnspent.set(amy.address, offered);
    h.node.unspentShape = "unspent_outputs";
    expect(await h.step("amy", "seal")).toBe(0);
    expect(h.lastOut().match(/not a P2PKH output of this key/g)).toHaveLength(2);
    const posted = h.posted();
    expect(`${posted.inputs[1]!.sourceTXID}:${posted.inputs[1]!.sourceOutputIndex}`).toBe(`${newest}:0`);
    expect(h.lastOut()).toContain(`fee input: ${S(newest)}:0 (1100000 sats, a confirmed P2PKH output of amy)`);
    expect(h.state().transactions.map((tx) => tx.txid)).toEqual([payment.txid, h.state().genesisTxid!, posted.id("hex")]);
    expect(h.node.posts()).toBe(3);
  } finally {
    h.cleanup();
  }
}, 90_000);

test("an output the unspent list still names after another transaction spent it is never the fee input", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    const amy = await h.open("amy");
    try {
      // No block is mined as time passes: the test decides what is in a block.
      h.node.autoMine = false;
      // Amy's two largest outputs are gone - one spent by a transaction still waiting for a block, one
      // by a mined transaction - and the node's list still names both, as the live testnet list did
      // (2026-12-10). What is really hers is the 800,000 sat payment of the fund-split.
      const payment = h.state().transactions[0]!;
      const waiting = h.node.fundHash160(amy.hash160, 9_000_000);
      const mined = h.node.fundHash160(amy.hash160, 3_000_000);
      h.node.spendInMempool(waiting.txid, 0);
      h.node.racer(mined.txid, 0);
      h.node.extraUnspent.set(amy.address, [
        { tx_hash: waiting.txid, tx_pos: 0, value: 9_000_000, height: h.node.blockOf(waiting.txid) },
        { tx_hash: mined.txid, tx_pos: 0, value: 3_000_000, height: h.node.blockOf(mined.txid) },
      ]);
      const node = openNode({ fetchFn: h.node.fetchLike(), sleep: h.node.clock.sleep, now: h.node.clock.now });
      const choice = await chooseFeeInput(node.reader, node.fetch, amy.key, amy.address);
      expect({ txid: choice.coin.txid, vout: choice.coin.vout, value: choice.coin.value }).toEqual({ txid: payment.txid, vout: 0, value: 800_000n });
      expect(choice.skipped).toHaveLength(2);
      expect(choice.skipped[0]).toBe(`${S(waiting.txid)}:0 (9000000 sats): the chain does not answer that it is unspent (spent)`);
      expect(choice.skipped[1]).toBe(`${S(mined.txid)}:0 (3000000 sats): the chain does not answer that it is unspent (spent)`);
      // The outpoint of the output that is used was asked too.
      expect(h.node.requests.filter((request) => request.url === `${BASE}/tx/${payment.txid}/0/spent`)).toHaveLength(1);
      // When every output the list names is spent, there is no fee input: refused by name.
      h.node.spendInMempool(payment.txid, 0);
      const rows = h.node.extraUnspent.get(amy.address)!;
      rows.push({ tx_hash: payment.txid, tx_pos: 0, value: 800_000, height: h.node.blockOf(payment.txid) });
      const refused = await chooseFeeInput(node.reader, node.fetch, amy.key, amy.address).then(() => null, (error: unknown) => error as { code: string; message: string });
      expect(refused?.code).toBe("FEE_INPUT");
      expect(refused?.message.match(/the chain does not answer that it is unspent \(spent\)/g)).toHaveLength(3);
      expect(h.node.posts()).toBe(1);
    } finally {
      amy.destroy();
    }
  } finally {
    h.cleanup();
  }
}, 90_000);

test("a transaction the pinned contract rejects is not broadcast, and a key that signed is never signed with again", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    // A scripted rejection of the deposit: no broadcast call at all, and the step can be run again.
    h.vm = () => ({ success: false, error: "OP_RETURN: not this Box's owner", pc: 412, opcode: "OP_RETURN", input: 0, inputs: [] });
    expect(await h.step("issuer", "deposit")).toBe(1);
    h.vm = undefined;
    expect(h.lastErr()).toContain("stopped at (g): the pinned contract REJECTED the transaction this wallet built (OP_RETURN: not this Box's owner, at input 0). Nothing was broadcast");
    expect(h.node.posts()).toBe(1);
    expect(h.rows().at(-1)).toMatchObject({ step: 1, wallet: "issuer", action: "deposit", outcome: "stopped at (g)", vm: "REJECTED: OP_RETURN: not this Box's owner", txid: expect.stringMatching(/^[0-9a-f]{64}$/), broadcastOutcome: null });
    // The rejected transaction is on record, and was never sent.
    expect(h.state().transactions.some((tx) => tx.txid === h.rows().at(-1)!.txid)).toBe(false);
    expect(h.state().pending).toBeNull();
    expect(h.state().genesisTxid).toBeNull();
    // The real Script VM and the real contract: a seal whose fee-input signature was removed.
    expect(await h.step("issuer", "deposit")).toBe(0);
    h.vm = (txHex, parents) => verifyInVm(withoutFeeSignature(txHex), parents);
    expect(await h.step("amy", "seal")).toBe(1);
    h.vm = undefined;
    expect(h.lastErr()).toContain("stopped at (g): the pinned contract REJECTED the transaction this wallet built (");
    expect(h.lastErr()).toContain(", at input 1)");
    expect(h.lastErr()).toContain("the key that signed is used and stays archived in the key ledger, never signed again");
    expect(h.node.posts()).toBe(2);
    const row = h.rows().at(-1)!;
    expect(row.vm?.startsWith("REJECTED")).toBe(true);
    expect(row.signingKeyId).toMatch(/^[0-9a-f]{64}$/);
    expect(row.broadcastOutcome).toBeNull();
    expect(row.ledgerState).toBe("signed");
    expect(h.ledgerRecord(row.signingKeyId!)).toMatchObject({ state: "signed" });
    expect(readdirSync(join(h.dir, "keys")).filter((name) => name.endsWith(".json"))).toEqual([`${row.signingKeyId}.json`]);
    // The key is used: the same step is refused before anything is signed, for good.
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain(`stopped at (f): this device's key ledger already holds a record for key ${S(row.signingKeyId!)} (signed): a one-time key is never signed with twice.`);
    expect(h.node.posts()).toBe(2);
    expect(h.has("keys")).toBe(true);
  } finally {
    h.cleanup();
  }
}, 90_000);

test("a broadcast is sent exactly once, whatever the node answers", async () => {
  const h = new Rehearsal();
  try {
    const facts = await h.start(800_000, 800_000);
    // (1) HTTP 500: unclear. The bytes may or may not have been accepted, and are never sent again.
    const depositHex: string[] = [];
    h.node.overrides.push((method, _url, body) => {
      if (method !== "POST") return undefined;
      depositHex.push((JSON.parse(body ?? "{}") as { txhex: string }).txhex);
      return new Response("upstream error", { status: 500 });
    });
    expect(await h.step("issuer", "deposit", "--watch-timeout", "1")).toBe(1);
    h.node.overrides.length = 0;
    expect(h.lastErr()).toContain("stopped at (i): the watch timeout (--watch-timeout) passed");
    expect(h.lastErr()).toContain("It is NOT sent again");
    expect(h.rows().at(-1)).toMatchObject({ step: 1, wallet: "issuer", action: "deposit", outcome: "stopped at (i)", broadcastOutcome: "unclear" });
    expect(h.state().pending).toMatchObject({ kind: "deposit", broadcast: "unclear", txid: Transaction.fromHex(depositHex[0]!).id("hex") });
    expect(h.node.posts()).toBe(2);
    // The node had it after all: a later command finds the deposit on the chain and applies it. Nothing is sent again.
    h.node.mine(depositHex[0]!);
    for (let i = 0; i < 6; i++) h.node.mine();
    expect(await h.status()).toBe(0);
    expect(h.lastOut()).toContain("pending step 1 (deposit,");
    expect(h.lastOut()).toContain("now applied");
    expect(h.state().pending).toBeNull();
    expect(h.state().genesisTxid).toBe(Transaction.fromHex(depositHex[0]!).id("hex"));
    expect(h.node.posts()).toBe(2);

    // (2) No answer at all (the connection dropped): unclear as well.
    const sealHex: string[] = [];
    h.node.overrides.push((method, _url, body) => {
      if (method !== "POST") return undefined;
      sealHex.push((JSON.parse(body ?? "{}") as { txhex: string }).txhex);
      throw new Error("ECONNRESET");
    });
    expect(await h.step("amy", "seal", "--watch-timeout", "1")).toBe(1);
    h.node.overrides.length = 0;
    expect(h.lastErr()).toContain("stopped at (i): the watch timeout (--watch-timeout) passed");
    expect(h.rows().at(-1)).toMatchObject({ step: 2, wallet: "amy", action: "seal", outcome: "stopped at (i)", broadcastOutcome: "unclear", ledgerState: "released" });
    // The signed bytes were handed to broadcast, so the key is final either way.
    expect(h.ledgerRecord(facts.firstKeyIds.amy)).toMatchObject({ state: "released" });
    expect(h.state().pending).toMatchObject({ kind: "move", action: "seal", broadcast: "unclear" });
    expect(h.node.posts()).toBe(3);
    // And a step that would sign next waits until the chain shows how the unclear one ended.
    expect(await h.step("amy", "transfer")).toBe(1);
    expect(h.lastErr()).toContain("is not applied yet");
    expect(h.node.posts()).toBe(3);
    h.node.mine(sealHex[0]!);
    for (let i = 0; i < 6; i++) h.node.mine();
    expect(await h.step("amy", "transfer")).toBe(0);
    expect(h.lastOut()).toContain("the previous step (2, seal,");
    expect(h.lastOut()).toContain("is now applied");
    expect(h.node.posts()).toBe(4);

    // (3) HTTP 429: a proven refusal. Nothing was accepted and nothing is sent again.
    h.node.overrides.push((method) => (method === "POST" ? new Response("rate limited", { status: 429 }) : undefined));
    expect(await h.step("amy", "open")).toBe(1);
    h.node.overrides.length = 0;
    expect(h.lastErr()).toContain("stopped at (h): WhatsOnChain refused the transaction, so nothing was sent. Nothing is sent again by this harness");
    const refused = h.rows().at(-1)!;
    expect(refused).toMatchObject({ step: 4, wallet: "amy", action: "open", outcome: "stopped at (h)", broadcastOutcome: "rejected", ledgerState: "released" });
    expect(refused.broadcastText).toContain("HTTP 429");
    expect(h.state().pending).toBeNull();
    expect(h.state().transactions.some((tx) => tx.txid === refused.txid)).toBe(false);
    expect(h.ledgerRecord(refused.signingKeyId!)).toMatchObject({ state: "released" });
    // The key that signed the refused transaction is used: the step cannot be built again.
    expect(await h.step("amy", "open")).toBe(1);
    expect(h.lastErr()).toContain("stopped at (f): this device's key ledger already holds a record for key");
    expect(h.node.posts()).toBe(5);
    // Five POSTs in all, each a different transaction: the payment and four steps, sent once each.
    expect(new Set(h.node.requests.filter((request) => request.method === "POST").map((request) => request.body)).size).toBe(5);
  } finally {
    h.cleanup();
  }
}, 120_000);

test("a throttled read is asked again after 30 s and then 60 s", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    let throttled = 0;
    let firstUrl = "";
    h.node.overrides.push((method, url) => {
      if (method !== "GET" || !url.endsWith("/hex")) return undefined;
      if (throttled === 0) firstUrl = url;
      throttled += 1;
      return throttled <= 2 ? new Response("rate limited", { status: 429 }) : undefined;
    });
    expect(await h.step("issuer", "deposit")).toBe(0);
    h.node.overrides.length = 0;
    const asked = h.node.requests.filter((request) => request.url === firstUrl).map((request) => request.at);
    expect(asked.length).toBeGreaterThanOrEqual(3);
    expect({ firstRetryAfterMs: asked[1]! - asked[0]!, secondRetryAfterMs: asked[2]! - asked[1]!, waited: asked[1]! - asked[0]! >= 30_000 && asked[2]! - asked[1]! >= 60_000 }).toEqual({
      firstRetryAfterMs: asked[1]! - asked[0]!, secondRetryAfterMs: asked[2]! - asked[1]!, waited: true,
    });
    expect(h.node.posts()).toBe(2);
  } finally {
    h.cleanup();
  }
}, 60_000);

test("the outpoint is read once more right before the bytes leave", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    const box = h.state().box!;
    let asked = 0;
    h.node.overrides.push((method, url) => {
      // The first read is the chain gate at (d); before the second, the one at (h), another transaction takes the Box.
      if (method === "GET" && url === `${BASE}/tx/${box.txid}/0/spent` && ++asked === 2) h.node.racer(box.txid, box.vout);
      return undefined;
    });
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain(`stopped at (h): right before the bytes left, the chain did not answer that ${S(box.txid)}:0 is unspent (spent). Nothing was sent`);
    expect(h.lastErr()).toContain("the key that signed is used and stays archived in the key ledger, never signed again");
    expect(asked).toBe(2);
    expect(h.node.posts()).toBe(2);
    const row = h.rows().at(-1)!;
    expect(row).toMatchObject({ action: "seal", outcome: "stopped at (h)", vm: "ACCEPTED", broadcastOutcome: null, ledgerState: "signed" });
    expect(row.signingKeyId).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(h.dir, "keys", `${row.signingKeyId}.g3-step-2-seal.tx`))).toBe(true);
    expect(h.state().pending).toBeNull();
  } finally {
    h.cleanup();
  }
}, 60_000);

test("a race ends the move for good: nothing is signed for the Box again", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    const box = h.state().box!;
    let sent = false;
    let raced = false;
    h.node.overrides.push((method, url) => {
      if (method === "POST") sent = true;
      // After the bytes were accepted: before the watch's first read, another transaction takes the Box.
      if (sent && !raced && method === "GET" && url === `${BASE}/tx/${box.txid}/0/spent`) {
        raced = true;
        h.node.racer(box.txid, box.vout);
      }
      return undefined;
    });
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain("stopped at (i): the move ended as raced");
    expect(h.rows().at(-1)).toMatchObject({ action: "seal", outcome: "stopped at (i)", broadcastOutcome: "accepted", watchStatus: "raced" });
    expect(h.state().pending).toMatchObject({ kind: "move", action: "seal", watch: { status: "raced" } });
    // The next step does not sign: where the Box is must be read from the chain first.
    expect(await h.step("amy", "transfer")).toBe(1);
    expect(h.lastErr()).toContain("ended as raced");
    expect(h.lastErr()).toContain("Nothing is signed for this Box again by this harness");
    expect(h.node.posts()).toBe(3);
    // Which is what --genesis does: the chain shows the Box where the racing transaction put it, or not at all.
    // The racing transaction carried no Box output: a walk from the deposit cannot follow the Box any further.
    const genesis = h.state().genesisTxid!;
    expect(await h.status("--genesis", genesis)).toBe(1);
    expect(h.lastErr()).toContain("error: WALK: the transaction that spent the Box output carries 0 outputs that are this Box");
  } finally {
    h.cleanup();
  }
}, 60_000);

test("a step that is not applied when its watch times out stays pending, and the next command follows it first", async () => {
  const h = new Rehearsal();
  try {
    await h.start(800_000, 800_000);
    // The node leaves the confirmation count out for a transaction that is not in a block.
    h.node.omitConfirmationsWhenUnconfirmed = true;
    expect(await h.step("issuer", "deposit", "--watch-timeout", "180")).toBe(1);
    const out = h.lastOut();
    expect(out).toContain("watch: pending: Seen: the deposit is known to the node, not in a block yet.");
    expect(out).toContain("of the 6 confirmations needed.");
    expect(h.lastErr()).toContain("stopped at (i): the watch timeout (--watch-timeout) passed and the transaction");
    expect(h.lastErr()).toContain("It is NOT sent again. Run status later, or this command again: the next step waits until it is applied");
    expect(h.state().pending).toMatchObject({ kind: "deposit", broadcast: "accepted", watch: { status: "pending", confirmations: expect.any(Number) } });
    // Nothing is signed on top of it.
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain("stopped at (b): the previous step (step 1, deposit,");
    expect(h.lastErr()).toContain("is not applied yet");
    expect(h.node.posts()).toBe(2);
    expect(await h.status()).toBe(0);
    expect(h.lastOut()).toContain("pending step 1 (deposit,");
    expect(h.lastOut()).toContain("not applied yet");
    h.node.omitConfirmationsWhenUnconfirmed = false;
    for (let i = 0; i < 7; i++) h.node.mine();
    // Run again later: the deposit is applied first, then the step goes ahead.
    expect(await h.step("amy", "seal")).toBe(0);
    expect(h.lastOut()).toContain("the previous step (1, deposit,");
    expect(h.lastOut()).toContain("is now applied");
    expect(h.state().pending).toBeNull();
    expect(h.node.posts()).toBe(3);
  } finally {
    h.cleanup();
  }
}, 60_000);

test("a fee input that cannot pay the fee plus 1,000 sats change is refused, and one that is not in a block is never used", async () => {
  const h = new Rehearsal();
  try {
    const facts = await h.start(1_000, 1_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    const amy = h.node.hash160Of(facts.addresses.amy);
    // Amy's largest output is 1,000 sats, then 50,000: both too small for the fee a seal needs.
    const small = h.node.fundHash160(amy, 50_000);
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain(`stopped at (e): REJECTED: the fee input leaves 50000 sats for a fee of at least`);
    expect(h.lastErr()).toContain(`The fee input ${S(small.txid)}:0 carries 50000 sats. Nothing was signed`);
    // 100,500 sats would pay the fee, but only by taking nearly all of it: no 1,000 sats of change.
    const tight = h.node.fundHash160(amy, 100_500);
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain(`stopped at (e): the fee input ${S(tight.txid)}:0 (100500 sats) cannot pay the fee plus 1,000 sats change: the transaction needs at least 101061 sats. Nothing was signed`);
    // A larger output that is not in a block does not help.
    const late = h.node.mempoolPay(amy, 900_000);
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain("cannot pay the fee plus 1,000 sats change: the transaction needs at least 101061 sats");
    expect(h.lastOut()).toContain(`${S(late.txid)}:0 (900000 sats): not in a block yet`);
    expect(h.node.posts()).toBe(2);
    expect(h.has("keys")).toBe(false);
    // Once it is in a block it is her largest confirmed output, and it pays the fee.
    h.node.mine();
    expect(await h.step("amy", "seal")).toBe(0);
    expect(h.lastOut()).toContain(`fee input: ${S(late.txid)}:0 (900000 sats, a confirmed P2PKH output of amy)`);
    expect(`${h.posted().inputs[1]!.sourceTXID}:${h.posted().inputs[1]!.sourceOutputIndex}`).toBe(`${late.txid}:0`);
    expect(h.node.posts()).toBe(3);
  } finally {
    h.cleanup();
  }
}, 90_000);

test("a payment that is not in a block yet is nobody's fee input", async () => {
  const h = new Rehearsal();
  try {
    // The deposit needs amy's key ID, not her funds; the payment to her is made after it and is not mined.
    const facts = await h.init();
    h.node.fund(facts.addresses.issuer, 3_000_000);
    expect(await h.step("issuer", "deposit")).toBe(0);
    expect(await h.run("fund-split", ...h.common(), "--amy", "800000", "--ben", "800000")).toBe(0);
    expect(await h.step("amy", "seal")).toBe(1);
    expect(h.lastErr()).toContain(`stopped at (e): no confirmed P2PKH output of ${facts.addresses.amy} can pay a fee`);
    expect(h.lastErr()).toContain("not in a block yet. Send testnet satoshis to the address and wait for a block");
    expect(h.node.posts()).toBe(2);
    expect(h.has("keys")).toBe(false);
    h.node.mine();
    expect(await h.step("amy", "seal")).toBe(0);
    expect(h.node.posts()).toBe(3);
  } finally {
    h.cleanup();
  }
}, 60_000);
