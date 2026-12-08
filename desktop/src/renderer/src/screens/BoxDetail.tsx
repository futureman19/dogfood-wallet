import { useState } from "react";
import type { BoxAction, BoxDto } from "../../../shared/types";
import { OWNER_ACTIONS } from "../../../shared/types";
import { api, short } from "../api";
import { Back, Title, useNav } from "../App";
import { ErrorBox, Info, OkBox, StateBadge, Warning, useLoad } from "../ui";

const ACTION_HELP: Record<BoxAction, string> = {
  seal: "PACKED to SEALED: seal #1 with a manifest hash. Irreversible without opening.",
  transfer: "Moves the Box to another key. To a key of yours, or to a buyer's key.",
  open: "SEALED to OPENED: breaks the seal publicly and irreversibly.",
  withdraw: "OPENED only: takes sats out to an exit address. Keeps 1 sat in the Box.",
  reseal: "OPENED to SEALED: seal #n+1 with a new manifest hash.",
  addValue: "Any phase: adds sats to the Box from the fee input.",
  list: "SEALED or OPENED: sets a price and your payout address.",
  delist: "SEALED or OPENED: removes the listing.",
  claim: "No owner signature: you pay the price inside the transaction and the Box becomes yours.",
};

export function BoxDetail({ boxId }: { boxId: string }) {
  const { go, boxesTick, refreshBoxes } = useNav();
  const { value: box, error, reload } = useLoad(() => api.invoke("boxDetail", { boxId }), [boxId, boxesTick]);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  if (error) return <ErrorBox error={error} />;
  if (!box) return <p className="muted">Loading…</p>;

  const pending = box.pending;
  const canExport = pending !== null && (pending.ledgerState === "signed" || pending.ledgerState === "released" || pending.keyId === null);
  const canApply = pending !== null && (pending.keyId === null || pending.ledgerState === "released");

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      refreshBoxes();
      reload();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Back to={{ name: "boxes" }} />
      <p className="eyebrow">Box details</p>
      <Title sub="Not checked on the chain">{box.label || `Box ${short(box.boxId)}`}</Title>
      <div className="row" style={{ marginBottom: 12 }}>
        <span className={`badge ${box.official ? "ok" : "bad"}`}>{box.official ? "official Box" : "NOT official"}</span>
        <span className="badge info">{box.state.phase}</span>
        <span className="badge">seal #{box.state.sealNo}</span>
        <span className="badge">generation {box.state.gen}</span>
        <span className="badge">{box.outpoint.satoshis} sats</span>
        {box.state.price !== "0" ? <span className="badge warn">listed for {box.state.price} sats</span> : null}
        {box.holder === "self" ? <span className="badge ok">Key held on this device</span> : null}
      </div>
      <section className="panel"><h2>{({PACKED:"Packed · not yet sealed",SEALED:"Sealed · contents recorded",OPENED:"Opened · seal broken"})[box.state.phase]}</h2>
        <p>{box.state.phase === "PACKED" ? "No contents have been recorded yet." : "The file records a fingerprint of the contents, not a list of what is inside."}</p>
        <p className="muted small">Collection script recognised. Certificate and chain history not verified.</p>
      </section>
      <details className="panel">
        <summary>Technical details from the file</summary>
        <dl className="kv">
          <dt>Box ID</dt><dd className="mono">{box.boxId}</dd>
          <dt>Outpoint</dt>
          <dd className="mono">{box.outpoint.txid}:{box.outpoint.vout}</dd>
          <dt>Owner key (current)</dt>
          <dd className="mono">{box.state.owner}</dd>
          <dt>Content manifest hash</dt>
          <dd className="mono">{box.state.contentRef}</dd>
          <dt>Seller payout hash160</dt>
          <dd className="mono">{box.state.sellerHash}</dd>
          <dt>Collection</dt>
          <dd className="mono">
            network {box.network} · {short(box.collectionId, 12, 8)}
          </dd>
        </dl>
      </details>

      {box.holder === "self" ? (
        <div className="panel">
          <h2>Current key</h2>
          {box.backupVerified ? (
            <OkBox>Backup verified: this key's backup was restored and matched the key in the Box file.</OkBox>
          ) : (
            <Warning>
              No verified backup of the current key. <strong>The Box cannot be moved until you back this key up</strong> (one flow: the files are written and the restore is
              proven before anything counts as verified).
            </Warning>
          )}
          {box.currentKeyLedgerState ? (
            <Warning>
              This key's ledger state is <StateBadge state={box.currentKeyLedgerState} />. A one-time key signs once: there is no retry and nothing is ever re-signed.
            </Warning>
          ) : null}
          <div className="actions">
            <button disabled={busy} onClick={() => go({ name: "backup", boxId })}>
              Back up the current key (with restore check)
            </button>
            <label className="field" style={{ flex: 1, maxWidth: 360, minWidth: 200, margin: 0 }}>
              <span>Label</span>
              <input type="text" value={label || box.label} onChange={(e) => setLabel(e.target.value)} />
            </label>
            <button disabled={busy || !label || label === box.label} onClick={() => run(() => api.invoke("setBoxLabel", { boxId, label }))}>
              Save label
            </button>
            <button className="danger" disabled={busy} onClick={() => run(() => api.invoke("forgetBox", { boxId }).then(() => go({ name: "boxes" })))}>
              Forget this Box
            </button>
          </div>
        </div>
      ) : (
        <Warning><strong>Imported · ownership not verified</strong><p>The file identifies this Box. This device has no verified backup for the key named in it.</p></Warning>
      )}

      {pending ? (
        <div className="panel">
          <h2>Signed move: {pending.action}</h2>
          <Info>
            <strong>Signed, not broadcast.</strong> Transaction <span className="mono">{pending.txid}</span>, {pending.bytes} bytes, fee {pending.feeSats} sats. Ledger state:{" "}
            <StateBadge state={pending.ledgerState} />. The Box will be <strong>{pending.successor.phase}</strong>, seal #{pending.successor.sealNo}, generation {pending.successor.gen},
            owner <span className="mono">{short(pending.targetKeyId)}</span> once the transaction confirms.
            {pending.keyId ? " The key that signed is used and will never sign again." : ""}
          </Info>
          {pending.exportedTo ? <p className="small">Exported to <span className="mono">{pending.exportedTo}</span></p> : null}
          {actionError ? <ErrorBox error={actionError} /> : null}
          <div className="actions">
            <button className="primary" disabled={busy || !canExport} onClick={() => run(() => api.invoke("exportSigned", { boxId }))}>
              {pending.ledgerState === "released" || pending.keyId === null ? (pending.exportedTo ? "Export again (same bytes)" : "Export the signed file") : "Export the signed file"}
            </button>
            <button disabled={busy || !canApply} onClick={() => run(() => api.invoke("applyConfirmedMove", { boxId }))}>
              I broadcast it outside this app and it confirmed - apply
            </button>
          </div>
          <p className="muted small">Broadcast happens outside this app (a later, owner-approved step). Applying only records what the chain already decided; it never signs.</p>
        </div>
      ) : box.holder === "self" ? (
        <div className="panel">
          <h2>Actions</h2>
          {box.currentKeyLedgerState === "quarantined" ? (
            <Warning>The current key is quarantined (burned). No action can be planned with it, and this app offers no retry. See the Ledger screen.</Warning>
          ) : null}
          <div className="grid">
            {([...OWNER_ACTIONS, "claim"] as BoxAction[]).map((action) => (
              <button key={action} data-action={action} disabled={busy || !box.official || box.currentKeyLedgerState !== null} onClick={() => go({ name: "action", boxId, action })}>
                <strong>{action}</strong>
                <div className="muted small" style={{ marginTop: 4 }}>
                  {ACTION_HELP[action]}
                </div>
              </button>
            ))}
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            Every action rotates the key. Planning shows the fee quote and signs nothing; signing needs the current key's backup password (or shares) and a fee input you supply.
          </p>
        </div>
      ) : null}

      {box.history.length ? (
        <div className="panel">
          <h2>History on this device</h2>
          <table>
            <thead>
              <tr>
                <th>Action</th>
                <th>Transaction</th>
                <th>To key</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {box.history.map((h) => (
                <tr key={h.txid}>
                  <td>{h.action}</td>
                  <td className="mono">{short(h.txid)}</td>
                  <td className="mono">{short(h.toKeyId)}</td>
                  <td className="small">{h.at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
