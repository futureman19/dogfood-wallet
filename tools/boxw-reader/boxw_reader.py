#!/usr/bin/env python3
"""Read and authenticate a password-form Dogfood .boxw wallet backup."""

from __future__ import annotations

import getpass
import hashlib
import json
import re
import struct
import sys
import unicodedata
from datetime import date
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

MAGIC = b"DOGFOODW"
FORMAT_VERSION = 1
MAX_SAFE_INTEGER = 2**53 - 1
MAX_SCRYPT_N = 2**20
MIN_SCRYPT_N = 2**15
ROOT_KEYS = {
    "archive",
    "boxSeed",
    "bsv",
    "createdAt",
    "ledger",
    "lines",
    "nextLine",
    "payloadVersion",
    "registry",
    "revision",
}
BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
HEX = re.compile(r"[0-9a-f]+")
DECIMAL = re.compile(r"[0-9]{1,20}")
ISO_UTC = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z")
LEDGER_STATES = {"reserved", "signed", "released", "quarantined"}
LINE_STATES = {"issued", "bound", "excluded"}
MOVE_NAMES = {"seal", "transfer", "open", "withdraw", "reseal", "addValue", "list", "delist", "claim"}
PHASES = {"PACKED", "SEALED", "OPENED"}


class WalletError(Exception):
    """A safe, public refusal."""


NOT_WALLET = "not a wallet file"
UNKNOWN_VERSION = "unknown format version"
TRUNCATED = "truncated"
DAMAGED = "wrong password or damaged file"
SEALED_SHARE = "sealed-share form: not supported by this reader"


def _is_integer(value: Any) -> bool:
    return type(value) is int


def _base58_decode(text: str) -> bytes:
    try:
        number = 0
        for character in text:
            number = number * 58 + BASE58_ALPHABET.index(character)
    except (ValueError, TypeError) as error:
        raise WalletError(DAMAGED) from error
    encoded = number.to_bytes((number.bit_length() + 7) // 8, "big") if number else b""
    return b"\x00" * (len(text) - len(text.lstrip("1"))) + encoded


def _base58check_encode(payload: bytes) -> str:
    checksum = hashlib.sha256(hashlib.sha256(payload).digest()).digest()[:4]
    number = int.from_bytes(payload + checksum, "big")
    characters = []
    while number:
        number, remainder = divmod(number, 58)
        characters.append(BASE58_ALPHABET[remainder])
    leading_zeroes = len(payload + checksum) - len((payload + checksum).lstrip(b"\x00"))
    return "1" * leading_zeroes + "".join(reversed(characters))


def _check_bsv_pair(bsv: Any) -> str:
    if not isinstance(bsv, dict) or set(bsv) != {"address", "wif"}:
        raise WalletError(DAMAGED)
    address = bsv["address"]
    wif = bsv["wif"]
    if not isinstance(address, str) or not isinstance(wif, str):
        raise WalletError(DAMAGED)
    decoded = _base58_decode(wif)
    if len(decoded) != 38 or decoded[0] != 0x80 or decoded[33] != 0x01:
        raise WalletError(DAMAGED)
    body, checksum = decoded[:-4], decoded[-4:]
    if hashlib.sha256(hashlib.sha256(body).digest()).digest()[:4] != checksum:
        raise WalletError(DAMAGED)
    scalar = int.from_bytes(decoded[1:33], "big")
    try:
        private_key = ec.derive_private_key(scalar, ec.SECP256K1())
        public_numbers = private_key.public_key().public_numbers()
        public_key = bytes([2 + (public_numbers.y & 1)]) + public_numbers.x.to_bytes(32, "big")
        digest = hashlib.sha256(public_key).digest()
        hash160 = hashlib.new("ripemd160", digest).digest()
    except (ValueError, TypeError) as error:
        raise WalletError(DAMAGED) from error
    if _base58check_encode(b"\x00" + hash160) != address:
        raise WalletError(DAMAGED)
    return address


def _quote_json_string(value: str) -> str:
    pieces = ['"']
    escapes = {
        '"': '\\"',
        "\\": "\\\\",
        "\b": "\\b",
        "\t": "\\t",
        "\n": "\\n",
        "\f": "\\f",
        "\r": "\\r",
    }
    for character in value:
        codepoint = ord(character)
        if 0xD800 <= codepoint <= 0xDFFF:
            raise WalletError(DAMAGED)
        if character in escapes:
            pieces.append(escapes[character])
        elif codepoint < 0x20:
            pieces.append(f"\\u{codepoint:04x}")
        else:
            pieces.append(character)
    pieces.append('"')
    return "".join(pieces)


def _canonical_json(value: Any) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if _is_integer(value):
        if abs(value) > MAX_SAFE_INTEGER:
            raise WalletError(DAMAGED)
        return str(value)
    if isinstance(value, str):
        return _quote_json_string(value)
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        for key in value:
            if not isinstance(key, str):
                raise WalletError(DAMAGED)
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(_quote_json_string(key) + ":" + _canonical_json(value[key]) for key in keys) + "}"
    raise WalletError(DAMAGED)


def _no_duplicate_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise WalletError(DAMAGED)
        result[key] = value
    return result


def _decode_hex(value: Any, byte_length: int | None = None) -> bytes:
    if not isinstance(value, str) or len(value) % 2 or not HEX.fullmatch(value):
        raise WalletError(DAMAGED)
    try:
        decoded = bytes.fromhex(value)
    except ValueError as error:
        raise WalletError(DAMAGED) from error
    if byte_length is not None and len(decoded) != byte_length:
        raise WalletError(DAMAGED)
    return decoded


def _record(value: Any, required: set[str], optional: set[str] | None = None) -> dict[str, Any]:
    if not isinstance(value, dict) or not required <= set(value) or set(value) - required - (optional or set()):
        raise WalletError(DAMAGED)
    return value


def _list(value: Any) -> list[Any]:
    if not isinstance(value, list):
        raise WalletError(DAMAGED)
    return value


def _text(value: Any) -> str:
    if not isinstance(value, str):
        raise WalletError(DAMAGED)
    return value


def _integer(value: Any, maximum: int = MAX_SAFE_INTEGER) -> int:
    if not _is_integer(value) or not 0 <= value <= maximum:
        raise WalletError(DAMAGED)
    return value


def _decimal(value: Any) -> str:
    if not isinstance(value, str) or not DECIMAL.fullmatch(value):
        raise WalletError(DAMAGED)
    return value


def _time(value: Any) -> str:
    if not isinstance(value, str) or not ISO_UTC.fullmatch(value):
        raise WalletError(DAMAGED)
    try:
        date.fromisoformat(value[:10])
        hour, minute, second = (int(value[at:at + 2]) for at in (11, 14, 17))
        if hour > 23 or minute > 59 or second > 59:
            raise ValueError("time outside the UTC day")
    except ValueError as error:
        raise WalletError(DAMAGED) from error
    return value


def _choice(value: Any, choices: set[str]) -> str:
    if not isinstance(value, str) or value not in choices:
        raise WalletError(DAMAGED)
    return value


def _ascending(items: list[Any], key: str) -> None:
    for previous, current in zip(items, items[1:]):
        if not previous[key] < current[key]:
            raise WalletError(DAMAGED)


def _validate_box_state(value: Any) -> None:
    state = _record(value, {"owner", "phase", "phaseCode", "sealNo", "gen", "contentRef", "price", "sellerHash"})
    _decode_hex(state["owner"], 32)
    _choice(state["phase"], PHASES)
    _integer(state["phaseCode"])
    for key in ("sealNo", "gen", "price"):
        _decimal(state[key])
    _decode_hex(state["contentRef"], 32)
    _decode_hex(state["sellerHash"], 20)


def _validate_pending(value: Any) -> None:
    pending = _record(
        value,
        {"action", "planDigest", "keyId", "intentId", "txid", "bytes", "feeSats", "targetKeyId", "successor", "claimTxHex", "signedAt", "exportedTo", "exportedAt", "broadcastAt"},
        {"watch"},
    )
    _choice(pending["action"], MOVE_NAMES)
    _decode_hex(pending["planDigest"], 32)
    if pending["keyId"] is not None:
        _decode_hex(pending["keyId"], 32)
    if pending["intentId"] is not None:
        _text(pending["intentId"])
    _decode_hex(pending["txid"], 32)
    _integer(pending["bytes"])
    _decimal(pending["feeSats"])
    _decode_hex(pending["targetKeyId"], 32)
    _validate_box_state(pending["successor"])
    if pending["claimTxHex"] is not None:
        _decode_hex(pending["claimTxHex"])
    _time(pending["signedAt"])
    if pending["exportedTo"] is not None:
        _text(pending["exportedTo"])
    for key in ("exportedAt", "broadcastAt"):
        if pending[key] is not None:
            _time(pending[key])
    if "watch" in pending and pending["watch"] is not None and not isinstance(pending["watch"], dict):
        raise WalletError(DAMAGED)


def _validate_history(value: Any) -> None:
    entry = _record(value, {"action", "txid", "fromTxid", "fromVout", "toKeyId", "at"}, {"via", "signingKey"})
    _choice(entry["action"], MOVE_NAMES)
    for key in ("txid", "fromTxid", "toKeyId"):
        _decode_hex(entry[key], 32)
    _integer(entry["fromVout"])
    _time(entry["at"])
    if "via" in entry:
        _choice(entry["via"], {"owner", "chain"})
    if "signingKey" in entry and entry["signingKey"] is not None:
        _decode_hex(entry["signingKey"], 32)


def _validate_lost(value: Any) -> None:
    lost = _record(value, {"kind", "reason", "at", "outpoint", "byTxid", "spentBy"})
    if lost["kind"] != "raced":
        raise WalletError(DAMAGED)
    _text(lost["reason"])
    _time(lost["at"])
    outpoint = _record(lost["outpoint"], {"txid", "vout"})
    _decode_hex(outpoint["txid"], 32)
    _integer(outpoint["vout"])
    _decode_hex(lost["byTxid"], 32)
    if lost["spentBy"] is not None:
        _decode_hex(lost["spentBy"], 32)


def _validate_box(value: Any) -> None:
    box = _record(
        value,
        {"boxId", "label", "network", "issuerId", "collectionId", "outpoint", "scriptHex", "official", "officialReasons", "holder", "pending", "history", "importedAt", "updatedAt"},
        {"lost"},
    )
    for key in ("boxId", "issuerId", "collectionId"):
        _decode_hex(box[key], 32)
    _text(box["label"])
    _integer(box["network"])
    outpoint = _record(box["outpoint"], {"txid", "vout", "satoshis"})
    _decode_hex(outpoint["txid"], 32)
    _integer(outpoint["vout"])
    _decimal(outpoint["satoshis"])
    _decode_hex(box["scriptHex"])
    if type(box["official"]) is not bool:
        raise WalletError(DAMAGED)
    for reason in _list(box["officialReasons"]):
        _text(reason)
    _choice(box["holder"], {"self", "external", "unverified"})
    if box["pending"] is not None:
        _validate_pending(box["pending"])
    if "lost" in box:
        _validate_lost(box["lost"])
    for entry in _list(box["history"]):
        _validate_history(entry)
    _time(box["importedAt"])
    _time(box["updatedAt"])


def _validate_payload(plaintext: bytes) -> tuple[dict[str, Any], dict[str, Any]]:
    try:
        text = plaintext.decode("utf-8")
        payload = json.loads(
            text,
            object_pairs_hook=_no_duplicate_pairs,
            parse_constant=lambda value: (_ for _ in ()).throw(WalletError(DAMAGED)),
        )
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise WalletError(DAMAGED) from error
    if not isinstance(payload, dict) or set(payload) != ROOT_KEYS:
        raise WalletError(DAMAGED)
    if _canonical_json(payload) != text:
        raise WalletError(DAMAGED)
    if payload["payloadVersion"] != 1 or not _is_integer(payload["payloadVersion"]):
        raise WalletError(DAMAGED)
    for key in ("archive", "ledger", "lines", "registry"):
        _list(payload[key])
    next_line = _integer(payload["nextLine"], 2**32)
    _integer(payload["revision"])
    _time(payload["createdAt"])
    seed = _decode_hex(payload["boxSeed"], 32)
    if seed == b"\x00" * 32:
        raise WalletError(DAMAGED)
    address = _check_bsv_pair(payload["bsv"])

    archive: dict[str, tuple[str, int]] = {}
    for entry in payload["archive"]:
        entry = _record(entry, {"id", "tx"})
        entry_id = _text(entry["id"])
        if not 1 <= len(entry_id) <= 200:
            raise WalletError(DAMAGED)
        transaction = _decode_hex(entry["tx"])
        archive[entry_id] = (hashlib.sha256(transaction).hexdigest(), len(transaction))
    _ascending(payload["archive"], "id")

    for record in payload["ledger"]:
        record = _record(
            record,
            {"version", "keyId", "intentId", "state", "created", "updated"},
            {"reason", "bytes"},
        )
        if not _is_integer(record["version"]) or record["version"] != 1:
            raise WalletError(DAMAGED)
        _decode_hex(record["keyId"], 32)
        intent_id = _text(record["intentId"])
        if not 1 <= len(intent_id) <= 128:
            raise WalletError(DAMAGED)
        state = _choice(record["state"], LEDGER_STATES)
        if "reason" in record:
            _text(record["reason"])
        if state in {"signed", "released"} and "bytes" not in record:
            raise WalletError(DAMAGED)
        _time(record["created"])
        _time(record["updated"])
        if "bytes" not in record:
            continue
        byte_info = _record(record["bytes"], {"file", "length", "sha256"})
        if not _text(byte_info["file"]):
            raise WalletError(DAMAGED)
        length = _integer(byte_info["length"])
        expected_hash = _decode_hex(byte_info["sha256"], 32).hex()
        archive_id = record["keyId"] + "." + record["intentId"]
        if archive_id not in archive or archive[archive_id] != (expected_hash, length):
            raise WalletError(DAMAGED)
    _ascending(payload["ledger"], "keyId")

    for line in payload["lines"]:
        line = _record(line, {"boxId", "index", "keyIds", "label", "receiveKeyId", "startGen", "state"})
        _integer(line["index"], 2**32 - 1)
        state = _choice(line["state"], LINE_STATES)
        if state == "bound":
            _decode_hex(line["boxId"], 32)
            _integer(line["startGen"])
        elif line["boxId"] is not None or line["startGen"] is not None:
            raise WalletError(DAMAGED)
        for key_id in _list(line["keyIds"]):
            _decode_hex(key_id, 32)
        _text(line["label"])
        _decode_hex(line["receiveKeyId"], 32)
        if line["index"] >= next_line:
            raise WalletError(DAMAGED)
    _ascending(payload["lines"], "index")

    for box in payload["registry"]:
        _validate_box(box)
    _ascending(payload["registry"], "boxId")

    summary = {
        "fileId": "",
        "revision": payload["revision"],
        "nextLine": payload["nextLine"],
        "address": address,
        "lineCount": len(payload["lines"]),
        "boxCount": len(payload["registry"]),
        "ledgerCount": len(payload["ledger"]),
        "archiveCount": len(payload["archive"]),
        "payloadSha256": hashlib.sha256(plaintext).hexdigest(),
    }
    return payload, summary


def read_wallet(path: str | Path, password: str) -> dict[str, Any]:
    try:
        data = Path(path).read_bytes()
    except (OSError, ValueError) as error:
        raise WalletError(DAMAGED) from error
    if len(data) < 63:
        raise WalletError(TRUNCATED)
    if data[:8] != MAGIC:
        raise WalletError(NOT_WALLET)
    if struct.unpack_from("<H", data, 8)[0] != FORMAT_VERSION:
        raise WalletError(UNKNOWN_VERSION)
    wrap_count = data[34]
    if wrap_count == 0:
        raise WalletError(SEALED_SHARE)
    if wrap_count != 1:
        raise WalletError(DAMAGED)

    payload_length = struct.unpack_from("<Q", data, 26)[0]
    if not 1 <= payload_length <= 2**32 - 1:
        raise WalletError(DAMAGED)
    expected_length = 156 + payload_length
    if len(data) < expected_length:
        raise WalletError(TRUNCATED)
    if len(data) != expected_length:
        raise WalletError(DAMAGED)

    wrap_kind = data[35]
    kdf_id, scrypt_n, scrypt_r, scrypt_p = struct.unpack_from("<IIII", data, 36)
    if (
        wrap_kind != 1
        or kdf_id != 1
        or not MIN_SCRYPT_N <= scrypt_n <= MAX_SCRYPT_N
        or scrypt_n & (scrypt_n - 1)
        or scrypt_r != 8
        or scrypt_p != 1
    ):
        raise WalletError(DAMAGED)

    clear_wrap = data[35:80]
    kdf_salt = data[52:68]
    wrap_nonce = data[68:80]
    wrapped_dek = data[80:112]
    wrap_tag = data[112:128]
    payload_nonce = data[128:140]
    payload_tag = data[140:156]
    ciphertext = data[156:]
    if password == "":
        raise WalletError(DAMAGED)
    normalized_password = unicodedata.normalize("NFKC", password).encode("utf-8")
    try:
        kek = hashlib.scrypt(
            normalized_password,
            salt=kdf_salt,
            n=scrypt_n,
            r=scrypt_r,
            p=scrypt_p,
            dklen=32,
            maxmem=128 * scrypt_n * scrypt_r * scrypt_p + 67_108_864,
        )
        dek = AESGCM(kek).decrypt(wrap_nonce, wrapped_dek + wrap_tag, clear_wrap)
    except (InvalidTag, ValueError, MemoryError) as error:
        raise WalletError(DAMAGED) from error
    try:
        plaintext = AESGCM(dek).decrypt(payload_nonce, ciphertext + payload_tag, data[:140])
    except (InvalidTag, ValueError) as error:
        raise WalletError(DAMAGED) from error
    _, summary = _validate_payload(plaintext)
    summary["fileId"] = data[10:26].hex()
    return summary


def _read_password() -> str:
    if sys.stdin.isatty():
        return getpass.getpass("Password: ")
    line = sys.stdin.readline()
    if line.endswith("\n"):
        line = line[:-1]
    if line.endswith("\r"):
        line = line[:-1]
    return line


def main(argv: list[str] | None = None) -> int:
    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 1:
        print("usage: python boxw_reader.py <file>", file=sys.stderr)
        return 1
    try:
        summary = read_wallet(arguments[0], _read_password())
    except WalletError as error:
        print(str(error), file=sys.stderr)
        return 1
    except (OSError, OverflowError, struct.error):
        print(DAMAGED, file=sys.stderr)
        return 1
    except Exception:
        print(DAMAGED, file=sys.stderr)
        return 1
    print(json.dumps(summary, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
