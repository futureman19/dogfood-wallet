// Public constants of the G3 testnet rehearsal: the collection this harness recognises, the Box it
// rehearses, and the journey values. Nothing here is a secret and nothing here is a product constant:
// the desktop app still recognises the network-0 fixture collection only. This file is the ONE place
// the harness pins its collection; a change to any value here is a change of what is rehearsed.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { loadTemplate, type BoxTemplate, type TemplatePin } from "../../../src/boxsv/core/state";

/** WhatsOnChain network name. The harness is fixed to the BSV test network; anything else is refused. */
export const WOC_NETWORK = "test" as const;
/** The wallet policy network of testnet (00 fixture, 01 testnet, 02 mainnet). */
export const POLICY_NETWORK = 1;
/** The compiled contract inside the repository: read from disk, never from a network. */
export const ARTIFACT_FILE = "testdata/boxsv/qps2box.json";

/**
 * The G3 rehearsal collection of bsv-vault-box (`vault/qps2/artifacts/collections/g3-testnet.json`,
 * rebuilt for the D22 contract): a test identity on network 01, so it rehearses identity, template
 * and pin. `loadTemplate` refuses an artifact whose md5 or masked template hash differs from this pin,
 * which is also what keeps the pin from being re-pointed at another network.
 */
export const COLLECTION: TemplatePin = {
  artifactMd5: "db24a72ba5f80c5209fef6f5fddbb1bd",
  network: 1,
  issuerId: "c588e9c3efbea7445e8a72908670506aeb7d3c4f35a409ce9396f17e1c93980a",
  collectionId: "47981964fd629511d9bec0b66dcaf6b80ae57119455e75526e778c8007c0f64b",
  maskedTemplateHash: "b744a1e9af3c288d535e1d99f43267f74620fbe15c2c87bbed4462dc144567fd",
};
/** Box 1 of the rehearsal collection. */
export const BOX_NUMBER = 1;
export const BOX_ID = "a569bb06ccfad7c08d34ff84edc690ba187524c41226ad491d037fe179315550";

export const repoRoot = resolve(import.meta.dir, "../../..");

/** The pinned collection template. Throws unless the artifact on disk is exactly the pinned one. */
export function loadRehearsalTemplate(): BoxTemplate {
  return loadTemplate(readFileSync(join(repoRoot, ARTIFACT_FILE), "utf8"), COLLECTION);
}

/** The public explorer page of a transaction on BSV testnet. */
export function explorerTx(txid: string): string {
  return `https://test.whatsonchain.com/tx/${txid}`;
}

// ---- journey values ---------------------------------------------------------------------------------------

/** The deposit gives the Box 1,000 sats. */
export const DEPOSIT_SATS = 1000n;
/** seal: the manifest is SHA-256 of the UTF-8 text. */
export const SEAL_MANIFEST_TEXT = "BoxSV G3 rehearsal - Genesis (testnet rehearsal) Box 1";
/** reseal: a different manifest. */
export const RESEAL_MANIFEST_TEXT = `${SEAL_MANIFEST_TEXT} - seal 2`;
/** list: 2,500 sats, paid to the listing wallet's own address. */
export const LIST_PRICE_SATS = 2500n;
/** withdraw: 500 sats to the owner's own address. */
export const WITHDRAW_SATS = 500n;
/** addValue: 1,000 sats. */
export const ADD_VALUE_SATS = 1000n;

/** Miner fee: 1 sat per byte, as the quoted rate the wallet core requires before anything is signed. */
export const FEE_RATE = { sats: 1n, bytes: 1n } as const;
/**
 * The approved cap of one transaction's miner fee. An owner move is about 100,000 bytes, so at
 * 1 sat/byte it costs about 100,000 sats; the cap is two and a half times that.
 */
export const MAX_FEE_SATS = 250_000n;
/** A fee input must leave room for a change output of at least this many sats (core/build.ts MIN_CHANGE_SATS). */
export const MIN_CHANGE_SATS = 1000n;

/** Confirmations the transaction that holds the Box must have before anything is signed, and before a move is applied. */
export const DEFAULT_MIN_CONFIRMATIONS = 6;
/** The watch asks the chain about every 60 seconds. */
export const WATCH_POLL_MS = 60_000;
/** How long one command follows its own transaction before it stops and reports: 3 hours. */
export const DEFAULT_WATCH_TIMEOUT_MS = 3 * 60 * 60 * 1000;

/** Any two requests to the node are at least this far apart (the node throttles quick requests with HTTP 429). */
export const REQUEST_GAP_MS = 2_000;
/** A throttled READ is asked again after 30 s, then after 60 s, as `WocReader` does. A broadcast is never asked again. */
export const READ_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000];

/** How far one chain walk may go: every step is a network request. */
export const MAX_WALK_STEPS = 1_000;

/** The manifest hash of a seal: SHA-256 of the UTF-8 text. */
export function manifestOf(text: string): string {
  return toHex(sha256(utf8(text)));
}
