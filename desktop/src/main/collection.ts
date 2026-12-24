import { type TemplatePin, loadTemplate, type BoxTemplate } from "../../../src/boxsv/core/state";

// The ONE collection template this build can recognise (G2 slice 4).
//
// These are the public constants of the network-0 FIXTURE collection the pinned artifact was compiled
// for (src/boxsv/core/test-support/fixtures.ts, testdata/boxsv/qps2box.json). They are not secrets and
// not production constants: a testnet or mainnet collection needs its own artifact, its own pin
// (artifact md5, issuerId, collectionId, masked template hash) and a re-run of the core's gates.
// BoxSV efa22f0 design/issue42/collection-identity.md §§5, end: no network-02 issuer ID,
// collection ID or masked hash. The shared D22 artifact alone proves no deployed collection.
// Until a mainnet descriptor and its artifact are authenticated, keep the fixture only.

export type CollectionPin = TemplatePin;

export const COLLECTION: CollectionPin = {
  network: 0,
  issuerId: "1dd13ceebebb0dbcf150f6734dd1a8bed5a215fd4479b058cbac26f4a68d7570",
  collectionId: "48485dcd7da84c86faed6e28b99e2aa25a98e9d6311e2d413f07d8e5a5970be5",
  artifactMd5: "db24a72ba5f80c5209fef6f5fddbb1bd",
  maskedTemplateHash: "217be4836f5d40fc21d5771c13cfaacf0aefbe019dd3f1d02352713a3a31e831",
};

/** Path of the compiled artifact inside the repository (read at start-up, never from the network). */
export const ARTIFACT_FILE = "testdata/boxsv/qps2box.json";

/** Loads the pinned template. Throws when the artifact text is not the pinned one (md5, ABI, template hash). */
export function loadCollectionTemplate(artifactText: string): BoxTemplate {
  return loadTemplate(artifactText, COLLECTION);
}
