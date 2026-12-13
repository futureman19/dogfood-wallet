/**
 * Parses a BoxSV chain locate input:
 * - Full `txid:vout` (64 hex chars + colon + non-negative output index)
 * - Bare 64-hex `txid` (defaults to output 0, matching `boxsv-locate.html`)
 * Returns null for anything else so callers fail closed without touching the chain.
 */
export function parseBoxLocateInput(raw: string): { txid: string; vout: number } | null {
  const trimmed = raw.trim();
  const withVout = /^([0-9a-fA-F]{64})\s*:\s*(\d{1,9})$/.exec(trimmed);
  if (withVout) {
    return { txid: withVout[1].toLowerCase(), vout: Number(withVout[2]) };
  }
  const bare = /^([0-9a-fA-F]{64})$/.exec(trimmed);
  if (bare) {
    return { txid: bare[1].toLowerCase(), vout: 0 };
  }
  return null;
}
