import type { BoxsvBridge, BridgeError } from "../../shared/api";

export const api: BoxsvBridge = window.boxsv;

/** The message of a refusal (safe to show: the main process never puts a secret in one). */
export function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}

export function errorCode(error: unknown): string {
  return (error as Partial<BridgeError>)?.code ?? "UNKNOWN";
}

export function short(hex: string, head = 10, tail = 6): string {
  return hex.length > head + tail + 1 ? `${hex.slice(0, head)}…${hex.slice(-tail)}` : hex;
}

export function isHex(value: string, bytes: number): boolean {
  return value.length === bytes * 2 && /^[0-9a-f]+$/.test(value);
}

export function sats(value: string): string {
  return `${value} sats`;
}
