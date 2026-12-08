import { restoreFromText } from "./backup";

// The fresh context of backup.ts proveBackupInFreshContext. This module is only ever loaded by a
// Worker: it receives a backup file text, a password and share texts, restores the key, reports the
// key ID it computed from the restored public elements, and exits. The secret never leaves this heap.

interface Request {
  backupText: string;
  /** null for a backup whose shares travel in the clear. */
  password: string | null;
  shareTexts: string[];
}

/** The reply channel of a Worker thread: node:worker_threads' parentPort, else a child process channel. */
function reply(message: unknown): void {
  const port = (globalThis as unknown as { process?: { send?: (message: unknown) => unknown } }).process?.send;
  const threads = require("node:worker_threads") as { parentPort?: { postMessage: (message: unknown) => void } };
  if (threads.parentPort && typeof threads.parentPort.postMessage === "function") threads.parentPort.postMessage(message);
  else if (typeof port === "function") port.call(process, message);
  else throw new Error("this runtime gives a worker no way to reply");
}

function onRequest(request: Request): void {
  try {
    const key = restoreFromText(request.backupText, request.password, request.shareTexts ?? []);
    const keyId = key.keyId;
    key.destroy();
    reply({ ok: true, keyId });
  } catch (error) {
    reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

// The classic Worker entry point. (Registering it keeps the Worker alive until it is terminated.)
globalThis.onmessage = (event: MessageEvent<Request>) => onRequest(event.data);
