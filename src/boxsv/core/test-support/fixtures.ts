// Shared fixtures for the BoxSV core tests. Test-only: never imported by a runtime module.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { utf8 } from "../bytes";
import { LamportPrivateKey } from "../lamport";
import { sha256, toHex } from "../bytes";
import { loadTemplate, type BoxTemplate, type TemplatePin } from "../state";

/** testdata/boxsv/qps2box.json, the compiled contract of bsv-vault-box vault/qps2 (slice 2c). */
export const ARTIFACT_MD5 = "60ef81e5d2e34bff430588ecaba34dd0";
/** vault/qps2/template.js, evidence/qps2-template.json: the fixture collection's masked template hash. */
export const MASKED_TEMPLATE_HASH = "ff8eac1a1643de27b37908a032f8673a67a93ae0f4a73a550dd0aaf5b8e8dfba";
export const CODE_REGION_BYTES = 36984;

/** The fixture collection the pinned artifact was compiled for (vault/qps2/lib.js ISSUER_ID, COLLECTION_ID). */
export const FIXTURE_IDENTITY = {
  network: 0,
  issuerId: "1dd13ceebebb0dbcf150f6734dd1a8bed5a215fd4479b058cbac26f4a68d7570",
  collectionId: "48485dcd7da84c86faed6e28b99e2aa25a98e9d6311e2d413f07d8e5a5970be5",
};
/** The boxId the harness compiled into its fixture vectors (only the slot differs between Boxes). */
export const FIXTURE_BOX_ID = "ab44aef9778e395f43aa3fdb98e546a1cbdb10eea1de6f8c061380d0c61e928e";

export const repoRoot = resolve(import.meta.dir, "../../../..");

export function artifactText(): string {
  return readFileSync(join(repoRoot, "testdata/boxsv/qps2box.json"), "utf8");
}

export function fixturePin(): TemplatePin {
  return { ...FIXTURE_IDENTITY, artifactMd5: ARTIFACT_MD5, maskedTemplateHash: MASKED_TEMPLATE_HASH };
}

export function loadPinnedTemplate(): BoxTemplate {
  return loadTemplate(artifactText(), fixturePin());
}

/** Deterministic test label → 32-byte hex, the harness's way of naming fixture values. */
export function fixtureHash(label: string): string {
  return toHex(sha256(utf8(label)));
}

/** Disposable deterministic Lamport key (NEVER FUND). Real keys come from LamportPrivateKey.generate(). */
export function testKey(label: string): LamportPrivateKey {
  return LamportPrivateKey.fromSeed(utf8("boxsv42-g2-slice3-" + label));
}
