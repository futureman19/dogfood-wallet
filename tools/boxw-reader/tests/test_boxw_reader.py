from __future__ import annotations

import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

READER = Path(__file__).resolve().parents[1] / "boxw_reader.py"
REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURE_PASSWORD = "boxw-reader-fixture-password"
C1_PASSWORD = "correct horse battery staple"
C1_PAYLOAD = b'{"archive":[],"boxSeed":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f","bsv":{"address":"1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH","wif":"KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn"},"createdAt":"2026-12-08T00:00:00.000Z","ledger":[],"lines":[],"nextLine":0,"payloadVersion":1,"registry":[],"revision":0}'
C1_SEED_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
C1_WIF = "KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn"
C1_FILE_SHA256 = "bed7d2796d15ece4693f0faf391497cad82f226e1512a26ba727e8cff47a007a"
C1_PAYLOAD_SHA256 = "8d369467faa023948d9c43bb52262f4639fa770ade3f449c80ecb71426f06c2b"


def make_c1(password: str = C1_PASSWORD) -> bytes:
    file_id = bytes(range(16))
    dek = bytes(range(0x20, 0x40))
    salt = bytes(range(0x10, 0x20))
    wrap_nonce = bytes(range(0x30, 0x3C))
    payload_nonce = bytes(range(0x40, 0x4C))
    n, r, p = 131072, 8, 1
    clear_wrap = b"\x01" + struct.pack("<IIII", 1, n, r, p) + salt + wrap_nonce
    prefix = (
        b"DOGFOODW"
        + struct.pack("<H", 1)
        + file_id
        + struct.pack("<Q", len(C1_PAYLOAD))
        + b"\x01"
        + clear_wrap
    )
    kek = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        dklen=32,
        maxmem=128 * n * r * p + 67_108_864,
    )
    sealed_wrap = AESGCM(kek).encrypt(wrap_nonce, dek, clear_wrap)
    header = prefix + sealed_wrap + payload_nonce
    sealed_payload = AESGCM(dek).encrypt(payload_nonce, C1_PAYLOAD, header)
    return header + sealed_payload[-16:] + sealed_payload[:-16]


class ReaderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.temp_dir = tempfile.TemporaryDirectory(prefix="boxw-reader-tests-")
        cls.root = Path(cls.temp_dir.name)
        cls.c1 = make_c1()
        cls.c1_path = cls.root / "c1.boxw"
        cls.c1_path.write_bytes(cls.c1)
        cls.fixture_root = cls.root / "production-fixtures"
        environment = os.environ.copy()
        environment["BOXW_FIXTURE_DIR"] = str(cls.fixture_root)
        generated = subprocess.run(
            ["bun", "tools/boxw-reader/make_fixtures.ts"],
            cwd=REPO_ROOT,
            env=environment,
            text=True,
            capture_output=True,
            timeout=120,
            check=False,
        )
        if generated.returncode != 0:
            raise RuntimeError("production fixture generation failed")
        cls.fixtures = json.loads((cls.fixture_root / "manifest.json").read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls) -> None:
        cls.temp_dir.cleanup()

    def run_reader(self, path: Path, password: str = C1_PASSWORD) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [sys.executable, str(READER), str(path)],
            input=password + "\n",
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
        output = result.stdout + result.stderr
        if password:
            self.assertNotIn(password, output)
        self.assertNotIn(C1_PASSWORD, output)
        self.assertNotIn(C1_SEED_HEX, output)
        self.assertNotIn(C1_WIF, output)
        return result

    def assert_refused(self, path: Path, message: str | None = None, password: str = C1_PASSWORD) -> None:
        result = self.run_reader(path, password)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        lines = (result.stdout + result.stderr).strip().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0])
        if message is not None:
            self.assertEqual(lines[0], message)

    def test_c1_vector_and_summary(self) -> None:
        self.assertEqual(len(self.c1), 484)
        self.assertEqual(hashlib.sha256(self.c1).hexdigest(), C1_FILE_SHA256)
        self.assertEqual(self.c1[80:112].hex(), "84352e04c66e391fcb5d1eef796a241f390e51022e16b5d14011692c4a06ea76")
        self.assertEqual(self.c1[140:156].hex(), "1a6e8d2fe3aae2049ab7a84ab97c7017")
        result = self.run_reader(self.c1_path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(
            json.loads(result.stdout),
            {
                "fileId": "000102030405060708090a0b0c0d0e0f",
                "revision": 0,
                "nextLine": 0,
                "address": "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH",
                "lineCount": 0,
                "boxCount": 0,
                "ledgerCount": 0,
                "archiveCount": 0,
                "payloadSha256": C1_PAYLOAD_SHA256,
            },
        )

    def test_every_production_fixture(self) -> None:
        self.assertEqual(len(self.fixtures), 2)
        for fixture in self.fixtures:
            with self.subTest(fixture=fixture["file"]):
                result = self.run_reader(self.fixture_root / fixture["file"], FIXTURE_PASSWORD)
                self.assertEqual(result.returncode, 0)
                self.assertEqual(result.stderr, "")
                self.assertEqual(json.loads(result.stdout), fixture["expected"])

    def test_password_nfkc(self) -> None:
        composed = "caf\u00e9 " + C1_PASSWORD
        decomposed = "cafe\u0301 " + C1_PASSWORD
        path = self.root / "nfkc.boxw"
        path.write_bytes(make_c1(composed))
        result = self.run_reader(path, decomposed)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["payloadSha256"], C1_PAYLOAD_SHA256)

    def test_wrong_password(self) -> None:
        self.assert_refused(self.c1_path, "wrong password or damaged file", C1_PASSWORD + "x")
        self.assert_refused(self.c1_path, "wrong password or damaged file", "")

    def test_flipped_byte_in_every_region(self) -> None:
        regions = {
            "magic": (0, "not a wallet file"),
            "version": (8, "unknown format version"),
            "fileId": (10, "wrong password or damaged file"),
            "payloadLength": (26, "truncated"),
            "wrapCount": (34, "sealed-share form: not supported by this reader"),
            "wrapKind": (35, "wrong password or damaged file"),
            "kdfId": (36, "wrong password or damaged file"),
            "scryptN": (40, "wrong password or damaged file"),
            "scryptR": (44, "wrong password or damaged file"),
            "scryptP": (48, "wrong password or damaged file"),
            "kdfSalt": (52, "wrong password or damaged file"),
            "wrapNonce": (68, "wrong password or damaged file"),
            "wrappedDek": (80, "wrong password or damaged file"),
            "wrapTag": (112, "wrong password or damaged file"),
            "payloadNonce": (128, "wrong password or damaged file"),
            "payloadTag": (140, "wrong password or damaged file"),
            "firstCiphertext": (156, "wrong password or damaged file"),
            "lastCiphertext": (len(self.c1) - 1, "wrong password or damaged file"),
        }
        for name, (offset, message) in regions.items():
            with self.subTest(region=name):
                damaged = bytearray(self.c1)
                damaged[offset] ^= 1
                path = self.root / f"flip-{name}.boxw"
                path.write_bytes(damaged)
                self.assert_refused(path, message)

    def test_truncated_trailing_and_empty(self) -> None:
        cases = (
            ("truncated", self.c1[:-1], "truncated"),
            ("trailing", self.c1 + b"\x00", "wrong password or damaged file"),
            ("empty", b"", "truncated"),
        )
        for name, contents, message in cases:
            with self.subTest(case=name):
                path = self.root / f"{name}.boxw"
                path.write_bytes(contents)
                self.assert_refused(path, message)

    def test_sealed_share_form(self) -> None:
        sealed_share = self.c1[:34] + b"\x00" + self.c1[128:]
        path = self.root / "sealed-share.boxw"
        path.write_bytes(sealed_share)
        self.assert_refused(path, "sealed-share form: not supported by this reader")


if __name__ == "__main__":
    unittest.main()
