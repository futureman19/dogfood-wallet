import { useState } from "react";
import type { KeyDto } from "../../../shared/types";
import { api, short } from "../api";
import { Back, Title, useNav } from "../App";
import { ErrorBox, Field, StateBadge, useLoad } from "../ui";

// Receive, in wallet mode (owner decision D20: one backup for everything). A receive ID is a key made
// from the wallet's own seed and covered by the wallet's ONE backup, proven at setup or at restore:
// there is nothing to generate and no file to write here. The wallet issues its next line when the
// owner asks; the ID is shown, copied, and the sender sends the Box to it.

/** The ID the wallet just issued, with its copy button (the clipboard readback is the main process's). */
function Issued({ issued }: { issued: KeyDto }) {
  const [copyNote, setCopyNote] = useState("");
  return (
    <div className="panel">
      <p className="eyebrow">Receive / Issued</p>
      <h2>Your receive ID</h2>
      <dl className="kv">
        <dt>Receive ID</dt>
        <dd>
          <code data-receiving-id>{issued.keyId}</code>{" "}
          <button onClick={async () => { try { await api.invoke('copyReceivingId', { keyId: issued.keyId }); setCopyNote("Copied."); } catch (e) { setCopyNote(e instanceof Error ? e.message : "Select the ID and copy it manually."); } }}>Copy receive ID</button>{" "}
          <span role="status">{copyNote}</span>
        </dd>
        <dt>Label</dt>
        <dd>{issued.label}</dd>
        <dt>Covered by</dt>
        <dd><span className="badge ok">your wallet backup</span></dd>
      </dl>
      <p>A Box sent to this ID comes into this wallet. Give the ID to the person who sends the Box.</p>
    </div>
  );
}

export function Receive() {
  const { boxesTick, go, refreshBoxes } = useNav();
  const { value: keys } = useLoad(() => api.invoke("listKeys", undefined), [boxesTick]);
  const [label, setLabel] = useState("");
  const [issued, setIssued] = useState<KeyDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const issue = async () => {
    setBusy(true);
    setError(null);
    try {
      setIssued(await api.invoke("prepareReceive", { label: label.trim() || undefined }));
      // the list below shows the wallet's records: it must name the ID just issued, not "None yet."
      refreshBoxes();
      setLabel("");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Back to={{ name: "boxes" }} />
      <p className="eyebrow">Receive</p>
      <Title>Get a receive ID</Title>
      {error ? <ErrorBox error={error} /> : null}
      {issued ? (
        <>
          <Issued key={issued.keyId} issued={issued} />
          <div className="actions">
            <button className="primary" onClick={() => go({ name: "boxes" })}>Return to BoxSV</button>
            <button onClick={() => setIssued(null)}>Get another receive ID</button>
          </div>
        </>
      ) : (
        <div className="panel">
          <p>Your receive ID is a key made from your wallet. There is nothing extra to back up.</p>
          <Field label="Label for this receive ID (stays on this device)">
            <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="receive ID 1" />
          </Field>
          <p className="muted small">Nothing to back up per Box. Every Box key comes from your wallet backup.</p>
          <div className="actions">
            <button className="primary" disabled={busy} onClick={issue}>Get a receive ID</button>
          </div>
        </div>
      )}
      <div className="panel">
        <h2>Your receive IDs</h2>
        {!keys ? (
          <p className="muted">Loading…</p>
        ) : keys.length === 0 ? (
          <p className="muted">None yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Label</th>
                <th>Receive ID</th>
                <th>Covered by</th>
                <th>Ledger</th>
                <th>Box</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.keyId}>
                  <td>{k.label}</td>
                  <td className="mono">{k.keyId}</td>
                  <td>{k.origin === "derived" ? <span className="badge ok">wallet backup</span> : <span className="badge">made before this wallet</span>}</td>
                  <td>
                    <StateBadge state={k.ledgerState} />
                  </td>
                  <td className="small">{k.usedBy.length ? k.usedBy.map((b) => short(b)).join(", ") : <span className="muted">-</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="muted small" style={{ marginTop: 8 }}>
          Use a new receive ID for every Box. Never share your wallet password or backup file. A key with a ledger state other than "unused" has signed (or was burned while trying): it can never sign again and is never offered for a Box again.
        </p>
      </div>
    </div>
  );
}
