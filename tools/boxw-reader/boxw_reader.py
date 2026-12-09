#!/usr/bin/env python3
"""Read and authenticate a password-form Dogfood .boxw wallet backup."""

from __future__ import annotations

import getpass
import hashlib
import json
import struct
import sys
import unicodedata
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
    if not isinstance(value, str) or len(value) % 2:
        raise WalletError(DAMAGED)
    try:
        decoded = bytes.fromhex(value)
    except ValueError as error:
        raise WalletError(DAMAGED) from error
    if value != value.lower() or (byte_length is not None and len(decoded) != byte_length):
        raise WalletError(DAMAGED)
    return decoded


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
        if not isinstance(payload[key], list):
            raise WalletError(DAMAGED)
    for key in ("nextLine", "revision"):
        if not _is_integer(payload[key]) or not 0 <= payload[key] <= MAX_SAFE_INTEGER:
            raise WalletError(DAMAGED)
    if not isinstance(payload["createdAt"], str):
        raise WalletError(DAMAGED)
    seed = _decode_hex(payload["boxSeed"], 32)
    if seed == b"\x00" * 32:
        raise WalletError(DAMAGED)
    address = _check_bsv_pair(payload["bsv"])

    archive: dict[str, tuple[str, int]] = {}
    previous_id: str | None = None
    for entry in payload["archive"]:
        if not isinstance(entry, dict) or set(entry) != {"id", "tx"}:
            raise WalletError(DAMAGED)
        entry_id = entry["id"]
        if not isinstance(entry_id, str) or (previous_id is not None and entry_id <= previous_id):
            raise WalletError(DAMAGED)
        transaction = _decode_hex(entry["tx"])
        archive[entry_id] = (hashlib.sha256(transaction).hexdigest(), len(transaction))
        previous_id = entry_id

    for record in payload["ledger"]:
        if not isinstance(record, dict):
            raise WalletError(DAMAGED)
        if "bytes" not in record:
            continue
        byte_info = record["bytes"]
        if not isinstance(byte_info, dict) or set(byte_info) != {"length", "sha256"}:
            raise WalletError(DAMAGED)
        if not isinstance(record.get("keyId"), str) or not isinstance(record.get("intentId"), str):
            raise WalletError(DAMAGED)
        archive_id = record["keyId"] + "." + record["intentId"]
        if archive_id not in archive:
            raise WalletError(DAMAGED)
        if not _is_integer(byte_info["length"]) or byte_info["length"] < 0:
            raise WalletError(DAMAGED)
        expected_hash = _decode_hex(byte_info["sha256"], 32).hex()
        if archive[archive_id] != (expected_hash, byte_info["length"]):
            raise WalletError(DAMAGED)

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
    print(json.dumps(summary, sort_keys=True, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
