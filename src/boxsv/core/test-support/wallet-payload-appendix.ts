import { PrivateKey } from "@bsv/sdk";
import { canonicalJson } from "../bytes";
import type { WalletContainerErrorCode, WalletPayload } from "../wallet-container";
import { c1Payload } from "./wallet-container";

// Fixtures for design/issue42/wallet-payload.md. All key material comes from the published C1
// fixture; the remaining values repeat the independent reader's existing fixture bytes. NEVER FUND.
const c1 = c1Payload();
const NOW = c1.createdAt;
const BOX_ID = "11".repeat(32);
const KEY_ID = "22".repeat(32);
const TARGET_KEY_ID = "33".repeat(32);
const ISSUER_ID = "44".repeat(32);
const TXID = "55".repeat(32);
const COLLECTION_ID = "66".repeat(32);
const TX_HEX = "01000000";
const TX_SHA256 = "67abdd721024f0ff4e0b3f4c2fc13bc5bad42d0b7851d456d88d203d15aaa450";
const INTENT_ID = "fixture-intent";
const ARCHIVE_ID = `${KEY_ID}.${INTENT_ID}`;

/** One minimal payload containing every payload record kind and every optional field. */
export const APPENDIX_EXAMPLE = {
  archive: [{ id: ARCHIVE_ID, tx: TX_HEX }],
  boxSeed: c1.boxSeed,
  bsv: c1.bsv,
  createdAt: NOW,
  ledger: [{
    version: 1,
    keyId: KEY_ID,
    intentId: INTENT_ID,
    state: "signed",
    reason: "fixture reason",
    bytes: { file: `${ARCHIVE_ID}.tx`, sha256: TX_SHA256, length: 4 },
    created: NOW,
    updated: NOW,
  }],
  lines: [{
    boxId: BOX_ID,
    index: 0,
    keyIds: [TARGET_KEY_ID],
    label: "Caja nº 7 — ☑",
    receiveKeyId: KEY_ID,
    startGen: 0,
    state: "bound",
  }],
  nextLine: 1,
  payloadVersion: 1,
  registry: [{
    boxId: BOX_ID,
    label: "Caja nº 7 — ☑",
    network: 0,
    issuerId: ISSUER_ID,
    collectionId: COLLECTION_ID,
    outpoint: { txid: TXID, vout: 0, satoshis: "1" },
    scriptHex: "00",
    official: false,
    officialReasons: ["fixture only"],
    holder: "self",
    pending: {
      action: "seal",
      planDigest: ISSUER_ID,
      keyId: KEY_ID,
      intentId: INTENT_ID,
      txid: TXID,
      bytes: 4,
      feeSats: "1",
      targetKeyId: TARGET_KEY_ID,
      successor: {
        owner: TARGET_KEY_ID,
        phase: "SEALED",
        phaseCode: 1,
        sealNo: "1",
        gen: "1",
        contentRef: ISSUER_ID,
        price: "0",
        sellerHash: "00".repeat(20),
      },
      claimTxHex: null,
      signedAt: NOW,
      exportedTo: "fixture path",
      exportedAt: NOW,
      broadcastAt: NOW,
      watch: { version: 1, status: "pending", futureField: { arbitrary: "value" } },
      handoffOutcome: "unclear",
    },
    lost: {
      kind: "raced",
      reason: "fixture only",
      at: NOW,
      outpoint: { txid: TXID, vout: 0 },
      byTxid: TXID,
      spentBy: null,
    },
    history: [{
      action: "seal",
      txid: TXID,
      fromTxid: TXID,
      fromVout: 0,
      toKeyId: TARGET_KEY_ID,
      at: NOW,
      via: "owner",
      signingKey: KEY_ID,
    }],
    importedAt: NOW,
    updatedAt: NOW,
  }],
  revision: 7,
} as unknown as WalletPayload;

export const APPENDIX_EXAMPLE_TEXT = canonicalJson(APPENDIX_EXAMPLE);

export interface PayloadCounterExample {
  readonly id: string;
  readonly change: string;
  readonly expected: string;
  readonly mutate: (value: any) => void;
}

const pending = (value: any): any => value.registry[0].pending;
const successor = (value: any): any => pending(value).successor;
const history = (value: any): any => value.registry[0].history[0];
const lost = (value: any): any => value.registry[0].lost;

/**
 * Every schema refusal named by the appendix. `expected` follows the common prefix
 * `wallet container: the payload is not valid: `.
 */
export const PAYLOAD_COUNTER_EXAMPLES: readonly PayloadCounterExample[] = [
  { id: "P001", change: "payloadVersion is 2", expected: "payloadVersion must be 1, not 2", mutate: (v) => { v.payloadVersion = 2; } },
  { id: "P002", change: "an unknown top-level key", expected: "owner is an unknown field", mutate: (v) => { v.owner = "unknown"; } },
  { id: "P003", change: "the top-level lines key is missing", expected: "the payload is missing the field lines", mutate: (v) => { delete v.lines; } },
  { id: "P004", change: "archive is not an array", expected: "archive must be an array", mutate: (v) => { v.archive = null; } },
  { id: "P005", change: "an archive entry is not an object", expected: "archive[0] must be an object", mutate: (v) => { v.archive[0] = null; } },
  { id: "P006", change: "an unknown archive-entry key", expected: "archive[0].extra is an unknown field", mutate: (v) => { v.archive[0].extra = true; } },
  { id: "P007", change: "an archive-entry key is missing", expected: "archive[0] is missing the field tx", mutate: (v) => { delete v.archive[0].tx; } },
  { id: "P008", change: "an empty archive id", expected: "archive[0].id must be `<keyId>.<intentId>`", mutate: (v) => { v.archive[0].id = ""; } },
  { id: "P009", change: "a 201-character archive id", expected: "archive[0].id must be `<keyId>.<intentId>`", mutate: (v) => { v.archive[0].id = "x".repeat(201); } },
  { id: "P010", change: "empty variable-length hex", expected: "archive[0].tx must be an even number of lowercase hex digits", mutate: (v) => { v.archive[0].tx = ""; } },
  { id: "P011", change: "uppercase variable-length hex", expected: "archive[0].tx must be an even number of lowercase hex digits", mutate: (v) => { v.archive[0].tx = "AA"; } },
  { id: "P012", change: "odd-length variable-length hex", expected: "archive[0].tx must be an even number of lowercase hex digits", mutate: (v) => { v.archive[0].tx = "0"; } },
  { id: "P013", change: "a duplicate archive id", expected: "archive is not strictly ascending at position 1: it must be ascending, without duplicates", mutate: (v) => { v.archive.push(v.archive[0]); } },
  { id: "P014", change: "an unknown ledger-record key", expected: "ledger[0].extra is an unknown field", mutate: (v) => { v.ledger[0].extra = true; } },
  { id: "P015", change: "a ledger-record key is missing", expected: "ledger[0] is missing the field created", mutate: (v) => { delete v.ledger[0].created; } },
  { id: "P016", change: "ledger version 2", expected: "ledger[0].version must be 1", mutate: (v) => { v.ledger[0].version = 2; } },
  { id: "P017", change: "a short ledger keyId", expected: "ledger[0].keyId must be 32 bytes of lowercase hex", mutate: (v) => { v.ledger[0].keyId = "00"; } },
  { id: "P018", change: "an empty ledger intentId", expected: "ledger[0].intentId must be 1..128 characters", mutate: (v) => { v.ledger[0].intentId = ""; } },
  { id: "P019", change: "a 129-character ledger intentId", expected: "ledger[0].intentId must be 1..128 characters", mutate: (v) => { v.ledger[0].intentId = "x".repeat(129); } },
  { id: "P020", change: "an unknown ledger state", expected: "ledger[0].state must be one of reserved, signed, released, quarantined", mutate: (v) => { v.ledger[0].state = "spent"; } },
  { id: "P021", change: "a non-text ledger reason", expected: "ledger[0].reason must be text", mutate: (v) => { v.ledger[0].reason = null; } },
  { id: "P022", change: "signed ledger record without bytes", expected: "ledger[0].bytes is required while the key is signed", mutate: (v) => { delete v.ledger[0].bytes; } },
  { id: "P023", change: "released ledger record without bytes", expected: "ledger[0].bytes is required while the key is released", mutate: (v) => { v.ledger[0].state = "released"; delete v.ledger[0].bytes; } },
  { id: "P024", change: "null ledger bytes", expected: "ledger[0].bytes must be an object", mutate: (v) => { v.ledger[0].bytes = null; } },
  { id: "P025", change: "an unknown ledger-bytes key", expected: "ledger[0].bytes.extra is an unknown field", mutate: (v) => { v.ledger[0].bytes.extra = true; } },
  { id: "P026", change: "a ledger-bytes key is missing", expected: "ledger[0].bytes is missing the field file", mutate: (v) => { delete v.ledger[0].bytes.file; } },
  { id: "P027", change: "an empty ledger bytes.file", expected: "ledger[0].bytes.file must not be empty", mutate: (v) => { v.ledger[0].bytes.file = ""; } },
  { id: "P028", change: "a short ledger bytes.sha256", expected: "ledger[0].bytes.sha256 must be 32 bytes of lowercase hex", mutate: (v) => { v.ledger[0].bytes.sha256 = "00"; } },
  { id: "P029", change: "a negative ledger bytes.length", expected: "ledger[0].bytes.length must be an integer", mutate: (v) => { v.ledger[0].bytes.length = -1; } },
  { id: "P030", change: "ledger bytes naming no archive entry", expected: `ledger[0].bytes names the archive entry ${ARCHIVE_ID}, which the archive does not carry`, mutate: (v) => { v.archive = []; } },
  { id: "P031", change: "ledger bytes with the wrong archive SHA-256", expected: `ledger[0].bytes does not describe the archived transaction ${ARCHIVE_ID}: its SHA-256 or length differs`, mutate: (v) => { v.ledger[0].bytes.sha256 = "00".repeat(32); } },
  { id: "P032", change: "ledger bytes with the wrong archive length", expected: `ledger[0].bytes does not describe the archived transaction ${ARCHIVE_ID}: its SHA-256 or length differs`, mutate: (v) => { v.ledger[0].bytes.length = 5; } },
  { id: "P033", change: "a duplicate ledger keyId", expected: "ledger is not strictly ascending at position 1: it must be ascending, without duplicates", mutate: (v) => { v.ledger.push(v.ledger[0]); } },
  { id: "P034", change: "an unknown line-record key", expected: "lines[0].extra is an unknown field", mutate: (v) => { v.lines[0].extra = true; } },
  { id: "P035", change: "a line-record key is missing", expected: "lines[0] is missing the field label", mutate: (v) => { delete v.lines[0].label; } },
  { id: "P036", change: "line index 2^32", expected: "lines[0].index must be an integer", mutate: (v) => { v.lines[0].index = 0x1_0000_0000; } },
  { id: "P037", change: "an unknown line state", expected: "lines[0].state must be one of issued, bound, excluded", mutate: (v) => { v.lines[0].state = "spent"; } },
  { id: "P038", change: "a bound line with null boxId", expected: "lines[0].boxId must be 32 bytes of lowercase hex", mutate: (v) => { v.lines[0].boxId = null; } },
  { id: "P039", change: "a bound line with null startGen", expected: "lines[0].startGen must be an integer", mutate: (v) => { v.lines[0].startGen = null; } },
  { id: "P040", change: "an issued line carrying a Box", expected: "lines[0] is issued and carries neither a Box nor a start generation", mutate: (v) => { v.lines[0].state = "issued"; } },
  { id: "P041", change: "an excluded line carrying a start generation", expected: "lines[0] is excluded and carries neither a Box nor a start generation", mutate: (v) => { v.lines[0].state = "excluded"; v.lines[0].boxId = null; } },
  { id: "P042", change: "line keyIds is not an array", expected: "lines[0].keyIds must be an array", mutate: (v) => { v.lines[0].keyIds = null; } },
  { id: "P043", change: "a short line keyIds entry", expected: "lines[0].keyIds[0] must be 32 bytes of lowercase hex", mutate: (v) => { v.lines[0].keyIds[0] = "00"; } },
  { id: "P044", change: "a non-text line label", expected: "lines[0].label must be text", mutate: (v) => { v.lines[0].label = null; } },
  { id: "P045", change: "a short receiveKeyId", expected: "lines[0].receiveKeyId must be 32 bytes of lowercase hex", mutate: (v) => { v.lines[0].receiveKeyId = "00"; } },
  { id: "P046", change: "a line index equal to nextLine", expected: "lines[0].index is not below the key counter nextLine = 0", mutate: (v) => { v.nextLine = 0; } },
  { id: "P047", change: "nextLine above 2^32", expected: "nextLine must be an integer", mutate: (v) => { v.nextLine = 0x1_0000_0001; } },
  { id: "P048", change: "a duplicate line index", expected: "lines is not strictly ascending at position 1: it must be ascending, without duplicates", mutate: (v) => { v.nextLine = 2; v.lines.push(v.lines[0]); } },
  { id: "P049", change: "a negative revision", expected: "revision must be an integer", mutate: (v) => { v.revision = -1; } },
  { id: "P050", change: "an unknown registry-record key", expected: "registry[0].extra is an unknown field", mutate: (v) => { v.registry[0].extra = true; } },
  { id: "P051", change: "a registry-record key is missing", expected: "registry[0] is missing the field outpoint", mutate: (v) => { delete v.registry[0].outpoint; } },
  { id: "P052", change: "a short registry boxId", expected: "registry[0].boxId must be 32 bytes of lowercase hex", mutate: (v) => { v.registry[0].boxId = "00"; } },
  { id: "P053", change: "a non-text registry label", expected: "registry[0].label must be text", mutate: (v) => { v.registry[0].label = null; } },
  { id: "P054", change: "a negative network", expected: "registry[0].network must be an integer", mutate: (v) => { v.registry[0].network = -1; } },
  { id: "P055", change: "a short issuerId", expected: "registry[0].issuerId must be 32 bytes of lowercase hex", mutate: (v) => { v.registry[0].issuerId = "00"; } },
  { id: "P056", change: "a short collectionId", expected: "registry[0].collectionId must be 32 bytes of lowercase hex", mutate: (v) => { v.registry[0].collectionId = "00"; } },
  { id: "P057", change: "a null registry outpoint", expected: "registry[0].outpoint must be an object", mutate: (v) => { v.registry[0].outpoint = null; } },
  { id: "P058", change: "an unknown registry-outpoint key", expected: "registry[0].outpoint.extra is an unknown field", mutate: (v) => { v.registry[0].outpoint.extra = true; } },
  { id: "P059", change: "a registry-outpoint key is missing", expected: "registry[0].outpoint is missing the field satoshis", mutate: (v) => { delete v.registry[0].outpoint.satoshis; } },
  { id: "P060", change: "a short outpoint txid", expected: "registry[0].outpoint.txid must be 32 bytes of lowercase hex", mutate: (v) => { v.registry[0].outpoint.txid = "00"; } },
  { id: "P061", change: "a negative outpoint vout", expected: "registry[0].outpoint.vout must be an integer", mutate: (v) => { v.registry[0].outpoint.vout = -1; } },
  { id: "P062", change: "numeric outpoint satoshis", expected: "registry[0].outpoint.satoshis must be a whole number written as decimal digits", mutate: (v) => { v.registry[0].outpoint.satoshis = 1; } },
  { id: "P063", change: "21-digit outpoint satoshis", expected: "registry[0].outpoint.satoshis must be a whole number written as decimal digits", mutate: (v) => { v.registry[0].outpoint.satoshis = "1".repeat(21); } },
  { id: "P064", change: "empty scriptHex", expected: "registry[0].scriptHex must be an even number of lowercase hex digits", mutate: (v) => { v.registry[0].scriptHex = ""; } },
  { id: "P065", change: "numeric official flag", expected: "registry[0].official must be true or false", mutate: (v) => { v.registry[0].official = 0; } },
  { id: "P066", change: "officialReasons is not an array", expected: "registry[0].officialReasons must be an array", mutate: (v) => { v.registry[0].officialReasons = null; } },
  { id: "P067", change: "a non-text officialReasons entry", expected: "registry[0].officialReasons[0] must be text", mutate: (v) => { v.registry[0].officialReasons[0] = null; } },
  { id: "P068", change: "an unknown holder", expected: "registry[0].holder must be one of self, external, unverified", mutate: (v) => { v.registry[0].holder = "unknown"; } },
  { id: "P069", change: "an array pending move", expected: "registry[0].pending must be an object", mutate: (v) => { v.registry[0].pending = []; } },
  { id: "P070", change: "null lost instead of an absent lost key", expected: "registry[0].lost must be an object", mutate: (v) => { v.registry[0].lost = null; } },
  { id: "P071", change: "history is not an array", expected: "registry[0].history must be an array", mutate: (v) => { v.registry[0].history = null; } },
  { id: "P072", change: "importedAt with an offset instead of Z", expected: "registry[0].importedAt must be an ISO-8601 UTC time", mutate: (v) => { v.registry[0].importedAt = "2026-12-08T00:00:00+00:00"; } },
  { id: "P073", change: "updatedAt outside Date.parse", expected: "registry[0].updatedAt must be an ISO-8601 UTC time", mutate: (v) => { v.registry[0].updatedAt = "2026-13-01T00:00:00Z"; } },
  { id: "P074", change: "a duplicate registry boxId", expected: "registry is not strictly ascending at position 1: it must be ascending, without duplicates", mutate: (v) => { v.registry.push(v.registry[0]); } },
  { id: "P075", change: "an unknown pending-move key", expected: "registry[0].pending.extra is an unknown field", mutate: (v) => { pending(v).extra = true; } },
  { id: "P076", change: "a pending-move key is missing", expected: "registry[0].pending is missing the field planDigest", mutate: (v) => { delete pending(v).planDigest; } },
  { id: "P077", change: "an unknown pending action", expected: "registry[0].pending.action must be one of seal, transfer, open, withdraw, reseal, addValue, list, delist, claim", mutate: (v) => { pending(v).action = "deposit"; } },
  { id: "P078", change: "a short planDigest", expected: "registry[0].pending.planDigest must be 32 bytes of lowercase hex", mutate: (v) => { pending(v).planDigest = "00"; } },
  { id: "P079", change: "a non-null short pending keyId", expected: "registry[0].pending.keyId must be 32 bytes of lowercase hex", mutate: (v) => { pending(v).keyId = "00"; } },
  { id: "P080", change: "a non-text non-null pending intentId", expected: "registry[0].pending.intentId must be text", mutate: (v) => { pending(v).intentId = 7; } },
  { id: "P081", change: "a short pending txid", expected: "registry[0].pending.txid must be 32 bytes of lowercase hex", mutate: (v) => { pending(v).txid = "00"; } },
  { id: "P082", change: "pending bytes as a decimal string", expected: "registry[0].pending.bytes must be an integer", mutate: (v) => { pending(v).bytes = "4"; } },
  { id: "P083", change: "numeric pending feeSats", expected: "registry[0].pending.feeSats must be a whole number written as decimal digits", mutate: (v) => { pending(v).feeSats = 1; } },
  { id: "P084", change: "a short targetKeyId", expected: "registry[0].pending.targetKeyId must be 32 bytes of lowercase hex", mutate: (v) => { pending(v).targetKeyId = "00"; } },
  { id: "P085", change: "a null successor", expected: "registry[0].pending.successor must be an object", mutate: (v) => { pending(v).successor = null; } },
  { id: "P086", change: "an unknown successor key", expected: "registry[0].pending.successor.extra is an unknown field", mutate: (v) => { successor(v).extra = true; } },
  { id: "P087", change: "a successor key is missing", expected: "registry[0].pending.successor is missing the field owner", mutate: (v) => { delete successor(v).owner; } },
  { id: "P088", change: "a short successor owner", expected: "registry[0].pending.successor.owner must be 32 bytes of lowercase hex", mutate: (v) => { successor(v).owner = "00"; } },
  { id: "P089", change: "an unknown successor phase", expected: "registry[0].pending.successor.phase must be one of PACKED, SEALED, OPENED", mutate: (v) => { successor(v).phase = "OTHER"; } },
  { id: "P090", change: "successor phaseCode as a decimal string", expected: "registry[0].pending.successor.phaseCode must be an integer", mutate: (v) => { successor(v).phaseCode = "1"; } },
  { id: "P091", change: "numeric successor sealNo", expected: "registry[0].pending.successor.sealNo must be a whole number written as decimal digits", mutate: (v) => { successor(v).sealNo = 1; } },
  { id: "P092", change: "numeric successor gen", expected: "registry[0].pending.successor.gen must be a whole number written as decimal digits", mutate: (v) => { successor(v).gen = 1; } },
  { id: "P093", change: "numeric successor price", expected: "registry[0].pending.successor.price must be a whole number written as decimal digits", mutate: (v) => { successor(v).price = 0; } },
  { id: "P094", change: "a short contentRef", expected: "registry[0].pending.successor.contentRef must be 32 bytes of lowercase hex", mutate: (v) => { successor(v).contentRef = "00"; } },
  { id: "P095", change: "a 32-byte sellerHash", expected: "registry[0].pending.successor.sellerHash must be 20 bytes of lowercase hex", mutate: (v) => { successor(v).sellerHash = "00".repeat(32); } },
  { id: "P096", change: "empty non-null claimTxHex", expected: "registry[0].pending.claimTxHex must be an even number of lowercase hex digits", mutate: (v) => { pending(v).claimTxHex = ""; } },
  { id: "P097", change: "an invalid signedAt", expected: "registry[0].pending.signedAt must be an ISO-8601 UTC time", mutate: (v) => { pending(v).signedAt = "now"; } },
  { id: "P098", change: "a non-text non-null exportedTo", expected: "registry[0].pending.exportedTo must be text", mutate: (v) => { pending(v).exportedTo = 7; } },
  { id: "P099", change: "an invalid non-null exportedAt", expected: "registry[0].pending.exportedAt must be an ISO-8601 UTC time", mutate: (v) => { pending(v).exportedAt = "now"; } },
  { id: "P100", change: "an invalid non-null broadcastAt", expected: "registry[0].pending.broadcastAt must be an ISO-8601 UTC time", mutate: (v) => { pending(v).broadcastAt = "now"; } },
  { id: "P101", change: "an array watch record", expected: "registry[0].pending.watch must be a watch record or null", mutate: (v) => { pending(v).watch = []; } },
  { id: "P102", change: "an unknown handoffOutcome", expected: "registry[0].pending.handoffOutcome must be one of accepted, unclear", mutate: (v) => { pending(v).handoffOutcome = "maybe"; } },
  { id: "P103", change: "null handoffOutcome", expected: "registry[0].pending.handoffOutcome must be one of accepted, unclear", mutate: (v) => { pending(v).handoffOutcome = null; } },
  { id: "P104", change: "an unknown history-entry key", expected: "registry[0].history[0].extra is an unknown field", mutate: (v) => { history(v).extra = true; } },
  { id: "P105", change: "a history-entry key is missing", expected: "registry[0].history[0] is missing the field at", mutate: (v) => { delete history(v).at; } },
  { id: "P106", change: "an unknown history action", expected: "registry[0].history[0].action must be one of seal, transfer, open, withdraw, reseal, addValue, list, delist, claim", mutate: (v) => { history(v).action = "deposit"; } },
  { id: "P107", change: "a short history txid", expected: "registry[0].history[0].txid must be 32 bytes of lowercase hex", mutate: (v) => { history(v).txid = "00"; } },
  { id: "P108", change: "a short history fromTxid", expected: "registry[0].history[0].fromTxid must be 32 bytes of lowercase hex", mutate: (v) => { history(v).fromTxid = "00"; } },
  { id: "P109", change: "a negative history fromVout", expected: "registry[0].history[0].fromVout must be an integer", mutate: (v) => { history(v).fromVout = -1; } },
  { id: "P110", change: "a short history toKeyId", expected: "registry[0].history[0].toKeyId must be 32 bytes of lowercase hex", mutate: (v) => { history(v).toKeyId = "00"; } },
  { id: "P111", change: "an invalid history time", expected: "registry[0].history[0].at must be an ISO-8601 UTC time", mutate: (v) => { history(v).at = "now"; } },
  { id: "P112", change: "an unknown history via", expected: "registry[0].history[0].via must be one of owner, chain", mutate: (v) => { history(v).via = "other"; } },
  { id: "P113", change: "a non-null short signingKey", expected: "registry[0].history[0].signingKey must be 32 bytes of lowercase hex", mutate: (v) => { history(v).signingKey = "00"; } },
  { id: "P114", change: "an unknown lost-record key", expected: "registry[0].lost.extra is an unknown field", mutate: (v) => { lost(v).extra = true; } },
  { id: "P115", change: "a lost-record key is missing", expected: "registry[0].lost is missing the field reason", mutate: (v) => { delete lost(v).reason; } },
  { id: "P116", change: "a lost kind other than raced", expected: 'registry[0].lost.kind must be "raced"', mutate: (v) => { lost(v).kind = "evicted"; } },
  { id: "P117", change: "a non-text lost reason", expected: "registry[0].lost.reason must be text", mutate: (v) => { lost(v).reason = null; } },
  { id: "P118", change: "an invalid lost time", expected: "registry[0].lost.at must be an ISO-8601 UTC time", mutate: (v) => { lost(v).at = "now"; } },
  { id: "P119", change: "a null lost outpoint", expected: "registry[0].lost.outpoint must be an object", mutate: (v) => { lost(v).outpoint = null; } },
  { id: "P120", change: "an unknown lost-outpoint key", expected: "registry[0].lost.outpoint.extra is an unknown field", mutate: (v) => { lost(v).outpoint.extra = true; } },
  { id: "P121", change: "a lost-outpoint key is missing", expected: "registry[0].lost.outpoint is missing the field vout", mutate: (v) => { delete lost(v).outpoint.vout; } },
  { id: "P122", change: "a short lost-outpoint txid", expected: "registry[0].lost.outpoint.txid must be 32 bytes of lowercase hex", mutate: (v) => { lost(v).outpoint.txid = "00"; } },
  { id: "P123", change: "a negative lost-outpoint vout", expected: "registry[0].lost.outpoint.vout must be an integer", mutate: (v) => { lost(v).outpoint.vout = -1; } },
  { id: "P124", change: "a short byTxid", expected: "registry[0].lost.byTxid must be 32 bytes of lowercase hex", mutate: (v) => { lost(v).byTxid = "00"; } },
  { id: "P125", change: "a non-null short spentBy", expected: "registry[0].lost.spentBy must be 32 bytes of lowercase hex", mutate: (v) => { lost(v).spentBy = "00"; } },
  { id: "P126", change: "a 31-byte boxSeed", expected: "boxSeed must be 32 bytes of lowercase hex", mutate: (v) => { v.boxSeed = "00".repeat(31); } },
  { id: "P127", change: "an all-zero boxSeed", expected: "boxSeed must not be all zero", mutate: (v) => { v.boxSeed = "00".repeat(32); } },
  { id: "P128", change: "an unknown bsv key", expected: "bsv.extra is an unknown field", mutate: (v) => { v.bsv.extra = true; } },
  { id: "P129", change: "a bsv key is missing", expected: "bsv is missing the field address", mutate: (v) => { delete v.bsv.address; } },
  { id: "P130", change: "a malformed WIF", expected: "bsv.wif is not a wallet import format key", mutate: (v) => { v.bsv.wif = "not a wif"; } },
  { id: "P131", change: "a testnet WIF and its own address", expected: "bsv.wif is not a mainnet WIF of a compressed key", mutate: (v) => { const key = new PrivateKey(1); v.bsv = { address: key.toAddress("testnet"), wif: key.toWif([0xef]) }; } },
  { id: "P132", change: "an address that does not match the fixture key", expected: "bsv.address is not the address of bsv.wif", mutate: (v) => { v.bsv.address = "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMJ"; } },
  { id: "P133", change: "createdAt with 10 fractional digits", expected: "createdAt must be an ISO-8601 UTC time", mutate: (v) => { v.createdAt = "2026-12-08T00:00:00.1234567890Z"; } },
  { id: "P134", change: "payloadVersion is missing", expected: "payloadVersion must be 1, not undefined", mutate: (v) => { delete v.payloadVersion; } },
] as const;

export interface RawCounterExample {
  readonly id: string;
  readonly change: string;
  readonly expected: string;
  readonly plaintext: (exampleText: string) => Uint8Array;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const joinBytes = (...parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

/** Payload decoding/canonicalisation refusals; expected follows `wallet container: `. */
export const RAW_COUNTER_EXAMPLES: readonly RawCounterExample[] = [
  { id: "C01", change: "decrypted bytes are not UTF-8", expected: "the decrypted payload is not well-formed UTF-8", plaintext: () => Uint8Array.of(0x80) },
  { id: "C02", change: "decrypted payload starts with a BOM", expected: "the decrypted payload starts with a byte order mark", plaintext: (example) => joinBytes(Uint8Array.of(0xef, 0xbb, 0xbf), text(example)) },
  { id: "C03", change: "decrypted payload is not JSON", expected: "the decrypted payload is not JSON", plaintext: () => text("not JSON") },
  { id: "C04", change: "a duplicate JSON key", expected: "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form", plaintext: (example) => text(example.replace('"revision":7', '"revision":7,"revision":7')) },
  { id: "C05", change: "object keys out of canonical order", expected: "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form", plaintext: (example) => text(example.replace('"nextLine":1,"payloadVersion":1', '"payloadVersion":1,"nextLine":1')) },
  { id: "C06", change: "insignificant JSON whitespace", expected: "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form", plaintext: (example) => text(example.replace('"archive":[', '"archive": [')) },
  { id: "C07", change: "a trailing newline", expected: "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form", plaintext: (example) => joinBytes(text(example), Uint8Array.of(10)) },
  { id: "C08", change: "a literal character written as a Unicode escape", expected: "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form", plaintext: (example) => text(example.replace("Caja", "C\\u0061ja")) },
  { id: "C09", change: "a lone surrogate in an otherwise valid payload", expected: "the decrypted payload is not canonical JSON (canonical JSON: string is not well-formed UTF-16)", plaintext: (example) => text(example.replace("fixture reason", "\\ud800")) },
  { id: "C10", change: "an integer written with a fractional JSON suffix", expected: "the decrypted payload is not canonical JSON: it has a duplicate or unsorted key, whitespace, or a number or string written in another form", plaintext: (example) => text(example.replace('"revision":7', '"revision":7.0')) },
] as const;

export interface ContainerCounterExample {
  readonly id: string;
  readonly change: string;
  readonly code: WalletContainerErrorCode;
  readonly expected: string;
}

/** File/opening refusals; expected follows `wallet container: `. Behaviour is keyed by id in the test. */
export const CONTAINER_COUNTER_EXAMPLES: readonly ContainerCounterExample[] = [
  { id: "H01", change: "empty input", code: "CONTAINER_NOT_BACKUP", expected: "not a wallet backup: 0 bytes is too short for one" },
  { id: "H02", change: "foreign magic", code: "CONTAINER_NOT_BACKUP", expected: "not a wallet backup: the file does not start with DOGFOODW" },
  { id: "H03", change: "format version 2", code: "CONTAINER_VERSION", expected: "format version 2 is not supported: this wallet reads version 1" },
  { id: "H04", change: "wrap count 2", code: "CONTAINER_FORMAT", expected: "the wrap count 2 is not 1 (the password form) or 0 (the sealed share form)" },
  { id: "H05", change: "zero payload length", code: "CONTAINER_FORMAT", expected: "the payload length 0 is outside 1..2^32-1" },
  { id: "H06", change: "one-byte truncation", code: "CONTAINER_DAMAGED", expected: "the file is 483 bytes but its header describes 484: it is truncated or padded" },
  { id: "H07", change: "one-byte padding", code: "CONTAINER_DAMAGED", expected: "the file is 485 bytes but its header describes 484: it is truncated or padded" },
  { id: "H08", change: "wrap kind 2", code: "CONTAINER_FORMAT", expected: "the wrap kind 2 is not supported: this wallet reads 1 (scrypt password)" },
  { id: "H09", change: "KDF identifier 2", code: "CONTAINER_FORMAT", expected: "the KDF identifier 2 is not supported: this wallet reads 1 (scrypt)" },
  { id: "H10", change: "scrypt N below the floor", code: "CONTAINER_FORMAT", expected: "the scrypt cost N = 16384 is outside 32768..1048576 and must be a power of two" },
  { id: "H11", change: "scrypt N not a power of two", code: "CONTAINER_FORMAT", expected: "the scrypt cost N = 32769 is outside 32768..1048576 and must be a power of two" },
  { id: "H12", change: "scrypt r = 9", code: "CONTAINER_FORMAT", expected: "scrypt r must be 8, not 9" },
  { id: "H13", change: "scrypt p = 2", code: "CONTAINER_FORMAT", expected: "scrypt p must be 1, not 2" },
  { id: "H14", change: "wrong password", code: "CONTAINER_PASSWORD", expected: "wrong password or damaged file: the sealed data key does not open" },
  { id: "H15", change: "empty password", code: "CONTAINER_ARGUMENT", expected: "a non-empty password is required" },
  { id: "H16", change: "changed KDF salt", code: "CONTAINER_PASSWORD", expected: "wrong password or damaged file: the sealed data key does not open" },
  { id: "H17", change: "changed authenticated fileId", code: "CONTAINER_DAMAGED", expected: "damaged file: the payload does not authenticate" },
  { id: "H18", change: "changed payload tag", code: "CONTAINER_DAMAGED", expected: "damaged file: the payload does not authenticate" },
  { id: "H19", change: "changed ciphertext", code: "CONTAINER_DAMAGED", expected: "damaged file: the payload does not authenticate" },
  { id: "H20", change: "valid share form with an empty password (share refusal precedes password checking)", code: "CONTAINER_FORMAT", expected: "this backup is sealed under shares (wrap count 0): it opens with its data key, not with a password" },
  { id: "H21", change: "password form opened with a data key", code: "CONTAINER_FORMAT", expected: "this backup is sealed by a password (wrap count 1): it opens with the password, not with a data key" },
  { id: "H22", change: "share form with the wrong data key", code: "CONTAINER_DAMAGED", expected: "damaged file: the payload does not authenticate" },
  { id: "H23", change: "31-byte data key", code: "CONTAINER_ARGUMENT", expected: "the data key must be 32 bytes" },
  { id: "H24", change: "password-form wrapCount flipped to 0 without removing its wrap", code: "CONTAINER_DAMAGED", expected: "the file is 484 bytes but its header describes 391: it is truncated or padded" },
  { id: "H25", change: "payload length 2^32", code: "CONTAINER_FORMAT", expected: "the payload length 4294967296 is outside 1..2^32-1" },
  { id: "H26", change: "scrypt N above the ceiling", code: "CONTAINER_FORMAT", expected: "the scrypt cost N = 2097152 is outside 32768..1048576 and must be a power of two" },
] as const;

export const PAYLOAD_REFUSAL_PREFIX = "wallet container: the payload is not valid: ";
export const CONTAINER_REFUSAL_PREFIX = "wallet container: ";
export const EXAMPLE_ARCHIVE_ID = ARCHIVE_ID;
export const EXAMPLE_FIXTURE_COUNTS = Object.freeze({
  examples: 1,
  payloadCounterExamples: PAYLOAD_COUNTER_EXAMPLES.length,
  rawCounterExamples: RAW_COUNTER_EXAMPLES.length,
  containerCounterExamples: CONTAINER_COUNTER_EXAMPLES.length,
});

// Keep this import-time assertion close to the data: a documentation fixture that is not canonical
// must fail before any test opens it.
if (canonicalJson(JSON.parse(APPENDIX_EXAMPLE_TEXT)) !== APPENDIX_EXAMPLE_TEXT) throw new Error("non-canonical appendix fixture");

// Type-level use only: makes accidental changes to the container error union visible to typecheck.
export type AppendixRefusalCode = Extract<WalletContainerErrorCode, "CONTAINER_PAYLOAD">;
