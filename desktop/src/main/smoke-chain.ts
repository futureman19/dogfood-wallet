import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Smoke and drive runs only, never a normal run: the ONE `fetch` the --smoke chain reader has
// (main/index.ts builds it for a --smoke launch). It has no network. It answers from one scripted
// file that the drive's test wrote into the TEMPORARY data directory before the launch,
// smoke-chain-answer.json, and from nothing else: every other request throws, so no chain can be
// reached from a smoke run even by mistake.
//
// The file:
//   { txid, hex }                       the transaction that holds the fixture Box: the chain lookup of
//                                       the import by transaction id
//     boxes?: [{ txid, hex, confirmations? }]
//                                       every other transaction that holds a Box the journey moves.
//                                       The chain check before an owner signature reads it back, asks
//                                       its standing (confirmations, 6 unless written) and whether
//                                       its output was spent (the node's 404: nobody spent it)
//     coins?: { address, list, hex }     the wallet's confirmed coins, as the node lists them for the
//                                       address: the fee of a move is paid from them
//                                       ({ tx_hash, tx_pos, value, height } rows, and each coin's hex) }

/** A transaction the scripted chain knows, and how it stands. */
export interface SmokeChainBox {
  txid: string;
  hex: string;
  /** Confirmations the node reports; 6 (the protocol's minimum) unless written. */
  confirmations?: number;
}

export interface SmokeChainCoins {
  address: string;
  list: { tx_hash: string; tx_pos: number; value: number; height: number }[];
  hex: Record<string, string>;
}

export interface SmokeChainAnswer {
  txid: string;
  hex: string;
  boxes?: SmokeChainBox[];
  coins?: SmokeChainCoins;
}

const HEX64 = /^[a-f0-9]{64}$/;

/** The scripted answers of this data directory, or null when the test wrote none. */
export function smokeChainAnswer(dataDir: string): SmokeChainAnswer | null {
  const path = join(dataDir, "smoke-chain-answer.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as SmokeChainAnswer;
}

/** Every transaction the file names, by id: the fixture Box's and those of `boxes`. */
function known(answer: SmokeChainAnswer | null): Map<string, SmokeChainBox> {
  const boxes = new Map<string, SmokeChainBox>();
  if (!answer) return boxes;
  if (HEX64.test(answer.txid) && typeof answer.hex === "string") boxes.set(answer.txid, { txid: answer.txid, hex: answer.hex });
  for (const box of answer.boxes ?? []) if (HEX64.test(box.txid) && typeof box.hex === "string") boxes.set(box.txid, box);
  return boxes;
}

/**
 * The offline `fetch`. Answers, for the transactions and the address the file names, what the node
 * answers a read: the hex, the details (in a block, with its confirmations), an unspent outpoint (404),
 * the address's unspent list. Anything else is refused before anything could be sent.
 */
export function offlineFetchFor(dataDir: string): typeof fetch {
  // the reader's routes hang off `/v1/bsv/main/` of whatever host this build pins (src/boxsv/woc.ts); the host is not read here
  const base = "/v1/bsv/main/";
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const answer = smokeChainAnswer(dataDir);
    const text = String(url);
    const start = text.indexOf(base);
    if (init?.method === "GET" && start >= 0) {
      const route = text.slice(start + base.length - 1);
      const tx = /^\/tx\/([a-f0-9]{64})(\/.*)?$/.exec(route);
      if (tx?.[1] && answer) {
        const box = known(answer).get(tx[1]);
        const coin = answer.coins?.hex[tx[1]];
        if (box) {
          if (tx[2] === "/hex") return new Response(box.hex);
          if (tx[2] === undefined) return json({ txid: box.txid, blockheight: 800_000, confirmations: box.confirmations ?? 6 });
        }
        if (tx[2] === "/hex" && coin !== undefined) return new Response(coin);
        if (/^\/\d+\/spent$/.test(tx[2] ?? "") && (box !== undefined || coin !== undefined)) return new Response("Not Found", { status: 404 });
      }
      const address = /^\/address\/([1-9A-HJ-NP-Za-km-z]{25,35})\/unspent$/.exec(route);
      if (address?.[1] && answer?.coins?.address === address[1]) return json(answer.coins.list);
    }
    throw new Error("the smoke run has no network: nothing is asked of any chain");
  }) as unknown as typeof fetch;
  return fetchFn;
}
