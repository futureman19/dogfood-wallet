import { useState } from "react";
import type { BoxDto } from "../../../shared/types";
import { api, short } from "../api";
import { Back, Title, useNav } from "../App";
import { ErrorBox, Field, StateBadge, useLoad, Warning } from "../ui";

export function Boxes() {
  const { go, boxesTick } = useNav();
  const { value: boxes, error } = useLoad(() => api.invoke("listBoxes", undefined), [boxesTick]);

  return (
    <div>
      <p className="eyebrow">Collection</p>
      <Title sub="See which Boxes have a verified key on this device.">Your Boxes</Title>
      {error ? <ErrorBox error={error} /> : null}
      {!boxes ? (
        <p className="muted">Loading…</p>
      ) : boxes.length === 0 ? (
        <div className="panel">
          <p>No Boxes yet.</p>
          <p className="muted small">
            Import a Box from the transaction that holds it (an explorer export or your other wallet), or create a receive key first so a seller can send a Box to you.
          </p>
          <div className="actions">
            <button className="primary" onClick={() => go({ name: "import" })}>
              Import a Box
            </button>
            <button onClick={() => go({ name: "receive" })}>Create a receive key</button>
          </div>
        </div>
      ) : (
        <>
          <div className="actions" style={{ marginBottom: 12 }}>
            <button className="primary" onClick={() => go({ name: "import" })}>
              Import a Box
            </button>
            <button onClick={() => go({ name: "receive" })}>Create a receive key</button>
          </div>
          {(["self", "external"] as const).map(holder => <section key={holder}>
            <h2>{holder === "self" ? "Key held on this device" : "Needs attention"} · {boxes.filter(box => box.holder === holder).length}</h2>
          {boxes.filter(box => box.holder === holder).map((box) => (
            <button key={box.boxId} className="card" onClick={() => go({ name: "box", boxId: box.boxId })}>
              <div className="row">
                <strong>{box.label || `Box ${short(box.boxId)}`}</strong>
                <span className={`badge ${box.official ? "ok" : "bad"}`}>{box.official ? "official" : "NOT official"}</span>
                <span className="badge info">{box.state.phase}</span>
                {box.holder === "external" ? <span className="badge warn">Imported · ownership not verified</span> : null}
                <span className="grow" />
                <span className="muted small">{box.outpoint.satoshis} sats</span>
              </div>
              <div className="muted small mono" style={{ marginTop: 4 }}>
                Seal #{box.state.sealNo} · Not checked on the chain
              </div>
              <div className="row" style={{ marginTop: 6 }}>
                {box.holder === "self" ? (
                  box.currentKeyLedgerState ? (
                    <span className="badge info">current key: signed once, never again</span>
                  ) : box.backupVerified ? (
                    <span className="badge ok">current key: backup verified</span>
                  ) : (
                    <span className="badge bad">current key: NO verified backup - cannot move</span>
                  )
                ) : null}
                {box.currentKeyLedgerState ? <StateBadge state={box.currentKeyLedgerState} /> : null}
                {box.pending ? (
                  <span className="badge warn">
                    {box.pending.action}: {box.pending.ledgerState === "released" ? "exported, awaiting broadcast + confirm" : "signed, not exported yet"}
                  </span>
                ) : null}
              </div>
            </button>
          ))}</section>)}
        </>
      )}
    </div>
  );
}

export function ImportBox() {
  const { go, refreshBoxes } = useNav();
  const [parentTxHex, setParentTxHex] = useState("");
  const [vout, setVout] = useState("0");
  const [label, setLabel] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const pick = async () => {
    try {
      const picked = await api.invoke("pickOpenPath", { title: "The transaction that holds the Box output", filters: [{ name: "Transaction (hex)", extensions: ["hex", "txt", "json"] }] });
      if (!picked) return;
      const { text } = await api.invoke("readTextFile", { path: picked.path });
      setParentTxHex(text.trim());
      setError(null);
    } catch (e) {
      setError(e);
    }
  };

  const submit = async () => {
    setBusy(true);
    try {
      const box = await api.invoke("importBox", { parentTxHex, vout: Number(vout), label: label || undefined });
      refreshBoxes();
      go({ name: "box", boxId: box.boxId });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Back to={{ name: "boxes" }} />
      <Title sub="The script is parsed and must be an official Box of the pinned collection. A tampered or foreign script is refused.">Import a Box</Title>
      <Warning>This app has no chain reader. You supply the transaction that holds the Box output (hex) yourself, from a block explorer export or another wallet.</Warning>
      <div className="panel">
        <Field label="Transaction that holds the Box output (hex)">
          <textarea rows={5} value={parentTxHex} onChange={(e) => setParentTxHex(e.target.value)} placeholder="02000000…" />
        </Field>
        <button onClick={pick}>Choose a file…</button>
        <div className="row">
          <label className="field" style={{ width: 160 }}>
            <span>Output index (vout)</span>
            <input type="number" min={0} value={vout} onChange={(e) => setVout(e.target.value)} />
          </label>
          <label className="field" style={{ flex: 1 }}>
            <span>Label (optional, stays on this device)</span>
            <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
        </div>
        {error ? <ErrorBox error={error} /> : null}
        <div className="actions">
          <button className="primary" disabled={busy || !parentTxHex.trim()} onClick={submit}>
            Check and import
          </button>
        </div>
      </div>
    </div>
  );
}
