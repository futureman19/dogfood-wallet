import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P2PKH, Transaction } from "@bsv/sdk";
import { executeGenesis } from "../../src/boxsv/core/build";
import { deriveKeyId } from "../../src/boxsv/core/derive";
import { feeUtxo } from "../../src/boxsv/core/test-support/chain";
import { artifactText, fixtureHash, loadPinnedTemplate } from "../../src/boxsv/core/test-support/fixtures";
import { WocReader } from "../../src/boxsv/woc";
import { workerThreadsFreshContext, type FreshContext } from "../src/main/fresh-context";
import { openWalletLifecycle } from "../src/main/wallet-lifecycle";
import { offlineFetchFor, smokeChainAnswer, type SmokeChainAnswer } from "../src/main/smoke-chain";
import { BoxsvService } from "../src/main/service";

// The chain of a --smoke run (src/main/smoke-chain.ts), exercised here without Electron through the
// reader the app really uses (WocReader with the offline fetch) and the service in wallet mode on
// the lifecycle's store, as main/index.ts wires them. The file the drive's test writes is the only
// thing the chain knows: the transaction that holds a Box, the wallet's confirmed coin (the fee of
// a move is paid from it), and nothing else. Every other request is refused before anything could
// be sent, and the fetch has no network at all.

const ARTIFACT = artifactText();
const template = loadPinnedTemplate();
const MANIFEST = fixtureHash("boxsv-desktop-offline-chain-manifest");
const PASSWORD = "a disposable offline-chain wallet password";
const freshContext: FreshContext = workerThreadsFreshContext(new URL("../src/main/fresh-context-worker.ts", import.meta.url), { timeoutMs: 60_000 });
const made: string[] = [];
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

test("the offline fetch answers only what the scripted file names, and has no network", async () => {
  const dir = temp("boxsv-offline-chain-");
  const coin = feeUtxo(400_000, 2_100);
  const boxTx = feeUtxo(1_000, 2_101).source;
  const answer: SmokeChainAnswer = {
    txid: boxTx.id("hex"), hex: boxTx.toHex(),
    boxes: [{ txid: boxTx.id("hex"), hex: boxTx.toHex(), confirmations: 6 }],
    coins: { address: "1AoPZ9KQYz8Fz2kGZ5fTLXjJzqkWz6YpQe", list: [{ tx_hash: coin.source.id("hex"), tx_pos: 0, value: 400_000, height: 800_000 }], hex: { [coin.source.id("hex")]: coin.source.toHex() } },
  };
  writeFileSync(join(dir, "smoke-chain-answer.json"), JSON.stringify(answer));
  expect(smokeChainAnswer(dir)).toEqual(answer);
  const offline = offlineFetchFor(dir);
  const base = "https://api.whatsonchain.com/v1/bsv/main";
  // the reads the wallet-mode service makes: a Box's hex and standing, its outpoint unspent, the wallet's coins and their hex
  expect(await (await offline(`${base}/tx/${answer.txid}/hex`, { method: "GET" })).text()).toBe(answer.hex);
  expect(await (await offline(`${base}/tx/${answer.txid}`, { method: "GET" })).json()).toEqual({ txid: answer.txid, blockheight: 800_000, confirmations: 6 });
  // a spend question about a known transaction: the node's answer for an outpoint nobody spent (the app's --smoke run answers it for the fixture itself)
  expect((await offline(`${base}/tx/${answer.txid}/1/spent`, { method: "GET" })).status).toBe(404);
  expect((await offline(`${base}/tx/${coin.source.id("hex")}/0/spent`, { method: "GET" })).status).toBe(404);
  const coins = answer.coins!;
  expect(await (await offline(`${base}/address/${coins.address}/unspent`, { method: "GET" })).json()).toEqual(coins.list);
  expect(await (await offline(`${base}/tx/${coin.source.id("hex")}/hex`, { method: "GET" })).text()).toBe(coin.source.toHex());
  // anything else is refused before anything could be sent: another transaction, another address, any write
  for (const [url, init] of [
    [`${base}/tx/${"0".repeat(64)}/hex`, { method: "GET" }],
    [`${base}/tx/${"0".repeat(64)}/status`, { method: "GET" }],
    [`${base}/address/1BoatSLRHtKNngkdXEeobR76b53LETtpyT/unspent`, { method: "GET" }],
    [`${base}/tx/${"f".repeat(64)}/0/spent`, { method: "GET" }],
    [`${base}/tx/raw`, { method: "POST", body: "00" }],
    ["https://example.com/", { method: "GET" }],
  ] as const) await expect(offline(url, init as RequestInit)).rejects.toThrow("the smoke run has no network");
  // no file: nothing is known
  const empty = temp("boxsv-offline-chain-empty-");
  await expect(offlineFetchFor(empty)(`${base}/tx/${answer.txid}/hex`, { method: "GET" })).rejects.toThrow("no network");
});

test("through the app's reader and wallet-mode service: the fee comes from the wallet's scripted coin, the chain is checked before the signature, and nothing else is asked", async () => {
  const dir = temp("boxsv-offline-chain-wallet-");
  const files = temp("boxsv-offline-chain-files-");
  // 1. the app's wiring on the offline chain: the lifecycle's store, the service in wallet mode, the reader recording what it is asked
  //    (the fetch reads the scripted file on every request, so the drive's test may write it after the wallet exists)
  const asked: string[] = [];
  const recording = (async (url: string, init?: RequestInit) => { asked.push(`${init?.method ?? "GET"} ${String(url).split("/v1/bsv/main")[1]}`); return offlineFetchFor(dir)(url, init); }) as unknown as typeof fetch;
  const reader = new WocReader({ network: "main", fetchFn: recording });
  let service: BoxsvService | null = null;
  const lifecycle = openWalletLifecycle(dir, () => {}, () => 3_600_000, {
    unlocked: () => service!.walletUnlocked(), restored: () => service!.walletRestored(), lock: (cause) => service!.lockWallet(cause),
  });
  service = BoxsvService.open({ dataDir: dir, artifactText: ARTIFACT, freshContext, chainReader: reader, wallet: { openStore: () => lifecycle.wallet } });
  try {
    await lifecycle.setup(PASSWORD, files);
    await lifecycle.unlock(PASSWORD);
    const address = lifecycle.status().address!;
    expect(asked).toEqual([]);
    // 2. what the drive's test writes before the move: a receive ID's Box, and the wallet's one confirmed coin
    const issued = await service.prepareReceive({ label: "first" });
    expect(issued.line).toBe(0);
    const funding = feeUtxo(20_000, 2_200);
    const genesis = await executeGenesis({
      request: { action: "deposit", boxId: fixtureHash("boxsv-desktop-offline-chain-box"), ownerKeyId: issued.keyId, satoshis: 1000n }, template, policy: { network: 0 }, parent: null,
      funding: { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2000n }, input: funding.input, key: funding.key },
    });
    const box = Transaction.fromHex(genesis.txHex);
    const coin = new Transaction(0x02000000, [{ sourceTXID: "a".repeat(64), sourceOutputIndex: 0, unlockingScript: funding.source.inputs[0]!.unlockingScript, sequence: 0xffffffff }], [], 0);
    coin.addOutput({ satoshis: 400_000, lockingScript: new P2PKH().lock(address), change: false });
    const coinId = coin.id("hex");
    writeFileSync(join(dir, "smoke-chain-answer.json"), JSON.stringify({
      txid: box.id("hex"), hex: genesis.txHex,
      coins: { address, list: [{ tx_hash: coinId, tx_pos: 0, value: 400_000, height: 800_000 }], hex: { [coinId]: coin.toHex() } },
    } satisfies SmokeChainAnswer));
    // 3. the import by chain ID, then the move: quoted and paid by the wallet, signed once the chain is checked
    const imported = await service.importBoxFromChain({ txid: box.id("hex"), vout: 0, label: "mine" });
    expect(imported).toMatchObject({ holder: "self", line: { kind: "held", line: 0, keyIndex: 0 }, currentKeyId: issued.keyId });
    const plan = await service.planAction({ boxId: imported.boxId, action: "seal", manifestHash: MANIFEST });
    expect(plan.canSign).toBe(true);
    // the quote is the service's own fee policy's, paid from the wallet's coin (400,000 sats here)
    expect(BigInt(plan.quote.feeSats) > 0n && BigInt(plan.quote.feeSats) < 400_000n).toBe(true);
    const signed = await service.signAction({ planId: plan.planId });
    expect(signed.lamport?.keyId).toBe(issued.keyId);
    const sent = Transaction.fromHex(signed.txHex);
    // the fee is paid from the wallet's own coin, never from the Box: the input that is not the Box is the scripted coin
    expect(sent.inputs.map((input) => input.sourceTXID)).toEqual([imported.outpoint.txid, coinId]);
    expect(sent.outputs[0]!.satoshis).toBe(1000);
    // what the app asked of the chain for the whole move, in order: the import's one read (the transaction that holds the Box);
    // the plan's (the wallet's coins, the chosen coin's hex and its standing); the signature's (the same again, then the chain
    // check before the owner signature: the Box's transaction and whether its output is unspent). Nothing else.
    const boxId = box.id("hex");
    expect(asked).toEqual([
      `GET /tx/${boxId}/hex`,
      `GET /address/${address}/unspent`, `GET /tx/${coinId}/hex`, `GET /tx/${coinId}/0/spent`,
      `GET /address/${address}/unspent`, `GET /tx/${coinId}/hex`, `GET /tx/${coinId}/0/spent`, `GET /tx/${boxId}/hex`, `GET /tx/${boxId}`, `GET /tx/${boxId}/0/spent`,
    ]);
    // a Box the chain does not know is not located: one read, refused
    await expect(service.importBoxFromChain({ txid: "0".repeat(64), vout: 0, label: "unknown" })).rejects.toThrow();
    expect(asked.slice(10)).toEqual([`GET /tx/${"0".repeat(64)}/hex`]);
    const exported = join(files, "seal.hex");
    await service.exportSigned(imported.boxId, (bytes) => { writeFileSync(exported, bytes); return exported; });
    // the app's --smoke run answers the fee coin's spend question itself (main/index.ts, the rehearsal); the node's answer for an outpoint nobody spent is the same 404
    expect(await reader.outpointSpendStatus(coinId, 0)).toBe("unspent");
    // a restart's unlock reconciles and finds the device and the wallet in agreement: the signed move waits, and nothing is asked of the chain
    asked.splice(0);
    lifecycle.lock();
    await lifecycle.unlock(PASSWORD);
    expect(service.listBoxes()[0]!.pending?.action).toBe("seal");
    expect(asked).toEqual([]);
  } finally {
    lifecycle.close();
    service.close();
  }
}, 120_000);

test("a file with a damaged entry is not trusted: a transaction id that is not 64 hex characters names nothing", () => {
  const dir = temp("boxsv-offline-chain-bad-");
  writeFileSync(join(dir, "smoke-chain-answer.json"), JSON.stringify({ txid: "not-a-txid", hex: "00" }));
  const offline = offlineFetchFor(dir);
  expect(smokeChainAnswer(dir)).toEqual({ txid: "not-a-txid", hex: "00" });
  const copy = temp("boxsv-offline-chain-bad-copy-");
  copyFileSync(join(dir, "smoke-chain-answer.json"), join(copy, "smoke-chain-answer.json"));
  return expect(offlineFetchFor(copy)("https://api.whatsonchain.com/v1/bsv/main/tx/not-a-txid/hex", { method: "GET" })).rejects.toThrow("no network");
});
