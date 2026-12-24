import { describe, expect, test } from "bun:test";
import { LockingScript, Transaction, UnlockingScript } from "@bsv/sdk";
import { fromHex } from "./core/bytes";
import { ChainError } from "./core/chain";
import {
  broadcastRequest, describeWocError, outpointSpentRequest, parseBroadcastBody, parseSpentBody, parseTxHexBody, parseTxStatusBody, readRetryDelaysMs,
  txHexRequest, txStatusRequest, WocReader, WOC_MAX_RESPONSE_BYTES, WOC_TIMEOUT_MS, WOC_USER_AGENT, wocBase, type WocRequest,
} from "./woc";

// The WhatsOnChain adapter, OFFLINE. `fetch` is scripted: a test writes the node's answers first and
// then checks what was asked and how it was read. No WhatsOnChain API is called here, and none was
// called while this adapter was written.

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const P2PKH = "76a914" + "11".repeat(20) + "88ac";
const MAIN = "https://api.whatsonchain.com/v1/bsv/main";
const TEST = "https://api.whatsonchain.com/v1/bsv/test";

type Reply = Response | Error | (() => Response);

/** A `fetch` that answers from a script, in order, and records what it was asked. */
function scripted(...replies: Reply[]): { fetchFn: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = replies.shift();
    if (next === undefined) throw new Error(`no answer was scripted for ${String(input)}`);
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status });
const text = (body: string, status = 200) => () => new Response(body, { status });
const withEnv = async <T>(value: string | undefined, run: () => Promise<T>): Promise<T> => {
  const before = process.env.DOGFOOD_READ_RETRY_MS;
  if (value === undefined) delete process.env.DOGFOOD_READ_RETRY_MS; else process.env.DOGFOOD_READ_RETRY_MS = value;
  try { return await run(); } finally {
    if (before === undefined) delete process.env.DOGFOOD_READ_RETRY_MS; else process.env.DOGFOOD_READ_RETRY_MS = before;
  }
};
async function refusal(promise: Promise<unknown>): Promise<ChainError> {
  try { await promise; } catch (error) { return error as ChainError; }
  throw new Error("the call was expected to refuse");
}
/** A signed-shaped transaction (no real signature): enough to have bytes, an id and a canonical form. */
function signedLike(): { txHex: string; txid: string } {
  const tx = new Transaction(0x02000000, [], [], 0);
  tx.addInput({ sourceTXID: A, sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
  tx.addOutput({ satoshis: 1000, lockingScript: LockingScript.fromBinary(Array.from(fromHex(P2PKH))), change: false });
  return { txHex: tx.toHex(), txid: tx.id("hex") };
}
function reader(replies: Reply[], over: Partial<ConstructorParameters<typeof WocReader>[0]> = {}): { woc: WocReader; calls: { url: string; init: RequestInit }[] } {
  const sleeps: number[] = [];
  const script = scripted(...replies);
  const woc = new WocReader({ network: "test", fetchFn: script.fetchFn, readRetryDelaysMs: [], sleep: async (ms) => { sleeps.push(ms); }, ...over });
  return Object.assign(script, { sleeps, woc });
}
const everyRoute = (request: WocRequest) => /^https:\/\/api\.whatsonchain\.com\/v1\/bsv\/(?:main|test)\/tx(?:\/[0-9a-f]{64}(?:\/hex|\/\d+\/spent)?|\/raw)?$/.test(request.url);

describe("request builders: pure data, on both networks", () => {
  const reads: [string, (network: "main" | "test") => WocRequest][] = [
    ["raw transaction", (network) => txHexRequest(network, A)],
    ["transaction details", (network) => txStatusRequest(network, A)],
    ["outpoint spent", (network) => outpointSpentRequest(network, A, 3)],
  ];
  for (const [name, build] of reads) {
    test(`${name}: a GET to the fixed host on main and on test, with the wallet's own headers and no body`, () => {
      const main = build("main");
      const test = build("test");
      expect(main.url).toBe(`${MAIN}${test.url.slice(TEST.length)}`);
      expect(test.url.startsWith(`${TEST}/`)).toBe(true);
      expect([main.method, test.method]).toEqual(["GET", "GET"]);
      expect(main.headers).toEqual({ "User-Agent": WOC_USER_AGENT, Accept: "text/plain, application/json" });
      expect(main.body).toBeUndefined();
      expect(WOC_USER_AGENT).toMatch(/^Dogfood-Wallet\/0\.1 \(/);
      expect(everyRoute(main)).toBe(true);
    });
  }

  test("the routes, exactly", () => {
    expect(txHexRequest("main", A).url).toBe(`${MAIN}/tx/${A}/hex`);
    expect(txHexRequest("test", A).url).toBe(`${TEST}/tx/${A}/hex`);
    expect(txStatusRequest("main", A).url).toBe(`${MAIN}/tx/${A}`);
    expect(outpointSpentRequest("test", A, 0).url).toBe(`${TEST}/tx/${A}/0/spent`);
    expect(outpointSpentRequest("main", A, 4294967295).url).toBe(`${MAIN}/tx/${A}/4294967295/spent`);
    expect(wocBase("main")).toBe(MAIN);
    expect(wocBase("test")).toBe(TEST);
  });

  test("broadcast: one POST to /tx/raw with {txhex} as JSON, the body shape src/send.ts already uses", () => {
    const { txHex } = signedLike();
    const request = broadcastRequest("test", txHex);
    expect(request.method).toBe("POST");
    expect(request.url).toBe(`${TEST}/tx/raw`);
    expect(request.headers).toEqual({ "User-Agent": WOC_USER_AGENT, Accept: "application/json", "Content-Type": "application/json" });
    expect(JSON.parse(request.body!)).toEqual({ txhex: txHex });
    expect(broadcastRequest("main", txHex).url).toBe(`${MAIN}/tx/raw`);
    expect(everyRoute(request)).toBe(true);
    expect(WOC_TIMEOUT_MS).toBe(30_000);
    expect(WOC_MAX_RESPONSE_BYTES).toBe(8_000_000);
  });

  test("refuses anything that would put something other than a validated id on the route", () => {
    const { txHex } = signedLike();
    const bad = (run: () => unknown, pattern: RegExp) => {
      let error: unknown;
      try { run(); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(ChainError);
      expect((error as ChainError).code).toBe("ARGUMENT");
      expect((error as Error).message).toMatch(pattern);
    };
    for (const network of ["stn", "MAIN", undefined, 1, null]) bad(() => txHexRequest(network as "main", A), /network must be main or test/);
    for (const txid of [A.toUpperCase(), A.slice(1), "zz".repeat(32), 42, null, undefined]) bad(() => txStatusRequest("test", txid as string), /txid must be 32 bytes of lowercase hex/);
    for (const vout of [-1, 1.5, 0x1_0000_0000, "1", NaN, null]) bad(() => outpointSpentRequest("test", A, vout as number), /output index must be an integer between 0 and 4294967295/);
    for (const hex of [txHex.toUpperCase(), txHex.slice(1), "", "zz" + txHex.slice(2), 7, null]) bad(() => broadcastRequest("test", hex as string), /signed transaction must be lowercase hex/);
    expect(broadcastRequest("test", txHex).label).toBe("POST /tx/raw");
    expect(outpointSpentRequest("test", A, 7).label).toBe(`GET /tx/${A}/7/spent`);
  });
});

describe("reading the node's answers", () => {
  test("transaction hex: trimmed, and nothing but lowercase hex", () => {
    const { txHex } = signedLike();
    expect(parseTxHexBody(`  ${txHex}\n`)).toBe(txHex);
    for (const body of ["", "0", txHex.toUpperCase(), "zz" + txHex.slice(2), JSON.stringify({ hex: txHex }), "<html>502</html>"]) {
      expect(() => parseTxHexBody(body)).toThrow(/not transaction hex/);
    }
  });

  test("transaction details: in a block, or known and not in a block", async () => {
    const pending = {txid:A, size:250, vin:[{}], vout:[{}]};
    expect(parseTxStatusBody(pending,A)).toEqual({exists:true,confirmed:false,height:null,confirmations:0});
    for (const network of ['main','test'] as const) {
      const node=new WocReader({network,fetchFn:(async()=>Response.json(pending)) as unknown as typeof fetch});
      expect(await node.txStatus(A)).toEqual({exists:true,confirmed:false,height:null,confirmations:0});
    }
    expect(parseSpentBody({txid:A,vin:0,status:'unconfirmed'})).toEqual({spent:true,spendingTxid:A});
    expect(parseTxStatusBody({ txid: A, blockheight: 800_000, confirmations: 6, blockhash: B }, A)).toEqual({ exists: true, confirmed: true, height: 800_000, confirmations: 6 });
    expect(parseTxStatusBody({ txid: A, blockheight: null, confirmations: 0 }, A)).toEqual({ exists: true, confirmed: false });
    expect(parseTxStatusBody({ txid: A, confirmations: 0 }, A)).toEqual({ exists: true, confirmed: false });
    // each of these is refused rather than guessed at
    const refused: unknown[] = [
      null, [], "confirmed", {}, { txid: B, blockheight: 5, confirmations: 2 }, { blockheight: 5, confirmations: 2 },
      { txid: A }, { txid: A, confirmations: "0" }, { txid: A, confirmations: -1 }, { txid: A, confirmations: 1.5 }, { txid: A, confirmations: 3 },
      { txid: A, blockheight: -1, confirmations: 2 }, { txid: A, blockheight: "800000", confirmations: 2 }, { txid: A, blockheight: 1.5, confirmations: 2 },
    ];
    for (const body of refused) {
      let error: unknown;
      try { parseTxStatusBody(body, A); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(ChainError);
      expect((error as ChainError).code).toBe("READ");
      expect((error as Error).message).toMatch(/^WhatsOnChain answered with something that is not /);
    }
  });

  test("outpoint spent: the spending transaction and its input, or refused", () => {
    expect(parseSpentBody({ txid: B, vin: 0 })).toEqual({ spent: true, spendingTxid: B });
    for (const body of [null, [], {}, "unspent", { txid: B }, { vin: 0 }, { txid: B.toUpperCase(), vin: 0 }, { txid: "bb", vin: 0 }, { txid: B, vin: -1 }, { txid: B, vin: 1.5 }, { txid: B, vin: "0" }]) {
      expect(() => parseSpentBody(body)).toThrow(ChainError);
    }
  });

  test("broadcast acknowledgement: only the id of the transaction that was sent", () => {
    expect(parseBroadcastBody(A, A)).toBe(A);
    let other: ChainError | undefined;
    try { parseBroadcastBody(B, A); } catch (e) { other = e as ChainError; }
    expect(other!.code).toBe("BROADCAST_UNCLEAR");
    expect(other!.message).toContain(`not the ${A} that was sent`);
    for (const body of [{ txid: A }, "", JSON.stringify(A), 42, null, A.toUpperCase()]) {
      let error: ChainError | undefined;
      try { parseBroadcastBody(body, A); } catch (e) { error = e as ChainError; }
      expect(error!.code).toBe("BROADCAST_UNCLEAR");
      expect(error!.message).toMatch(/not sent again/);
    }
  });

  test("error text is printable and short", () => {
    // 407 characters with two unprintable ones: shown as "?", cut at 200
    expect(describeWocError(new Error("boom \u0000\n" + "y".repeat(400)))).toBe("boom ??" + "y".repeat(193));
    expect(describeWocError("")).toBe("no detail");
    expect(describeWocError({ code: "ECONNRESET" })).toBe("[object Object]");
  });

  test("retry delays come from DOGFOOD_READ_RETRY_MS, as for every other read in this repository", async () => {
    expect(await withEnv(undefined, () => Promise.resolve(readRetryDelaysMs()))).toEqual([30_000, 60_000]);
    expect(await withEnv("1,1", () => Promise.resolve(readRetryDelaysMs()))).toEqual([1, 1]);
    expect(await withEnv("", () => Promise.resolve(readRetryDelaysMs()))).toEqual([]);
    expect(await withEnv(" 5 ,x,-1, 7,,3.5", () => Promise.resolve(readRetryDelaysMs()))).toEqual([5, 7, 3.5]);
  });
});

describe("WocReader reads: a 404 is 'not known', a throttle is a wait, anything else is an unanswered question", () => {
  test("the raw transaction, read with the hardened request", async () => {
    const { txHex } = signedLike();
    const { woc, calls } = reader([text(` ${txHex} `)]);
    expect(await woc.fetchTxHex(A)).toBe(txHex);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${TEST}/tx/${A}/hex`);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toEqual({ "User-Agent": WOC_USER_AGENT, Accept: "text/plain, application/json" });
    expect(calls[0]!.init.body).toBeUndefined();
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(woc.network).toBe("test");
  });

  test("unknown, failed and unreadable reads all end in ChainError READ, which decides nothing in the watch", async () => {
    const hex = signedLike().txHex;
    const notKnown = await refusal(reader([text("Not found", 404)]).woc.fetchTxHex(B));
    expect(notKnown.code).toBe("READ");
    expect(notKnown.message).toBe(`HTTP 404: the transaction is not known to the node (GET /tx/${B}/hex on test).`);
    const failed = await refusal(reader([text("<h1>Bad Gateway</h1>\n", 502)]).woc.fetchTxHex(B));
    expect(failed.message).toBe(`WhatsOnChain (test) did not answer GET /tx/${B}/hex: HTTP 502: <h1>Bad Gateway</h1>.`);
    const notHex = await refusal(reader([text(`{"hex":"${hex}"}`)]).woc.fetchTxHex(B));
    expect(notHex.message).toBe("WhatsOnChain answered with something that is not transaction hex");
    const argument = await refusal(reader([]).woc.fetchTxHex("NOTHEX"));
    expect(argument.code).toBe("ARGUMENT");
  });

  test("transaction details: in a block, in the mempool, or not known", async () => {
    const mined = reader([json({ txid: A, blockhash: B, blockheight: 800_000, confirmations: 6 })]);
    expect(await mined.woc.txStatus(A)).toEqual({ exists: true, confirmed: true, height: 800_000, confirmations: 6 });
    expect(mined.calls[0]!.url).toBe(`${TEST}/tx/${A}`);
    expect(await reader([json({ txid: A, confirmations: 0, blockheight: null })]).woc.txStatus(A)).toEqual({ exists: true, confirmed: false });
    expect(await reader([text("Not found", 404)]).woc.txStatus(A)).toEqual({ exists: false, confirmed: false });
    for (const reply of [json({ txid: B, confirmations: 2 }), text("<html>"), json({ txid: A, confirmations: 2 })]) {
      const error = await refusal(reader([reply]).woc.txStatus(A));
      expect(error.code).toBe("READ");
    }
    const main = scripted(json({ txid: A, confirmations: 0 }));
    expect((await new WocReader({ network: "main", fetchFn: main.fetchFn, readRetryDelaysMs: [] }).txStatus(A))).toEqual({ exists: true, confirmed: false });
    expect(main.calls[0]!.url).toBe(`${MAIN}/tx/${A}`);
  });

  test("outpoint spent: by a named transaction, or by nobody", async () => {
    const spent = reader([json({ txid: B, vin: 0 })]);
    expect(await spent.woc.outpointSpent(A, 3)).toEqual({ spent: true, spendingTxid: B });
    expect(spent.calls[0]!.url).toBe(`${TEST}/tx/${A}/3/spent`);
    expect(await reader([text("Not found", 404)]).woc.outpointSpent(A, 3)).toEqual({ spent: false, spendingTxid: null });
    const refused = await refusal(reader([json({})]).woc.outpointSpent(A, 3));
    expect(refused.message).toBe("WhatsOnChain answered with something that is not the transaction and input that spent the outpoint");
    expect((await refusal(reader([text("oops", 500)]).woc.outpointSpent(A, 3))).message).toMatch(/HTTP 500: oops/);
  });

  test("a throttled read (HTTP 429) is retried with the configured delays, then fails like any other read", async () => {
    const hex = signedLike().txHex;
    const throttled = text("Too many requests", 429);
    const ok = scripted(throttled, throttled, text(hex));
    const sleeps: number[] = [];
    const woc = new WocReader({ network: "test", fetchFn: ok.fetchFn, readRetryDelaysMs: [30_000, 60_000], sleep: async (ms) => { sleeps.push(ms); } });
    expect(await woc.fetchTxHex(A)).toBe(hex);
    expect(ok.calls).toHaveLength(3);
    expect(sleeps).toEqual([30_000, 60_000]);
    const out = scripted(throttled, throttled, throttled, throttled);
    const error = await refusal(new WocReader({ network: "test", fetchFn: out.fetchFn, readRetryDelaysMs: [1, 2], sleep: async () => {} }).fetchTxHex(A));
    expect(error.code).toBe("READ");
    expect(error.message).toMatch(/HTTP 429: Too many requests/);
    expect(out.calls).toHaveLength(3);
    // retries off: the first 429 is final
    const once = scripted(throttled, throttled);
    await refusal(new WocReader({ network: "test", fetchFn: once.fetchFn, readRetryDelaysMs: [], sleep: async () => {} }).fetchTxHex(A));
    expect(once.calls).toHaveLength(1);
    // the environment variable is honoured when no delays are given
    const env = scripted(throttled, text(hex));
    await withEnv("0,0", () => new WocReader({ network: "test", fetchFn: env.fetchFn, sleep: async () => {} }).fetchTxHex(A));
    expect(env.calls).toHaveLength(2);
  });

  test("a redirect is not followed, a connection that fails decides nothing, a huge body is refused", async () => {
    const redirected = new Response("{}", { status: 200 });
    Object.defineProperty(redirected, "redirected", { value: true });
    const elsewhere = new Response("{}", { status: 200 });
    Object.defineProperty(elsewhere, "url", { value: "https://example.invalid/tx" });
    for (const reply of [redirected, elsewhere]) {
      const error = await refusal(reader([reply]).woc.txStatus(A));
      expect(error.code).toBe("READ");
      expect(error.message).toMatch(/answered with a redirect, which was not followed/);
    }
    const offline = await refusal(reader([new TypeError("fetch failed: ECONNRESET \u0007")]).woc.txStatus(A));
    expect(offline.code).toBe("READ");
    expect(offline.message).toBe("WhatsOnChain (test) gave no answer to GET /tx/" + A + " (fetch failed: ECONNRESET ?).");
    const hex = signedLike().txHex;
    const tooLarge = await refusal(reader([text(hex)], { maxResponseBytes: 64 }).woc.fetchTxHex(A));
    expect(tooLarge.message).toMatch(/sent a response larger than 64 bytes/);
    expect(await reader([text(hex)], { maxResponseBytes: hex.length }).woc.fetchTxHex(A)).toBe(hex);
    // a long refusal is quoted, never reproduced whole
    const long = await refusal(reader([text("<p>" + "x".repeat(5_000), 500)]).woc.txStatus(A));
    expect(long.message.length).toBeLessThan(400);
    expect(long.message).toMatch(/HTTP 500: <p>xxx/);
  });
});

const mainReader = (replies: Reply[]) => reader(replies, { network: "main" });

test("unspent: mainnet rows, read retries, empty and malformed answers", async () => {
  const address = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
  const row = { height: 1774066, tx_pos: 1, tx_hash: A, value: 1000000 };
  const waits: number[] = [];
  const { woc, calls } = reader([text("slow", 429), json([row]), json([]), json([{ ...row, value: "1" }]), json({})],
    { network: "main", readRetryDelaysMs: [17], sleep: async ms => { waits.push(ms); } });
  expect(await woc.unspent(address)).toEqual([{ height: row.height, txid: A, vout: 1, satoshis: row.value }]);
  expect(waits).toEqual([17]);
  expect(await woc.unspent(address)).toEqual([]);
  for (let i = 0; i < 2; i++) expect((await refusal(woc.unspent(address))).message).toBe("WhatsOnChain answered with something that is not an unspent list");
  for (const call of calls) {
    expect(call.url).toBe(`${MAIN}/address/${address}/unspent`);
    expect(call.init.method).toBe("GET");
  }
});

describe("WocReader broadcasts: sent once, to mainnet only, and only the transaction's own id counts", () => {
  test("refuses on test without sending anything", async () => {
    const { txHex } = signedLike();
    const nothing = scripted();
    const error = await refusal(new WocReader({ network: "test", fetchFn: nothing.fetchFn }).broadcast(txHex));
    expect(error.code).toBe("BROADCAST_REJECTED");
    expect(error.message).toBe("This wallet broadcasts on the real BSV network (mainnet) only. Nothing was sent.");
    expect(nothing.calls).toEqual([]);
  });

  test("accepted: the node names the transaction's id, and exactly one request was made", async () => {
    const { txHex, txid } = signedLike();
    const { woc, calls } = mainReader([json(txid)]);
    expect(await woc.broadcast(txHex)).toEqual({ txid });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${MAIN}/tx/raw`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toEqual({ "User-Agent": WOC_USER_AGENT, Accept: "application/json", "Content-Type": "application/json" });
    expect(calls[0]!.init.body).toBe(JSON.stringify({ txhex: txHex }));
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a refusal is final, even when it is a throttle: a broadcast is never retried", async () => {
    const { txHex } = signedLike();
    const throttled = scripted(text("Too many requests", 429), text("unused", 200));
    const error = await refusal(new WocReader({ network: "main", fetchFn: throttled.fetchFn, readRetryDelaysMs: [0, 0], sleep: async () => {} }).broadcast(txHex));
    expect(error.code).toBe("BROADCAST_REJECTED");
    expect(error.message).toBe("WhatsOnChain (main) did not accept the transaction: HTTP 429: Too many requests Nothing was sent again.");
    expect(throttled.calls).toHaveLength(1);
    const rejected = await refusal(mainReader([text('{"error":"Missing inputs"}', 400)]).woc.broadcast(txHex));
    expect(rejected.code).toBe("BROADCAST_REJECTED");
    expect(rejected.message).toMatch(/HTTP 400: \{"error":"Missing inputs"\} Nothing was sent again\.$/);
    for (const status of [401, 403, 404, 413, 429]) {
      expect((await refusal(mainReader([text("no", status)]).woc.broadcast(txHex))).code).toBe("BROADCAST_REJECTED");
    }
  });

  test("a timeout or a server failure proves nothing: the outcome is unclear, never a rejection", async () => {
    const { txHex } = signedLike();
    for (const status of [408, 500, 502, 503, 504]) {
      const script = mainReader([text("Gateway Time-out", status)]);
      const error = await refusal(script.woc.broadcast(txHex));
      expect(error.code).toBe("BROADCAST_UNCLEAR");
      expect(error.message).toBe(`WhatsOnChain (main) gave no clear answer: HTTP ${status}: Gateway Time-out The transaction may or may not have been accepted; it is not sent again, check the chain for it first.`);
      expect(script.calls).toHaveLength(1);
    }
  });

  test("an unclear outcome says so, and says not to send it again", async () => {
    const { txHex, txid } = signedLike();
    const cases: [Reply, RegExp][] = [
      [json(B), /acknowledged transaction .* not the .* that was sent\. It is not sent again/],
      [json({ txid }), /did not name the transaction it received\. It is not sent again/],
      [text("<html>Gateway Time-out</html>"), /its acknowledgement could not be read\. It is not sent again/],
      [new TypeError("fetch failed: ECONNRESET"), /gave no answer to POST \/tx\/raw \(fetch failed: ECONNRESET\)\. The transaction may or may not have been accepted; it is not sent again/],
    ];
    for (const [reply, pattern] of cases) {
      const script = mainReader([reply]);
      const error = await refusal(script.woc.broadcast(txHex));
      expect(error.code).toBe("BROADCAST_UNCLEAR");
      expect(error.message).toMatch(pattern);
      expect(script.calls).toHaveLength(1);
      // the signed bytes are never echoed into a message
      expect(error.message.includes(txHex)).toBe(false);
    }
    const redirected = new Response(JSON.stringify(txid), { status: 200 });
    Object.defineProperty(redirected, "redirected", { value: true });
    expect((await refusal(mainReader([redirected]).woc.broadcast(txHex))).code).toBe("BROADCAST_UNCLEAR");
  });

  test("bytes that are not a canonical transaction are refused before anything is sent", async () => {
    const { txHex } = signedLike();
    for (const hex of [txHex + "00", txHex.toUpperCase(), "zz" + txHex.slice(2), ""]) {
      const nothing = mainReader([]);
      const error = await refusal(nothing.woc.broadcast(hex));
      expect(error.code).toBe("ARGUMENT");
      expect(nothing.calls).toEqual([]);
    }
    expect((await refusal(mainReader([]).woc.broadcast(null as unknown as string))).code).toBe("ARGUMENT");
    expect(() => new WocReader(null as unknown as ConstructorParameters<typeof WocReader>[0])).toThrow(ChainError);
  });
});