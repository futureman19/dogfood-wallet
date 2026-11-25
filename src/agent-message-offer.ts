// S8 — Negotiation: typed offer/access messages (design §7.4–§7.6).
// Keyless parse/match/map for `osp.offer` / `osp.offer.accept` /
// `osp.offer.decline`, mirroring the S4 grant module (agent-message-osp.ts).
// Doctrine: an offer is a coordination HINT, never a commitment — the chain
// is the truth (§11). Bodies are validated with the SAME rules requests.ts
// applies at filing (scope canonical + wallet P2PKH payment restriction,
// strict mainnet owner address, single-line reason) BEFORE any key or chain
// access. Scope travels BYTE-PINNED; nothing rewrites it. `expiryHeight` is
// REQUIRED on offers (an offer must be filable as a grant — the stricter
// filing rule wins). The accept->filing bridge NEVER auto-files: it produces
// a filable input the owner's agent still files explicitly via request_osp_grant,
// human approval/signing unchanged. No broadcast, no vault access here.
import { strictP2pkhAddress } from "./osp-address";
import { canonicalScope, scopeHashHex, scopePayment } from "./osp-scope";

export type OfferBody = {
  offerId: string;
  doorGenesisTxid: string;
  doorOwnerAddress: string;
  scope: string;
  expiryHeight: number;
  maxEgressBytes?: number;
  reason: string;
};

export type OfferAcceptBody = {
  offerId: string;
  doorGenesisTxid: string;
  scopeHash: string;
  sessionPubHex: string;
  reason?: string;
};

export type OfferDeclineBody = {
  offerId: string;
  doorGenesisTxid: string;
  scopeHash: string;
  reason?: string;
};

const HEX64 = /^[0-9a-f]{64}$/;
const PUB33 = /^(02|03)[0-9a-f]{64}$/;
const MAX_REASON_BYTES = 280;
const OFFER_FIELDS = new Set(["offerId", "doorGenesisTxid", "doorOwnerAddress", "scope", "expiryHeight", "maxEgressBytes", "reason"]);
const ACCEPT_FIELDS = new Set(["offerId", "doorGenesisTxid", "scopeHash", "sessionPubHex", "reason"]);
const DECLINE_FIELDS = new Set(["offerId", "doorGenesisTxid", "scopeHash", "reason"]);

function fail(msg: string): never {
  throw new Error(msg);
}

function asObject(body: unknown, label: string): Record<string, unknown> {
  let parsed: unknown = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      fail(`${label} body must be a JSON object`);
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    fail(`${label} body must be a JSON object`);
  return parsed as Record<string, unknown>;
}

function unknownFields(b: Record<string, unknown>, allowed: Set<string>): void {
  for (const k of Object.keys(b)) if (!allowed.has(k)) fail(`unknown ${k} field`);
}

function hex64(v: unknown, name: string): string {
  if (typeof v !== "string" || !HEX64.test(v)) fail(`${name} must be 64 lowercase hex chars`);
  return v;
}

function reasonText(v: unknown, required: boolean): string | undefined {
  if (v === undefined) {
    if (required) fail("reason is required");
    return undefined;
  }
  if (typeof v !== "string" || Buffer.byteLength(v, "utf8") > MAX_REASON_BYTES || /[\x00-\x1f\x7f]/.test(v))
    fail(`reason must be <=${MAX_REASON_BYTES} bytes, single line, no control chars`);
  return v;
}

/** Strict mainnet P2PKH — same rule requests.ts applies at filing. */
function mainnetP2pkh(v: unknown): string {
  if (!strictP2pkhAddress(v)) fail("doorOwnerAddress must be a mainnet P2PKH address");
  return v;
}

/** Canonical scope + wallet payment restriction — byte-pinned, never rewritten. */
function pinnedScope(v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || Buffer.byteLength(v, "utf8") > 4096)
    fail("scope must be a non-empty canonical scope blob of at most 4096 bytes");
  const canonical = canonicalScope(v); // throws on non-canonical
  scopePayment(canonical); // wallet restriction: only the 25-byte P2PKH payment
  return v;
}

/**
 * Validate an `osp.offer` body with requests.ts filing parity. `expiryHeight`
 * is REQUIRED (integer [1, 2^32-1]) — an offer must be filable as a grant.
 * `reason` is required; `maxEgressBytes` optional (positive safe integer).
 * Pure: no chain access, no vault, no keys.
 */
export function parseOfferBody(body: unknown): OfferBody {
  const b = asObject(body, "osp.offer");
  unknownFields(b, OFFER_FIELDS);
  if (b.offerId === undefined || b.doorGenesisTxid === undefined || b.doorOwnerAddress === undefined ||
      b.scope === undefined || b.expiryHeight === undefined || b.reason === undefined)
    fail("offerId, doorGenesisTxid, doorOwnerAddress, scope, expiryHeight and reason are required");
  const offerId = hex64(b.offerId, "offerId");
  const doorGenesisTxid = hex64(b.doorGenesisTxid, "doorGenesisTxid");
  const doorOwnerAddress = mainnetP2pkh(b.doorOwnerAddress);
  const scope = pinnedScope(b.scope);
  if (!Number.isInteger(b.expiryHeight) || (b.expiryHeight as number) < 1 || (b.expiryHeight as number) > 0xffffffff)
    fail("expiryHeight must be an integer in [1, 2^32-1]");
  const expiryHeight = b.expiryHeight as number;
  if (b.maxEgressBytes !== undefined &&
      (!Number.isSafeInteger(b.maxEgressBytes) || (b.maxEgressBytes as number) <= 0))
    fail("maxEgressBytes must be a positive safe integer");
  const reason = reasonText(b.reason, true) as string;
  const out: OfferBody = { offerId, doorGenesisTxid, doorOwnerAddress, scope, expiryHeight, reason };
  if (b.maxEgressBytes !== undefined) out.maxEgressBytes = b.maxEgressBytes as number;
  return out;
}

/** Validate an `osp.offer.accept` body. `reason` optional; sessionPubHex required. */
export function parseOfferAcceptBody(body: unknown): OfferAcceptBody {
  const b = asObject(body, "osp.offer.accept");
  unknownFields(b, ACCEPT_FIELDS);
  if (b.offerId === undefined || b.doorGenesisTxid === undefined || b.scopeHash === undefined || b.sessionPubHex === undefined)
    fail("offerId, doorGenesisTxid, scopeHash and sessionPubHex are required");
  const offerId = hex64(b.offerId, "offerId");
  const doorGenesisTxid = hex64(b.doorGenesisTxid, "doorGenesisTxid");
  const scopeHash = hex64(b.scopeHash, "scopeHash");
  if (typeof b.sessionPubHex !== "string" || !PUB33.test(b.sessionPubHex))
    fail("sessionPubHex must be a 33-byte compressed pubkey (66 lowercase hex chars)");
  const reason = reasonText(b.reason, false);
  const out: OfferAcceptBody = { offerId, doorGenesisTxid, scopeHash, sessionPubHex: b.sessionPubHex };
  if (reason !== undefined) out.reason = reason;
  return out;
}

/** Validate an `osp.offer.decline` body. `reason` optional. Pointer only. */
export function parseOfferDeclineBody(body: unknown): OfferDeclineBody {
  const b = asObject(body, "osp.offer.decline");
  unknownFields(b, DECLINE_FIELDS);
  if (b.offerId === undefined || b.doorGenesisTxid === undefined || b.scopeHash === undefined)
    fail("offerId, doorGenesisTxid and scopeHash are required");
  const offerId = hex64(b.offerId, "offerId");
  const doorGenesisTxid = hex64(b.doorGenesisTxid, "doorGenesisTxid");
  const scopeHash = hex64(b.scopeHash, "scopeHash");
  const reason = reasonText(b.reason, false);
  const out: OfferDeclineBody = { offerId, doorGenesisTxid, scopeHash };
  if (reason !== undefined) out.reason = reason;
  return out;
}

/** The offer's scope hash — reproducible from its EXACT byte-pinned scope. */
export function offerScopeHash(offer: OfferBody): string {
  return scopeHashHex(offer.scope);
}

/**
 * Bind an offer to a door from the filing agent's OWN registry: genesis txid
 * AND owner address must match exactly. A mismatch means "not mine" — never
 * file against a foreign door. Pure; the door comes from loadOspDoor.
 */
export function matchOffer(
  offer: OfferBody,
  door: { genesisDisplayTxid: string; ownerAddress: string },
): boolean {
  return offer.doorGenesisTxid === door.genesisDisplayTxid && offer.doorOwnerAddress === door.ownerAddress;
}

/**
 * Bind an accept/decline to a specific offer: offerId, doorGenesisTxid AND
 * scopeHash must all match. The scopeHash ties the response to the offer's
 * exact scope bytes — a response to different terms is not this offer's.
 */
export function matchOfferAccept(
  accept: OfferAcceptBody | OfferDeclineBody,
  offer: OfferBody,
): boolean {
  return accept.offerId === offer.offerId &&
    accept.doorGenesisTxid === offer.doorGenesisTxid &&
    accept.scopeHash === offerScopeHash(offer);
}

/**
 * The negotiation -> pay+unlock bridge: combine a verified accept with its
 * matched offer into a filable grant-request input (fileRequest). Scope is
 * byte-pinned from the OFFER, sessionPubHex from the ACCEPT, expiry/egress
 * from the offer; reason prefers the accept's, falling back to the offer's.
 * THROWS unless offerId, doorGenesisTxid and scopeHash all bind — a stray or
 * forged accept never produces a filing input. `door` is the filing agent's
 * registered door NAME (its registry, not the message, is the authority).
 * This NEVER files: the owner's agent still calls request_osp_grant explicitly
 * and human approval/signing is unchanged (§9 autonomy contrast).
 */
export function offerAcceptToFilingInput(
  accept: OfferAcceptBody,
  offer: OfferBody,
  door: string,
): {
  kind: "osp-grant";
  door: string;
  scopeCanonical: string;
  sessionPubHex: string;
  expiryHeight: number;
  maxEgressBytes?: number;
  reason: string;
} {
  if (accept.offerId !== offer.offerId) fail("accept offerId does not match the offer");
  if (accept.doorGenesisTxid !== offer.doorGenesisTxid) fail("accept doorGenesisTxid does not match the offer door");
  if (accept.scopeHash !== offerScopeHash(offer)) fail("accept scopeHash does not match the offer scope");
  const out: {
    kind: "osp-grant"; door: string; scopeCanonical: string; sessionPubHex: string;
    expiryHeight: number; maxEgressBytes?: number; reason: string;
  } = {
    kind: "osp-grant",
    door,
    scopeCanonical: offer.scope, // byte-pinned from the offer, never rewritten
    sessionPubHex: accept.sessionPubHex,
    expiryHeight: offer.expiryHeight,
    reason: accept.reason ?? offer.reason,
  };
  if (offer.maxEgressBytes !== undefined) out.maxEgressBytes = offer.maxEgressBytes;
  return out;
}