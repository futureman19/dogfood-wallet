import { Fragment, useState } from 'react';
import type { LedgerStatusDto } from "../../../shared/types";
import { api } from "../api";
import { Title } from "../App";
import { ErrorBox, Info, StateBadge, Warning, useLoad } from "../ui";

// The ledger, as it is. Every state is shown with the core's explanation. There is deliberately no
// "retry", "re-sign", "reset" or "clear" button anywhere on this screen.
function Fold({value,field,keyId}:{value:string;field?:'keyId'|'file'|'sha256'|'txid';keyId?:string}) {
  const [note,setNote] = useState('');
  return <details onToggle={e=>{if(!e.currentTarget.open)setNote('')}}><summary data-field={field} style={{fontSize:13}}>{value.length>12?value.slice(0,12)+'…':value}</summary><code style={{fontSize:13,overflowWrap:'anywhere'}}>{value}</code>{field && keyId && <button onClick={async()=>{try{await api.invoke('copyReceivingId',{field,keyId});setNote('Copied.')}catch{setNote('Could not copy.')}}}>Copy {field === 'keyId' ? 'key ID' : field}</button>}<span role="status">{note}</span></details>;
}
export function Ledger() {
  const { value: status, error } = useLoad(() => api.invoke("ledgerStatus", undefined), []);

  if (error) return <ErrorBox error={error} />;
  if (!status) return <p className="muted">Loading…</p>;
  const r = status.recovery;

  return (
    <div>
      <p className="eyebrow">Local history</p><Title>One-time key ledger</Title>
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
          <table className="ledger">
            <colgroup>
              <col style={{ width: "26%" }} />
              <col style={{ width: "16%" }} />
              <col style={{ width: "22%" }} />
              <col style={{ width: "26%" }} />
              <col style={{ width: "10%" }} />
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
                <Fragment key={e.keyId}>
                <tr>
                  <td className="mono"><Fold value={e.keyId} keyId={e.keyId} field="keyId"/></td>
                  <td>
                    <StateBadge state={e.state} />

                  </td>
                  <td className="mono"><Fold value={e.intentId}/>{e.txid && <><small>Txid</small><Fold value={e.txid} keyId={e.keyId} field="txid"/></>}</td>
                  <td className="mono">
                    {e.bytes ? (
                      <>
                        <Fold value={e.bytes.file} keyId={e.keyId} field="file"/>
                        <div className="muted">
                          {e.bytes.length} bytes · sha256 <Fold value={e.bytes.sha256} keyId={e.keyId} field="sha256"/>
                        </div>
                      </>
                    ) : (
                      <span className="muted">none (burned before signing)</span>
                    )}
                  </td>
                  <td className="mono">{e.boxIds.length ? e.boxIds.map(b=><Fold key={b} value={b}/>) : '-'}</td>
                </tr>
                <tr className="why"><td colSpan={5}><span className="small muted">{e.explanation}{e.reason ? ` ${e.reason}` : ""}</span></td></tr>
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="panel">
        <h2>What the states mean</h2>
        <ul className="plain small">
          <li>
            <strong>Reserved</strong> — Set aside before the secret opens. Never sign again.
          </li>
          <li>
            <strong>Signed · Archived</strong> — Exact bytes saved. Export those bytes, not a new signature.
          </li>
          <li>
            <strong>Released</strong> — Export verified. This is not confirmation.
          </li>
          <li>
            <strong>Quarantined</strong> — Reserved key without recoverable bytes. Permanently blocked.
          </li>
        </ul>
        <p>Available: unused with verified backup. Used and waiting: signed; confirmation not established. Done: confirmed move applied. Problem: missing bytes or conflict. Export alone is never Done.</p>
      </div>
      <p className="muted small mono">
        {status.ledgerDir}
      </p>
    </div>
  );
}
