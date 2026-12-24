import { ReactNode, useEffect, useState } from "react";
import type { PendingMoveDto } from "../../shared/types";
import { errorMessage } from "./api";

export const LOST_WARNING = "Lost device + lost backup = locked forever. There is no reset and no 12-word recovery.";
export const SHARES_WARNING = "Two of your three people together can recover this Box - choose people you would trust with the Box itself.";
export const SIGNED_NOT_BROADCAST = "Signed, not broadcast. This app builds and signs transactions and exports the bytes; broadcasting is your separate, later step - outside this app, or here for a Box move only if you allow it in Settings.";

/** The ONE switch for broadcasting, named plainly. Off until the owner turns it on. */
export const BROADCAST_SETTING_LABEL = "Allow this app to send signed transactions (real BSV)";
export const BROADCAST_SETTING_OFF = "Off (the default): this app signs and exports, and never sends a transaction anywhere.";
export const BROADCAST_SETTING_ON = "On: this app may send a Box move to the real BSV network (mainnet) when you press Send now, and may send a BSV payment on the same network from Wallet Home when you press Sign & broadcast. Nothing is sent without your press, and nothing is signed again.";
export const SWITCH_OFF = "Nothing was sent. Broadcasting is switched off. This app sends nothing until you turn on 'Allow this app to send signed transactions (real BSV)' in Settings; the signed file is yours to broadcast with a tool you trust.";
export const CHECK_CHAIN_LABEL = "Check the chain (one lookup)";

/**
 * The one status line every screen shows for a signed move: Not broadcast / Broadcast: waiting for
 * confirmation / Applied / Problem. The words come from the watch record the main process keeps.
 */
export function moveStatus(pending: PendingMoveDto): { label: string; tone: string; text: string } {
  const watch = pending.watch;
  if (!watch) {
    return pending.exportedTo
      ? { label: "Not broadcast", tone: "", text: "Signed and exported, not broadcast by this app. Broadcast the file with a tool you trust, or allow broadcasting in Settings." }
      : { label: "Not broadcast", tone: "", text: "Signed, not exported and not broadcast." };
  }
  switch (watch.status) {
    case "pending":
    case "seen":
    case "confirmed":
      return { label: "Broadcast: waiting for confirmation", tone: "info", text: watch.note };
    case "applied":
      return { label: "Applied", tone: "ok", text: watch.note };
    default:
      return { label: "Problem", tone: "bad", text: watch.failure ? watch.failure.reason : watch.note };
  }
}

/** Offer an unsent, unwatched move with a usable archive; exporting a copy is optional. */
export function canBroadcast(pending: PendingMoveDto | null): boolean {
  return pending !== null && !pending.watch && !pending.broadcastAt && (pending.keyId === null || pending.ledgerState === 'signed' || pending.ledgerState === 'released');
}

/** True when one watch step can be run for this move. A watch that ended is never run again. */
export function canCheckChain(pending: PendingMoveDto | null): boolean {
  return pending !== null && pending.watch !== null && !pending.watch.terminal;
}

export function MoveStatus({ pending }: { pending: PendingMoveDto }) {
  const status = moveStatus(pending);
  return (
    <div className="row" style={{ marginBottom: 8 }}>
      <span className={`badge ${status.tone}`}>{status.label}</span>
      <span className="small" style={{ flex: 1, minWidth: 240 }}>
        {status.text}
      </span>
    </div>
  );
}

export function Warning({ children }: { children: ReactNode }) {
  return <div className="warning">{children}</div>;
}
export function Danger({ children }: { children: ReactNode }) {
  return <div className="dangerbox">{children}</div>;
}
export function OkBox({ children }: { children: ReactNode }) {
  return <div className="okbox">{children}</div>;
}
export function Info({ children }: { children: ReactNode }) {
  return <div className="infobox">{children}</div>;
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return <Danger>Refused: {errorMessage(error)}</Danger>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function StateBadge({ state }: { state: string | null }) {
  const cls = state === "released" ? "ok" : state === "signed" ? "info" : state === "quarantined" || state === "unresolved" ? "bad" : state === "reserved" ? "warn" : "";
  return <span className={`badge ${cls}`}>{state ?? "unused"}</span>;
}

export function Steps({ names, current }: { names: string[]; current: number }) {
  return (
    <div className="steps">
      {names.map((name, i) => (
        <span key={name} className={`step ${i === current ? "on" : i < current ? "done" : ""}`}>
          {i + 1}. {name}
        </span>
      ))}
    </div>
  );
}

/** A hook that loads a value through the bridge and exposes `reload`. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { value: T | null; error: unknown; reload: () => void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    load().then(
      (v) => { if (alive) { setValue(v); setError(null); } },
      (e) => { if (alive) setError(e); },
    );
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { value, error, reload: () => setTick((t) => t + 1) };
}

export function busy<T extends unknown[]>(fn: (...args: T) => Promise<unknown>) {
  return async (...args: T): Promise<{ error?: unknown }> => {
    try {
      await fn(...args);
      return {};
    } catch (error) {
      return { error };
    }
  };
}