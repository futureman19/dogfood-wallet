import { parentPort, workerData } from "node:worker_threads";
import { restoreFromText } from "../../../src/boxsv/core/backup";

// The fresh context of the desktop service's restore proof (a node:worker_threads Worker).
//
// This module is only ever loaded as a Worker entry. It imports the core's backup.ts and nothing of
// the wallet's: no registry, no ledger, no cached key. It receives a backup file text, a password and
// share texts, restores the key, reports ONLY the key ID it computed there, and exits. The restored
// secret is destroyed here and never crosses the thread boundary.

interface Request {
  backupText: string;
  /** null for a backup whose shares travel in the clear. */
  password: string | null;
  shareTexts: string[];
}

const port = parentPort;
if (!port) throw new Error("fresh-context worker: no parent port");

try {
  const request = (workerData ?? {}) as Partial<Request>;
  const key = restoreFromText(String(request.backupText ?? ""), request.password ?? null, Array.isArray(request.shareTexts) ? request.shareTexts.map(String) : []);
  const keyId = key.keyId;
  key.destroy();
  port.postMessage({ ok: true, keyId });
} catch (error) {
  // Only the failure message travels back; it names no secret.
  port.postMessage({ ok: false, error: error instanceof Error ? error.message : "restore failed" });
}
