import { Transaction } from "@bsv/sdk";
import { isHex32 } from "./core/bytes";
import { ChainError, type ChainReader, type SpentStatus, type TxStatus } from "./core/chain";

// The WhatsOnChain adapter: the ONE place in the BoxSV wallet that turns the watch's questions into
// HTTP requests (bsv-vault-box #42, G3 preparation). The core stays pure; this file is the only
// thing that knows a URL, and even it reaches the network only through the `fetch` it is handed.
//
// Conventions, taken from this repository's other chain helpers (btc.ts, gryd-buy.ts, send.ts):
//   - a fixed host and a route built from validated arguments; nothing else is ever requested;
//   - redirects are an error, a request has a deadline, a response has a size cap;
//   - an explicit User-Agent, no API key, no credential, nothing logged;
//   - a READ is retried only while the node throttles it (HTTP 429), DOGFOOD_READ_RETRY_MS as elsewhere;
//   - a BROADCAST is sent exactly once. Any outcome other than the node naming the transaction's own
//     id is reported as unclear or rejected, and the caller is told never to send it again.
//
// Every 404 is read as the node saying "I do not know that" (a transaction it has not seen, an
// outpoint nobody spent), which is the same reading the owner's checker makes. A read the node
// answers with anything unexpected throws ChainError("READ"), which the watch treats as an
// unanswered question: it decides nothing.
//
// No WhatsOnChain API was called while this file was written. Its tests use a scripted `fetch`.

export type WocNetwork = "main" | "test";

const WOC_HOST = "https://api.whatsonchain.com";
export const WOC_USER_AGENT = "Dogfood-Wallet/0.1 (owner-operated BoxSV wallet)";
export const WOC_TIMEOUT_MS = 30_000;
export const WOC_MAX_RESPONSE_BYTES = 8_000_000;
/** Only this much of a refusal is ever quoted back: a node's error page is not a message board. */
const ERROR_QUOTE_BYTES = 2_000;
const DEFAULT_READ_RETRY_MS = [30_000, 60_000];
const READ_RETRY_ENV = "DOGFOOD_READ_RETRY_MS";
const TXID_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^[0-9a-f]+$/;

/** A request as pure data: a test checks the method, URL, headers and body without any network. */
export interface WocRequest {
  /** The route, for messages and for the request checks; never contains anything but validated ids. */
  label: string;
  method: "GET" | "POST";
  url: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
}

export interface WocAnswer {
  status: number;
  text: string;
}

function rejected(message: string): never {
  throw new ChainError("ARGUMENT", `REJECTED: ${message}`);
}

export function wocBase(network: WocNetwork): string {
  if (network !== "main" && network !== "test") rejected("the WhatsOnChain network must be main or test");
  return `${WOC_HOST}/v1/bsv/${network}`;
}

function txidOf(value: unknown): string {
  if (!isHex32(value)) rejected("txid must be 32 bytes of lowercase hex");
  return value;
}

function voutOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) rejected("the output index must be an integer between 0 and 4294967295");
  return value;
}

function signedHexOf(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length % 2 !== 0 || !HEX_RE.test(value)) rejected("the signed transaction must be lowercase hex");
  return value;
}

const READ_HEADERS: Readonly<Record<string, string>> = { "User-Agent": WOC_USER_AGENT, Accept: "text/plain, application/json" };

/** GET /tx/{txid}/hex : the raw transaction. */
export function txHexRequest(network: WocNetwork, txid: string): WocRequest {
  const id = txidOf(txid);
  return { label: `GET /tx/${id}/hex`, method: "GET", url: `${wocBase(network)}/tx/${id}/hex`, headers: READ_HEADERS };
}

/** GET /tx/{txid} : the transaction's details, the same route the owner's checker reads. */
export function txStatusRequest(network: WocNetwork, txid: string): WocRequest {
  const id = txidOf(txid);
  return { label: `GET /tx/${id}`, method: "GET", url: `${wocBase(network)}/tx/${id}`, headers: READ_HEADERS };
}

/** GET /tx/{txid}/{vout}/spent : the transaction and input that spent the outpoint, when one did. */
export function outpointSpentRequest(network: WocNetwork, txid: string, vout: number): WocRequest {
  const id = txidOf(txid);
  const index = voutOf(vout);
  return { label: `GET /tx/${id}/${index}/spent`, method: "GET", url: `${wocBase(network)}/tx/${id}/${index}/spent`, headers: READ_HEADERS };
}

/** POST /tx/raw with {"txhex": ...}, the body shape src/send.ts already uses. */
export function broadcastRequest(network: WocNetwork, txHex: string): WocRequest {
  const hex = signedHexOf(txHex);
  return {
    label: "POST /tx/raw", method: "POST", url: `${wocBase(network)}/tx/raw`,
    headers: { "User-Agent": WOC_USER_AGENT, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ txhex: hex }),
  };
}

// ---- reading the node's answers ------------------------------------------------------------------

function unreadable(what: string): never {
  throw new ChainError("READ", `WhatsOnChain answered with something that is not ${what}`);
}

/** The raw transaction exactly as the node sent it. The watch proves it hashes to its id. */
export function parseTxHexBody(text: string): string {
  const hex = text.trim();
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX_RE.test(hex)) unreadable("transaction hex");
  return hex;
}

/**
 * The transaction's standing. In a block only when the node says so with a block height and a
 * confirmation count of at least 1; known but not in a block when it returns the transaction
 * without them; anything else (another transaction's details, a count that is not a number) is
 * not an answer and is refused.
 */
export function parseTxStatusBody(json: unknown, txid: string): TxStatus {
  const row = json as Record<string, unknown> | null;
  if (!row || typeof row !== "object" || Array.isArray(row) || row.txid !== txid) unreadable("the details of that transaction");
  const height = row.blockheight;
  const confirmations = row.confirmations;
  if (confirmations == null && (height == null || height === -1) && row.blockhash == null && Array.isArray(row.vin) && Array.isArray(row.vout) && Number.isSafeInteger(row.size)) return {exists:true, confirmed:false, height:null, confirmations:0};
  if (height !== undefined && height !== null && (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0)) unreadable("a block height");
  if (typeof confirmations !== "number" || !Number.isSafeInteger(confirmations) || confirmations < 0) unreadable("a confirmation count");
  if (confirmations < 1) return { exists: true, confirmed: false };
  if (typeof height !== "number") unreadable("a confirmed transaction");
  return { exists: true, confirmed: true, height, confirmations };
}

/** The spending transaction and the input that spends the outpoint. The watch proves both. */
export function parseSpentBody(json: unknown): SpentStatus {
  const row = json as Record<string, unknown> | null;
  if (!row || typeof row !== "object" || Array.isArray(row)) unreadable("a spend status");
  if (typeof row.txid !== "string" || !TXID_RE.test(row.txid) || typeof row.vin !== "number" || !Number.isSafeInteger(row.vin) || row.vin < 0) {
    unreadable("the transaction and input that spent the outpoint");
  }
  return { spent: true, spendingTxid: row.txid };
}

/** The node's broadcast acknowledgement: a JSON string holding the id of the transaction that was sent, and nothing else. */
export function parseBroadcastBody(json: unknown, expectedTxid: string): string {
  if (typeof json !== "string" || !TXID_RE.test(json)) {
    throw new ChainError("BROADCAST_UNCLEAR", "WhatsOnChain accepted the request but did not name the transaction it received. It is not sent again: check the chain for the transaction first.");
  }
  if (json !== expectedTxid) {
    throw new ChainError("BROADCAST_UNCLEAR", `WhatsOnChain acknowledged transaction ${json}, not the ${expectedTxid} that was sent. It is not sent again: check the chain for both first.`);
  }
  return json;
}

/** A message free of anything but printable text, and short. Node error pages and stack text pass through here. */
export function describeWocError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[^\x20-\x7e]/g, "?").slice(0, 200) || "no detail";
}

function quote(text: string): string {
  const flat = text.trim().slice(0, 200).replace(/[^\x20-\x7e]/g, "?");
  return flat === "" ? "" : `: ${flat}`;
}

export function readRetryDelaysMs(): number[] {
  const raw = process.env[READ_RETRY_ENV];
  if (raw === undefined) return DEFAULT_READ_RETRY_MS;
  return raw.split(",").map((part) => part.trim()).filter((part) => part !== "").map(Number).filter((ms) => Number.isFinite(ms) && ms >= 0);
}

/** Reads a body up to `limit` bytes and no further, and stops when the request's deadline passes. */
async function readBounded(response: Response, signal: AbortSignal, limit: number): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let length = 0;
  let truncated = false;
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => { void reader.cancel(); reject(new Error("no answer within the time limit")); }, { once: true });
  });
  try {
    while (true) {
      signal.throwIfAborted();
      const row = await Promise.race([reader.read(), aborted]);
      if (row.done) break;
      const room = limit - length;
      if (row.value.length > room) { chunks.push(row.value.subarray(0, Math.max(0, room))); truncated = true; break; }
      length += row.value.length;
      chunks.push(row.value);
    }
  } finally {
    await reader.cancel();
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

// ---- the reader -----------------------------------------------------------------------------------

export interface WocReaderOptions {
  network: WocNetwork;
  /** The `fetch` to use. Tests hand in a scripted one; nothing here needs the real one to be reached. */
  fetchFn?: typeof fetch;
  /** Waits before each retry of a throttled read. Default: DOGFOOD_READ_RETRY_MS, or 30 s then 60 s. */
  readRetryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  /** Largest response body read whole; default 8,000,000 bytes, far above any Box transaction. */
  maxResponseBytes?: number;
}

export type OutpointSpendStatus = "unspent" | "spent" | "unknown";
export interface PreSendReader {
  outpointSpendStatus(txid: string, vout: number): Promise<OutpointSpendStatus>;
}

export class WocReader implements ChainReader, PreSendReader {
  readonly network: WocNetwork;
  private readonly fetchFn: typeof fetch;
  private readonly retryDelays: number[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxResponseBytes: number;

  constructor(options: WocReaderOptions) {
    if (!options || typeof options !== "object") rejected("the WhatsOnChain reader needs its network");
    this.network = options.network;
    wocBase(this.network);
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.retryDelays = options.readRetryDelaysMs ?? readRetryDelaysMs();
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxResponseBytes = options.maxResponseBytes ?? WOC_MAX_RESPONSE_BYTES;
  }

  /** The raw transaction. Unknown to the node: ChainError("READ"), which the watch treats as unreadable. */
  async unspent(address: string) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{25,35}$/.test(address)) rejected("invalid BSV address");
    const path = `/address/${address}/unspent`;
    const answer = await this.read({ label: `GET ${path}`, method: "GET", url: wocBase(this.network) + path, headers: READ_HEADERS });
    let rows: unknown;
    try { rows = JSON.parse(answer?.text ?? ""); } catch { return unreadable("an unspent list"); }
    if (!Array.isArray(rows)) return unreadable("an unspent list");
    return rows.map((row: unknown) => {
      if (!row || typeof row !== "object") return unreadable("an unspent list");
      const { tx_hash: txid, tx_pos: vout, value: satoshis, height } = row as Record<string, unknown>;
      if (typeof txid !== "string" || !TXID_RE.test(txid) ||
          typeof vout !== "number" || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff ||
          typeof satoshis !== "number" || !Number.isSafeInteger(satoshis) || satoshis < 0 ||
          typeof height !== "number" || !Number.isSafeInteger(height)) return unreadable("an unspent list");
      return { txid, vout, satoshis, height };
    });
  }

  async fetchTxHex(txid: string): Promise<string> {
    const request = txHexRequest(this.network, txid);
    const answer = await this.read(request);
    if (answer === null) throw new ChainError("READ", `HTTP 404: the transaction is not known to the node (${request.label} on ${this.network}).`);
    return parseTxHexBody(answer.text);
  }

  /** The transaction's standing; a transaction the node does not know is reported as absent. */
  async txStatus(txid: string): Promise<TxStatus> {
    const request = txStatusRequest(this.network, txid);
    const answer = await this.read(request);
    if (answer === null) return { exists: false, confirmed: false };
    let json: unknown;
    try { json = JSON.parse(answer.text); } catch { return unreadable("transaction details (the body is not JSON)"); }
    return parseTxStatusBody(json, txid);
  }

  /** Unlike a watch, a send needs an explicit answer on this press. Never enter the retry loop. */
  async outpointSpendStatus(txid: string, vout: number): Promise<OutpointSpendStatus> {
    try {
      const answer = await this.send(outpointSpentRequest(this.network, txid, vout), "read");
      if (answer.status === 404) return "unspent";
      if (answer.status !== 200) return "unknown";
      const row = JSON.parse(answer.text);
      if (!row || typeof row !== "object" || Array.isArray(row) || row.spent === false) return "unknown";
      return typeof row.txid === "string" && /^[0-9a-f]{64}$/.test(row.txid) &&
        Number.isInteger(row.vin) && row.vin >= 0 ? "spent" : "unknown";
    } catch { return "unknown"; }
  }

  /** Who spent the outpoint; an outpoint the node shows nobody as having spent is reported unspent. */
  async outpointSpent(txid: string, vout: number): Promise<SpentStatus> {
    const request = outpointSpentRequest(this.network, txid, vout);
    const answer = await this.read(request);
    if (answer === null) return { spent: false, spendingTxid: null };
    let json: unknown;
    try { json = JSON.parse(answer.text); } catch { return unreadable("a spend status (the body is not JSON)"); }
    return parseSpentBody(json);
  }

  /**
   * Sends a signed transaction ONCE. This build sends to BSV mainnet only. A PROVEN refusal
   * (nothing was sent, or the server refused the request: PROVEN_REFUSAL_STATUSES) is
   * ChainError("BROADCAST_REJECTED"); every other outcome is ChainError("BROADCAST_UNCLEAR"): the
   * transaction may or may not have been accepted. Neither is ever retried, and the unclear message
   * says not to send it again.
   */
  async broadcast(txHex: string): Promise<{ txid: string }> {
    if (this.network !== "main") {
      throw new ChainError("BROADCAST_REJECTED", "This wallet broadcasts on the real BSV network (mainnet) only. Nothing was sent.");
    }
    const expected = expectedTxid(txHex);
    const request = broadcastRequest(this.network, txHex);
    const answer = await this.send(request, "broadcast");
    if (answer.status < 200 || answer.status >= 300) {
      if (!PROVEN_REFUSAL_STATUSES.has(answer.status)) {
        throw new ChainError("BROADCAST_UNCLEAR", `WhatsOnChain (main) gave no clear answer: HTTP ${answer.status}${quote(answer.text)} The transaction may or may not have been accepted; it is not sent again, check the chain for it first.`);
      }
      throw new ChainError("BROADCAST_REJECTED", `WhatsOnChain (main) did not accept the transaction: HTTP ${answer.status}${quote(answer.text)} Nothing was sent again.`);
    }
    let json: unknown;
    try { json = JSON.parse(answer.text); } catch {
      throw new ChainError("BROADCAST_UNCLEAR", "WhatsOnChain accepted the request but its acknowledgement could not be read. It is not sent again: check the chain for the transaction first.");
    }
    return { txid: parseBroadcastBody(json, expected) };
  }

  /**
   * One read, retried only while the node throttles it (HTTP 429). Null: the node answered 404,
   * "I do not know that", which each caller reads for its own question.
   */
  private async read(request: WocRequest): Promise<WocAnswer | null> {
    for (let attempt = 0; ; attempt++) {
      const answer = await this.send(request, "read");
      if (answer.status === 200) return answer;
      if (answer.status === 404) return null;
      if (answer.status !== 429 || attempt >= this.retryDelays.length) {
        throw new ChainError("READ", `WhatsOnChain (${this.network}) did not answer ${request.label}: HTTP ${answer.status}${quote(answer.text)}.`);
      }
      await this.sleep(this.retryDelays[attempt]!);
    }
  }

  /** The hardened request both paths share. It never retries and never follows a redirect. */
  private async send(request: WocRequest, kind: "read" | "broadcast"): Promise<WocAnswer> {
    const code = kind === "read" ? "READ" : "BROADCAST_UNCLEAR";
    const again = kind === "broadcast" ? " The transaction may or may not have been accepted; it is not sent again, check the chain for it first." : "";
    const signal = AbortSignal.timeout(WOC_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchFn(request.url, {
        method: request.method, redirect: "error", signal, headers: { ...request.headers }, ...(request.body === undefined ? {} : { body: request.body }),
      });
    } catch (error) {
      throw new ChainError(code, `WhatsOnChain (${this.network}) gave no answer to ${request.label} (${describeWocError(error)}).${again}`);
    }
    const refused = (reason: string): ChainError => new ChainError(code, `WhatsOnChain (${this.network}) ${reason}.${again}`);
    if (response.redirected || (response.url && response.url !== request.url)) throw refused("answered with a redirect, which was not followed");
    const ok = response.status >= 200 && response.status < 300;
    const body = await readBounded(response, signal, ok ? this.maxResponseBytes : ERROR_QUOTE_BYTES);
    if (body.truncated && ok) throw refused(`sent a response larger than ${this.maxResponseBytes} bytes`);
    return { status: response.status, text: body.truncated ? `${body.text} …` : body.text };
  }
}

/**
 * The only server answers that PROVE a broadcast was refused, so that nothing was accepted: the server's
 * own client refusals - a rejected transaction (400), a refused key or permission (401, 403), a missing
 * route (404), a too large request (413), a throttle (429). Every other answer - a timeout (408), any
 * server or gateway failure, a redirect - leaves the outcome unknown: the bytes may have been accepted.
 */
const PROVEN_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 413, 429]);

/** The id of exactly these bytes, so a broadcast acknowledgement can be held against them. */
function expectedTxid(txHex: string): string {
  const hex = signedHexOf(txHex);
  let tx: Transaction;
  try {
    tx = Transaction.fromHex(hex);
  } catch {
    return rejected("the signed transaction could not be read as a transaction");
  }
  if (tx.toHex() !== hex) rejected("the signed transaction is not in canonical form");
  return tx.id("hex");
}