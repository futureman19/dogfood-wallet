import { contextBridge, ipcRenderer } from "electron";
import type { ApiMap, ApiMethod, BoxsvBridge } from "../shared/api";

// The preload bridge: the ONLY thing the renderer can reach in the main process. It exposes one
// function, `invoke(method, payload)`, over one IPC channel; main dispatches the method against a
// whitelist and returns an envelope. A refusal arrives as an Error carrying the service's code.
// Nothing else of Node or Electron is exposed (contextIsolation on, nodeIntegration off, sandbox on).

const CHANNEL = "boxsv:invoke";
ipcRenderer.on('boxsv:locked', () => window.dispatchEvent(new Event('boxsv:locked')));

type Envelope = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

const bridge: BoxsvBridge = {
  invoke<M extends ApiMethod>(method: M, payload: ApiMap[M]["req"]): Promise<ApiMap[M]["res"]> {
    return ipcRenderer.invoke(CHANNEL, method, payload).then((reply: Envelope) => {
      if (!reply || typeof reply !== "object") throw new Error("the main process sent an unreadable reply");
      if (reply.ok) return reply.result as ApiMap[M]["res"];
      const error = new Error(reply.error?.message ?? "refused") as Error & { code: string };
      error.name = "BoxsvRefused";
      error.code = String(reply.error?.code ?? "UNKNOWN");
      throw error;
    });
  },
};

contextBridge.exposeInMainWorld("boxsv", Object.freeze({ invoke: bridge.invoke }));
