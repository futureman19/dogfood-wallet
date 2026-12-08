import type { LedgerStatusDto } from "../../../shared/types";
import { api } from "../api";
import { Title } from "../App";
import { ErrorBox, Info, StateBadge, Warning, useLoad } from "../ui";

// The ledger, as it is. Every state is shown with the core's explanation. There is deliberately no
// "retry", "re-sign", "reset" or "clear" button anywhere on this screen.
export function Ledger() {
  const { value: status, error } = useLoad(() => api.invoke("ledgerStatus", undefined), []);

  if (error) return <ErrorBox error={error} />;
  if (!status) return <p className="muted">Loading…</p>;
  const r = status.recovery;

  return (
    <div>
      <Title sub="One-time keys and what became of them. Nothing here can be undone, retried or re-signed.">Key ledger</Title>
      {status.lockPresent ? (
        <Warning>
          The ledger directory holds a lock. It is left by a process that died inside a critical section; on the next start the app asks before taking it over.
        </Warning>
      ) : null}
      {r.lockTakenOver ? <Info>A lock left by a crashed process was taken over at the last start.</Info> : null}
      {r.burned.length || r.promoted.length || r.unresolved.length ? (
        <div className="panel">
          <h2>Found at the last start</h2>
          {r.burned.map((k) => (
            <p key={k}>
              <span className="badge bad">burned</span> a reservation of <span className="mono">{k}</span> had no signed bytes: that key is quarantined and can never sign.
            </p>
          ))}
          {r.promoted.map((k) => (
            <p key={k}>
              <span className="badge ok">promoted</span> <span className="mono">{k}</span> had archived signed bytes and was moved from reserved to signed.
            </p>
          ))}
          {r.unresolved.map((k) => (
            <p key={k}>
              <span className="badge bad">unresolved</span> <span className="mono">{k}</span>: the record on disk cannot be read. Every operation on this key is refused.
            </p>
          ))}
        </div>
      ) : null}
      <div className="panel">
        <h2>Keys with a ledger record</h2>
        {status.entries.length === 0 ? (
          <p className="muted">No key has signed yet. A record appears when a key is reserved for a move.</p>
        ) : (
          <table>
            <colgroup>
              <col style={{ width: "19%" }} />
              <col style={{ width: "27%" }} />
              <col style={{ width: "20%" }} />
              <col style={{ width: "22%" }} />
              <col style={{ width: "12%" }} />
            </colgroup>
            <thead>
              <tr>
                <th>Key</th>
                <th>State</th>
                <th>Intent</th>
                <th>Signed bytes</th>
                <th>Boxes</th>
              </tr>
            </thead>
            <tbody>
              {status.entries.map((e) => (
                <tr key={e.keyId}>
                  <td className="mono">{e.keyId}</td>
                  <td>
                    <StateBadge state={e.state} />
                    <div className="small muted" style={{ maxWidth: 420 }}>
                      {e.explanation}
                      {e.reason ? ` ${e.reason}` : ""}
                    </div>
                  </td>
                  <td className="mono">{e.intentId}</td>
                  <td className="mono">
                    {e.bytes ? (
                      <>
                        {e.bytes.file}
                        <div className="muted">
                          {e.bytes.length} bytes · sha256 {e.bytes.sha256.slice(0, 16)}…
                        </div>
                      </>
                    ) : (
                      <span className="muted">none (burned before signing)</span>
                    )}
                  </td>
                  <td className="mono">{e.boxIds.map((b) => b.slice(0, 12)).join(", ") || "-"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="panel">
        <h2>What the states mean</h2>
        <ul className="plain small">
          <li>
            <strong>reserved</strong>: the key was taken to sign one move. Its record and the signed bytes are written before anything else happens.
          </li>
          <li>
            <strong>signed</strong>: exact signed bytes are archived. Exporting writes them to a file the owner chose; the record then becomes released.
          </li>
          <li>
            <strong>released</strong>: the signed transaction left the wallet. This key is spent for good.
          </li>
          <li>
            <strong>quarantined</strong>: a reservation ended without signed bytes (a crash). The key is burned on purpose: a one-time signature may exist somewhere, so this key can never sign again. There is no retry.
          </li>
        </ul>
      </div>
      <p className="muted small mono">
        {status.ledgerDir}
      </p>
    </div>
  );
}
