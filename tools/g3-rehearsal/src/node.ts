// The harness's front door to the WhatsOnChain node. The only network code stays `src/boxsv/woc.ts`
// (`WocReader`): this file wraps the `fetch` the reader is given, so that
//   - any two requests are at least 2 seconds apart (the node throttles quick requests with HTTP 429);
//   - a throttled READ is asked again after 30 s, then after 60 s, as `WocReader` does - including the
//     pre-send read, which the adapter itself answers "unknown" on a throttle;
//   - a BROADCAST is never asked again, whatever the answer (the wrapper never retries a POST, and
//     `WocReader.broadcast` is the one and only sender);
//   - the node's answers are kept for the evidence: the block hash of a transaction and the first time
//     the node showed a transaction (the adapter keeps only heights and confirmation counts).
// It also asks the one route the adapter does not have: the unspent outputs of an address.
import { isHex32 } from "../../../src/boxsv/core/bytes";
import { WOC_MAX_RESPONSE_BYTES, WOC_TIMEOUT_MS, WOC_USER_AGENT, WocReader, wocBase, type WocReaderOptions } from "../../../src/boxsv/woc";
import { READ_RETRY_DELAYS_MS, REQUEST_GAP_MS, WOC_NETWORK } from "./collection";

/** What a command needs from the outside: the raw `fetch`, a sleep and a clock. Tests script all three. */
export interface Deps {
  /** The `fetch` to use. Tests hand in a scripted one; nothing here needs the real one to be reached. */
  fetchFn: typeof fetch;
  /** Offline replay only. The historical testnet reader cannot broadcast in this build. */
  simulateBroadcast?: (fetch: FetchLike, hex: string) => Promise<{txid: string}>;
  sleep: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch. */
  now: () => number;
}

export interface NodeOptions {
  /** The chain network. `test` only: anything else is refused before a single request is made. */
  network?: string;
  requestGapMs?: number;
  readRetryDelaysMs?: readonly number[];
}

/** A refusal of the harness itself: nothing was signed or sent unless the message says otherwise. */
export class HarnessRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HarnessRefused";
    this.code = code;
  }
}

export function refuse(code: string, message: string): never {
  throw new HarnessRefused(code, message);
}

/** A message free of anything but printable text, and short (as the adapter quotes a node's errors). */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[^\x20-\x7e]/g, "?").slice(0, 300) || "no detail";
}

export interface TxDetail {
  blockhash: string | null;
  blockheight: number | null;
  confirmations: number | null;
}

/** Public facts the node's answers showed while a command ran. Requests carry only ids and signed bytes. */
export class NodeLog {
  readonly requests: { method: string; url: string; at: number }[] = [];
  /** The latest body of `GET /tx/{txid}`, per transaction: where the block hash lives. */
  readonly txDetails = new Map<string, TxDetail>();
  /** When the node first answered `GET /tx/{txid}` with 200, per transaction. */
  readonly knownSince = new Map<string, number>();
  /** When the node first named the spender of an outpoint. */
  readonly spentBy = new Map<string, { by: string; at: number }>();

  blockHashOf(txid: string): string | null {
    return this.txDetails.get(txid)?.blockhash ?? null;
  }

  /** The first time the node showed the transaction at all: known, or named as the spender of an outpoint. */
  firstSeenOf(txid: string): number | null {
    const times = [this.knownSince.get(txid), ...[...this.spentBy.values()].filter((row) => row.by === txid).map((row) => row.at)]
      .filter((at): at is number => at !== undefined);
    return times.length === 0 ? null : Math.min(...times);
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const BASE = wocBase("test");
const TX_PATH = new RegExp(`^${BASE.replace(/\./g, "\\.")}/tx/([0-9a-f]{64})$`);
const SPENT_PATH = new RegExp(`^${BASE.replace(/\./g, "\\.")}/tx/([0-9a-f]{64})/(\\d+)/spent$`);
const TESTNET_ADDRESS = /^[mn][a-km-zA-HJ-NP-Z1-9]{20,60}$/;

/** Keeps what a node's answer showed, for the evidence. Failing to read an answer here changes no decision. */
async function observe(method: string, url: string, response: Response, log: NodeLog, at: number): Promise<void> {
  if (method !== "GET" || response.status !== 200) return;
  try {
    const text = await response.clone().text();
    const tx = TX_PATH.exec(url);
    if (tx) {
      const row = JSON.parse(text) as Record<string, unknown>;
      const txid = tx[1]!;
      if (row.txid === txid) {
        log.txDetails.set(txid, {
          blockhash: isHex32(row.blockhash) ? row.blockhash : null,
          blockheight: Number.isSafeInteger(row.blockheight) ? (row.blockheight as number) : null,
          confirmations: Number.isSafeInteger(row.confirmations) ? (row.confirmations as number) : null,
        });
        if (!log.knownSince.has(txid)) log.knownSince.set(txid, at);
      }
      return;
    }
    const spent = SPENT_PATH.exec(url);
    if (spent && isHex32((JSON.parse(text) as { txid?: unknown }).txid)) {
      const by = (JSON.parse(text) as { txid: string }).txid;
      const outpoint = `${spent[1]}:${spent[2]}`;
      if (!log.spentBy.has(outpoint)) log.spentBy.set(outpoint, { by, at });
      if (!log.knownSince.has(by)) log.knownSince.set(by, at);
    }
  } catch {
    /* evidence only */
  }
}

/**
 * The `fetch` handed to `WocReader`: paced, and patient with a throttled read only.
 */
export function pacedFetch(deps: Deps, log: NodeLog, options: NodeOptions = {}): FetchLike {
  const gap = options.requestGapMs ?? REQUEST_GAP_MS;
  const retry = options.readRetryDelaysMs ?? READ_RETRY_DELAYS_MS;
  let lastStart: number | null = null;
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    for (let attempt = 0; ; attempt++) {
      if (lastStart !== null) {
        const wait = lastStart + gap - deps.now();
        if (wait > 0) await deps.sleep(wait);
      }
      lastStart = deps.now();
      log.requests.push({ method, url, at: lastStart });
      // Every attempt gets its own deadline: the adapter's abort signal is spent after the first.
      const response = await deps.fetchFn(input, attempt === 0 ? init : { ...init, signal: AbortSignal.timeout(WOC_TIMEOUT_MS) });
      await observe(method, url, response, log, deps.now());
      // A throttled read is asked again after 30 s, then after 60 s. A broadcast never is.
      if (response.status !== 429 || method !== "GET" || attempt >= retry.length) return response;
      await deps.sleep(retry[attempt]!);
    }
  };
}

export interface Node {
  readonly reader: WocReader;
  broadcast(hex: string): Promise<{txid: string}>;
  /** The paced `fetch`, for the routes the adapter does not have. */
  readonly fetch: FetchLike;
  readonly log: NodeLog;
  readonly deps: Deps;
}

/** The reader of one command. Refuses a network other than the BSV test network before any request is made. */
export function openNode(deps: Deps, options: NodeOptions = {}): Node {
  const network = options.network ?? WOC_NETWORK;
  if (network !== "test") {
    refuse("NETWORK", `this rehearsal harness runs on the BSV test network only, not on "${network}": nothing was requested, signed or sent`);
  }
  const log = new NodeLog();
  const fetch = pacedFetch(deps, log, options);
  // The paced front door above already asks a throttled read again (30 s, then 60 s), so the reader is told
  // not to add a second retry loop of its own. Nothing else about the reader is changed: `broadcast` is
  // still sent exactly once and never retried.
  const reader = new WocReader({ network: "test", fetchFn: fetch as unknown as WocReaderOptions["fetchFn"], readRetryDelaysMs: [] });
  return { reader, fetch, log, deps, broadcast: hex => deps.simulateBroadcast ? deps.simulateBroadcast(fetch, hex) : reader.broadcast(hex) };
}

// ---- unspent outputs of an address -------------------------------------------------------------------------

export interface UnspentRow {
  txid: string;
  vout: number;
  value: bigint;
  /** What the row says about its transaction: `null` when the row does not say. */
  confirmed: boolean | null;
  /** The node says a transaction not yet in a block already spends it. */
  spentInMempool: boolean;
}

export function unspentUrl(address: string): string {
  if (!TESTNET_ADDRESS.test(address)) refuse("ARGUMENT", `${address} is not a BSV testnet address`);
  return `${BASE}/address/${address}/unspent`;
}

/** `GET /address/{address}/unspent`, through the paced front door. */
export async function fetchUnspent(fetch: FetchLike, address: string): Promise<unknown> {
  const url = unspentUrl(address);
  const response = await fetch(url, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(WOC_TIMEOUT_MS),
    headers: { "User-Agent": WOC_USER_AGENT, Accept: "text/plain, application/json" },
  });
  if (response.redirected || (response.url && response.url !== url)) refuse("READ", "the node answered the unspent question with a redirect, which was not followed");
  if (response.status !== 200) {
    refuse("READ", `WhatsOnChain (test) did not answer GET /address/<address>/unspent: HTTP ${response.status}`);
  }
  const text = await response.text();
  if (text.length > WOC_MAX_RESPONSE_BYTES) refuse("READ", "the node's unspent answer is larger than this harness reads");
  try {
    return JSON.parse(text);
  } catch {
    return refuse("READ", "the node's unspent answer is not JSON");
  }
}

/**
 * The rows of an unspent answer. WhatsOnChain has answered this route in more than one shape (a bare
 * array is what the node answered when this was written and what this repository's other callers
 * read; its documented `/unspent/all` wraps the rows in `result`, and the brief's shape in
 * `unspent_outputs`), so all three are read and anything else is
 * refused. One malformed row refuses the whole answer: a list that cannot be read is not a list to spend from.
 */
export function parseUnspentRows(body: unknown): UnspentRow[] {
  let rows: unknown;
  if (Array.isArray(body)) rows = body;
  else {
    const wrapper = body as Record<string, unknown> | null;
    if (wrapper && typeof wrapper === "object" && Array.isArray(wrapper.result) && (wrapper.error === undefined || wrapper.error === "")) rows = wrapper.result;
    else if (wrapper && typeof wrapper === "object" && Array.isArray(wrapper.unspent_outputs)) rows = wrapper.unspent_outputs;
    else refuse("READ", "the node's unspent answer is not a list of outputs");
  }
  const out: UnspentRow[] = [];
  const seen = new Set<string>();
  for (const row of rows as unknown[]) {
    const record = row as Record<string, unknown> | null;
    if (!record || typeof record !== "object") refuse("READ", "a row of the unspent answer is not an output");
    const { tx_hash, tx_pos, value } = record;
    if (!isHex32(tx_hash) || !Number.isSafeInteger(tx_pos) || (tx_pos as number) < 0 || (tx_pos as number) > 0xffffffff
      || !Number.isSafeInteger(value) || (value as number) < 0) {
      refuse("READ", "a row of the unspent answer is not a transaction id, an output index and a value");
    }
    const key = `${tx_hash}:${tx_pos}`;
    if (seen.has(key)) refuse("READ", "the node's unspent answer names one output twice");
    seen.add(key);
    const height = record.height;
    const status = record.status;
    out.push({
      txid: tx_hash, vout: tx_pos as number, value: BigInt(value as number),
      confirmed: status === "confirmed" ? true : status === "unconfirmed" ? false
        : Number.isSafeInteger(height) ? (height as number) >= 1 : null,
      spentInMempool: record.isSpentInMempoolTx === true,
    });
  }
  return out;
}
