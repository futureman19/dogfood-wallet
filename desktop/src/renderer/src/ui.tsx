import { ReactNode, useEffect, useState } from "react";
import { errorMessage } from "./api";

export const LOST_WARNING = "Lost device + lost backup = locked forever. There is no reset and no 12-word recovery.";
export const SHARES_WARNING = "Two of your three people together can recover this Box - choose people you would trust with the Box itself.";
export const SIGNED_NOT_BROADCAST = "Signed, not broadcast. This app builds and signs transactions and exports the bytes; broadcasting is your separate, later step.";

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
