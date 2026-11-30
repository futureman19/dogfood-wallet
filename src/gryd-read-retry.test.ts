import { expect, test } from "bun:test";
import { unspent } from "./gryd-buy";

// A WhatsOnChain throttle (HTTP 429) on a read-only lookup is a wait, not a verdict.
// Mid-payment it lands after the guard has reserved and the transaction is signed, so
// throwing on the first 429 held the vault for human reconciliation (two holds on
// 2026-11-30). Retry a bounded number of times; everything else fails exactly as before.

const URL_ = "https://example.invalid/unspent";
const okBody = JSON.stringify([
  { tx_hash: "ab".repeat(32), tx_pos: 0, value: 1000, script_pub_key: "76a914" + "00".repeat(20) + "88ac" },
]);
const ok = () => new Response(okBody, { status: 200 });
const throttled = () => new Response("too many requests", { status: 429 });
const asFetch = (fn: () => Response) => (async () => fn()) as unknown as typeof fetch;

test("a throttled read is retried and succeeds", async () => {
  process.env.DOGFOOD_READ_RETRY_MS = "1,1";
  try {
    let calls = 0;
    const rows = await unspent(URL_, asFetch(() => (++calls === 1 ? throttled() : ok())));
    expect(rows).toHaveLength(1);
    expect(calls).toBe(2);
  } finally {
    delete process.env.DOGFOOD_READ_RETRY_MS;
  }
});

test("exhausted retries still fail with the HTTP status — hold semantics unchanged", async () => {
  process.env.DOGFOOD_READ_RETRY_MS = "0,0";
  try {
    let calls = 0;
    await expect(unspent(URL_, asFetch(() => { calls++; return throttled(); }))).rejects.toThrow("HTTP 429");
    expect(calls).toBe(3);
  } finally {
    delete process.env.DOGFOOD_READ_RETRY_MS;
  }
});

test("retries can be switched off with an empty DOGFOOD_READ_RETRY_MS", async () => {
  process.env.DOGFOOD_READ_RETRY_MS = "";
  try {
    let calls = 0;
    await expect(unspent(URL_, asFetch(() => { calls++; return throttled(); }))).rejects.toThrow("HTTP 429");
    expect(calls).toBe(1);
  } finally {
    delete process.env.DOGFOOD_READ_RETRY_MS;
  }
});

test("non-throttle failures are never retried", async () => {
  let calls = 0;
  await expect(unspent(URL_, asFetch(() => { calls++; return new Response("nope", { status: 404 }); }))).rejects.toThrow("HTTP 404");
  expect(calls).toBe(1);
});
