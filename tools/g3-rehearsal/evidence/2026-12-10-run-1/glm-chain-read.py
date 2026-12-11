"""G3 testnet rehearsal, run 1 - glm's own read of the chain afterwards (2026-12-11 08:15 PST).

Read-only. Asks WhatsOnChain (the non-BoxSV explorer's API) for every transaction of the run and for
the final Box outpoint, and writes what it answered to g3-verify.json. Nothing is sent.
"""
import json
import pathlib
import time
import urllib.error
import urllib.request

BASE = "https://api.whatsonchain.com/v1/bsv/test"
OUT = pathlib.Path("C:/Users/futur/.hermes/profiles/glm/cache/scratch/g3/g3-verify.json")

# (label, txid, bytes the harness measured, fee sats the harness measured)
RUN = [
    ("0 fund-split (issuer pays amy and ben)", "bbf855c409b7798b2942b517958a734d77b718953f0fd3d94aa7cb41ee355439", 259, 261),
    ("1 deposit (issuer) - the Box is created, PACKED", "15060a4b6ee6e45989b316bbac2e3c7a183db1cefabd1491219410fbb29b534a", 37296, 37296),
    ("2 seal (amy)", "346fd56ac1579cf5ec84a0c7abaf52811d7af0c0056f00499f2e712334b90254", 100055, 100061),
    ("3 list (amy)", "1db0407f07f433e07be48d3fa90b8c819e20b48d13189197c1827e0ee5541774", 100058, 100064),
    ("4 transfer (amy) - a listed Box is moved", "b83b30dc113c6cf17a8546d928dc34fd517dcb424b101b4f460787c96f15b555", 100056, 100062),
    ("5 list (amy)", "589e78f607a87c693705c8bcbe4fd2b48b20eb30492eaccfd5829ea08f28b665", 100058, 100064),
    ("6 claim (ben buys)", "66187acfc66f4deff1ad6d33b81b1995e21097f76cfc652ec7871c6948d6428f", 74688, 74694),
    ("7 open (ben, after the lost-device drill)", "e0eab13f9427bf5f867f14d610e49421459e49d6224e28981b8601ab2cd430d0", 100055, 100061),
    ("8 withdraw (ben)", "e1e828e3d5922e2227360113fe7ae8cb2a4d73018b358adf03723e9b39563340", 100091, 100097),
    ("9 reseal (ben)", "84b01ef469a70145c595aab4ee92977f615eca71524125fef2e6ba0ff3b994d1", 100055, 100061),
    ("10 addValue (ben)", "e60f0e5380e243e7bc967b729d8c57230797c89d23b5fde3aec3e8d83800b361", 100057, 100063),
]
FINAL_OUTPOINT = ("e60f0e5380e243e7bc967b729d8c57230797c89d23b5fde3aec3e8d83800b361", 0)


def get(path: str):
    """One read, asked again after 30 s and 60 s when the node throttles."""
    delays = [0, 30, 60]
    for attempt, delay in enumerate(delays):
        if delay:
            time.sleep(delay)
        request = urllib.request.Request(f"{BASE}{path}", headers={"User-Agent": "boxsv-g3-rehearsal-verify/1.0", "Accept": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=40) as answer:
                return answer.status, json.loads(answer.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            if error.code == 429 and attempt < len(delays) - 1:
                continue
            return error.code, error.read(200).decode("utf-8", "replace")
        except Exception as error:  # a timeout or a cut connection: asked again
            if attempt < len(delays) - 1:
                continue
            return None, repr(error)
    return None, "unreachable"


def main() -> None:
    rows = []
    for label, txid, harness_bytes, harness_fee in RUN:
        status, body = get(f"/tx/{txid}")
        time.sleep(3)
        if status != 200 or not isinstance(body, dict):
            rows.append({"step": label, "txid": txid, "http": status, "answer": body})
            print(label, "-> NOT READ", status, str(body)[:120])
            continue
        row = {
            "step": label,
            "txid": txid,
            "nodeSize": body.get("size"),
            "harnessBytes": harness_bytes,
            "sizeEqual": body.get("size") == harness_bytes,
            "blockheight": body.get("blockheight"),
            "blockhash": body.get("blockhash"),
            "confirmations": body.get("confirmations"),
            "blocktime": body.get("time"),
            "harnessFeeSats": harness_fee,
            "outputs": [{"value": output.get("value"), "addresses": (output.get("scriptPubKey") or {}).get("addresses"), "scriptType": (output.get("scriptPubKey") or {}).get("type"), "scriptHexHead": ((output.get("scriptPubKey") or {}).get("hex") or "")[:48]} for output in body.get("vout", [])],
        }
        rows.append(row)
        print(label, "| block", row["blockheight"], "| conf", row["confirmations"], "| size", row["nodeSize"], "equal" if row["sizeEqual"] else "DIFFERENT", "| outputs", [(o["value"], o["scriptType"]) for o in row["outputs"]])
    status, spent = get(f"/tx/{FINAL_OUTPOINT[0]}/{FINAL_OUTPOINT[1]}/spent")
    print("final outpoint spent lookup:", status, spent)
    fees = sum(row.get("harnessFeeSats", 0) for row in rows)
    report = {
        "readAtUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": "WhatsOnChain testnet API (https://api.whatsonchain.com/v1/bsv/test), read-only",
        "transactions": rows,
        "finalBoxOutpoint": {"txid": FINAL_OUTPOINT[0], "vout": FINAL_OUTPOINT[1], "spentLookupHttp": status, "spentLookupAnswer": spent},
        "totalFeeSats": fees,
        "allInABlock": all(isinstance(row.get("blockheight"), int) and row["blockheight"] > 0 for row in rows),
        "allSizesEqual": all(row.get("sizeEqual") for row in rows),
    }
    OUT.write_text(json.dumps(report, indent=1), encoding="utf-8")
    print("all in a block:", report["allInABlock"], "| all sizes equal:", report["allSizesEqual"], "| total fee sats:", fees, "| written", OUT)


if __name__ == "__main__":
    main()
