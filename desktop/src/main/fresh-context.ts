import { Worker } from "node:worker_threads";
import { parseBackup, parseShare, type RestoreProof } from "../../../src/boxsv/core/backup";

// The restore proof of the desktop service: the backup is restored in a context that holds nothing of
// the wallet's. Electron's main process runs on Node, so the fresh context is a node:worker_threads
// Worker (fresh-context-worker.ts) whose only import is the core's backup.ts. It receives the file
// texts and the password, restores the key there, and reports only the key ID it computed. The parent
// compares that ID with the on-chain key ID; the secret never crosses the thread boundary.
//
// No electron import here: under Bun (the tests) the same code runs the same worker module from
// source; the packaged app points it at the built worker file.

export interface FreshContext {
  prove(backupText: string, password: string | null, expectedKeyId: string, shareTexts: string[]): Promise<RestoreProof>;
}

export class FreshContextError extends Error {
  readonly code = "BACKUP_PROOF";
}

export function workerThreadsFreshContext(workerEntry: string | URL, options: { timeoutMs?: number; now?: () => string } = {}): FreshContext {
  return {
    prove(backupText, password, expectedKeyId, shareTexts) {
      // The files are validated before anything is sent: a malformed backup never starts a worker.
      parseBackup(backupText);
      shareTexts.forEach(parseShare);
      return new Promise<RestoreProof>((resolve, reject) => {
        const worker = new Worker(workerEntry, { workerData: { backupText, password, shareTexts } });
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (action: () => void): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          void worker.terminate();
          action();
        };
        timer = setTimeout(() => settle(() => reject(new FreshContextError("the fresh-context restore did not finish in time"))), options.timeoutMs ?? 120_000);
        worker.on("message", (reply: unknown) => {
          settle(() => {
            const message = (reply ?? {}) as { ok?: unknown; keyId?: unknown; error?: unknown };
            if (message.ok && typeof message.keyId === "string" && /^[0-9a-f]{64}$/.test(message.keyId)) {
              if (message.keyId !== expectedKeyId) {
                reject(new FreshContextError("the backup restores another key than the Box owner key id"));
                return;
              }
              resolve({ keyId: message.keyId, expectedKeyId, verified: true, context: "fresh", restoredAt: (options.now ?? (() => new Date().toISOString()))() });
              return;
            }
            reject(new FreshContextError(`the fresh-context restore failed: ${String(message.error ?? "no key id reported")}`));
          });
        });
        worker.on("error", (error: Error) => settle(() => reject(new FreshContextError(`the fresh-context restore failed: ${error.message}`))));
        worker.on("exit", (code: number) => settle(() => reject(new FreshContextError(`the fresh-context restore exited with code ${code} before reporting`))));
      });
    },
  };
}
