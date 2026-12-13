import { describe, expect, test } from "bun:test";
import { parseBoxLocateInput } from "../src/renderer/src/boxsv-locate";

const TXID = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("parseBoxLocateInput (Slice 14c)", () => {
  test("accepts txid:vout and normalizes hex to lowercase", () => {
    expect(parseBoxLocateInput(`${TXID.toUpperCase()}:2`)).toEqual({ txid: TXID, vout: 2 });
    expect(parseBoxLocateInput(`  ${TXID} : 0  `)).toEqual({ txid: TXID, vout: 0 });
  });

  test("accepts a bare 64-hex txid and defaults vout to 0", () => {
    expect(parseBoxLocateInput(TXID)).toEqual({ txid: TXID, vout: 0 });
    expect(parseBoxLocateInput(` ${TXID.toUpperCase()} `)).toEqual({ txid: TXID, vout: 0 });
  });

  test("rejects short, malformed, or negative inputs", () => {
    expect(parseBoxLocateInput("ab")).toBeNull();
    expect(parseBoxLocateInput("")).toBeNull();
    expect(parseBoxLocateInput(`${TXID}:`)).toBeNull();
    expect(parseBoxLocateInput(`${TXID}:-1`)).toBeNull();
    expect(parseBoxLocateInput(`${TXID}:abc`)).toBeNull();
    expect(parseBoxLocateInput(`${TXID}0`)).toBeNull();
  });
});
