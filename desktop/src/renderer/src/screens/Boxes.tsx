import { useState } from "react";
import type { BoxDto } from "../../../shared/types";
import { api, short, errorMessage } from "../api";
import { Back, Title, useNav } from "../App";
import { lookupBoxCover } from "../boxsv-catalogue";
import { parseBoxLocateInput } from "../boxsv-locate";
import { ErrorBox, Field, Info, StateBadge, moveStatus, useLoad } from "../ui";

export function Boxes() {
  const { go, boxesTick } = useNav();
  const [attentionId, inspectAttention] = useState<string|null>(null);
  const { value: boxes, error } = useLoad(() => api.invoke("listBoxes", undefined), [boxesTick]);
  const waiting=boxes?.find(b=>b.boxId===attentionId);
  if(waiting) return <section><p className="eyebrow">Your collection / Needs attention</p><Title>One Box is waiting</Title><article className="panel"><p>{waiting.label || `Box ${short(waiting.boxId)}`} · {waiting.state.phase}. The key of this Box is not in this wallet. It belongs to another wallet, or to no wallet yet. A chain confirmation alone does not grant ownership.</p>{waiting.line?.reason ? <p className="small muted">{waiting.line.reason}</p> : null}<div className="actions"><button className="primary" onClick={()=>go({name:'box',boxId:waiting.boxId})}>Inspect {waiting.label || 'Box'}</button><button onClick={()=>inspectAttention(null)}>Show the collection</button></div></article></section>;

  return (
    <div>
      <p className="eyebrow">{boxes?.length ? 'Your collection / Local records' : 'Your collection'}</p>
      <Title>{boxes?.length === 0 ? 'A place for your first Box.' : 'Your BoxSV collection'}</Title>
      {error ? <ErrorBox error={error} /> : null}
      {!boxes ? (
        <p className="muted">Loading…</p>
      ) : boxes.length === 0 ? (
        <div className="panel">
          <p className="muted small">
            Expecting a Box? Take a receive ID and give it to the sender. Already have the transaction that holds one? Import its file to inspect it here.
          </p>
          <div className="actions">
            <button className="primary" onClick={() => go({ name: "import" })}>
              Import a Box
            </button>
            <button onClick={() => go({ name: "receive" })}>Get a receive ID</button>
            <button onClick={() => go({ name: 'import', chain: true })}>Find by chain ID</button>
          </div>
        </div>
      ) : (
        <>
          <div className="actions" style={{ marginBottom: 12 }}>
            <button className="primary" onClick={() => go({ name: "import" })}>
              Import a Box
            </button>
            <button onClick={() => go({ name: "receive" })}>Get a receive ID</button>
            <button onClick={() => go({ name: 'import', chain: true })}>Find by chain ID</button>
          </div>
          {(["self", "external"] as const).map(holder => <section key={holder}>
            <h2>{holder === "self" ? "In this wallet" : "Needs attention"} · {boxes.filter(box => box.holder === holder).length}</h2>
            {holder==='external' && boxes.filter(b=>b.holder==='external'&&!b.backupVerified).map(b=><button key={b.boxId} onClick={()=>inspectAttention(b.boxId)}>Inspect locked Box: {b.label || short(b.boxId)}</button>)}
          <div className="box-tiles">{boxes.filter(box => box.holder === holder).map((box) => {
            const cover = lookupBoxCover(box.collectionId, box.boxId);
            return (
            <button key={box.boxId} className="card" onClick={() => go({ name: "box", boxId: box.boxId })}>
              {cover ? (
                <span className={cover.plain ? "box-art plain" : "box-art"} aria-hidden="true">
                  <img className={cover.contain ? "actual-model" : undefined} src={cover.thumbUrl} alt="" />
                </span>
              ) : (
                <span className="box-seal" aria-hidden="true">◇ {box.state.sealNo}</span>
              )}
              <div className="row" style={{ marginTop: 6, justifyContent: "space-between" }}>
                <strong>{box.label || `Box ${short(box.boxId)}`}</strong>
                {box.lost ? (
                  <span className="badge bad">Raced away</span>
                ) : box.pending ? (
                  <span className="badge warn">{box.pending.action}: {box.pending.watch ? moveStatus(box.pending).label : "awaiting send"}</span>
                ) : box.holder === "external" ? (
                  <span className="badge warn">Imported · ownership not verified</span>
                ) : (
                  <span className="badge ok">In this wallet</span>
                )}
              </div>
              <div className="muted small" style={{ marginTop: 4 }}>
                {box.state.phase[0] + box.state.phase.slice(1).toLowerCase()} · Seal #{box.state.sealNo} · {BigInt(box.outpoint.satoshis).toLocaleString("en-US")} sats{box.official ? "" : " · Not official"}
              </div>
            </button>
          );})}</div></section>)}
        </>
      )}
    </div>
  );
}

export function ImportBox({chain}: {chain?: boolean}) {
  const { go, refreshBoxes } = useNav();
  const [ref, setRef] = useState("");
  const [parentTxHex, setParentTxHex] = useState("");
  const [vout, setVout] = useState("0");
  const [label, setLabel] = useState("");
  const [hexError, setHexError] = useState<unknown>(null);
  const [chainError, setChainError] = useState<unknown>(null);
  const [review, setReview] = useState<BoxDto | null>(null);
  const [busy, setBusy] = useState(false);

  const pick = async () => {
    try {
      const picked = await api.invoke("pickOpenPath", { title: "The transaction that holds the Box output", filters: [{ name: "Transaction (hex)", extensions: ["hex", "txt", "json"] }] });
      if (!picked) return;
      const { text } = await api.invoke("readTextFile", { path: picked.path });
      setParentTxHex(text.trim());
      setHexError(null);
    } catch (e) {
      setHexError(e);
    }
  };

  const arrive = (box: BoxDto) => {
    refreshBoxes();
    go({ name: "box", boxId: box.boxId });
  };

  // One read-only lookup by transaction id: the chain is asked for that transaction and nothing else.
  const submitChain = async () => {
    const parsed = parseBoxLocateInput(ref);
    if (!parsed) {
      setChainError(new Error("This ID is incomplete. Paste a 64-character transaction ID (or txid:output). Ask the sender for the full ID."));
      return;
    }
    setBusy(true);
    setChainError(null);
    try {
      const req = { txid: parsed.txid, vout: parsed.vout, label: label || undefined };
      if (review) arrive(await api.invoke("importBoxFromChain", req));
      else setReview(await api.invoke("previewBoxFromChain", req));
    } catch (e) {
      setChainError(e);
    } finally {
      setBusy(false);
    }
  };

  if (review) {
    const reviewCover = lookupBoxCover(review.collectionId, review.boxId);
    return <section className="box-paper">
      <div className="eyebrow">Import / Review</div><h1>Add {label.trim() || reviewCover?.title || 'this Box'}?</h1>
      {reviewCover ? (
        <figure className="box-cover">
          <img className={reviewCover.contain ? "actual-model" : undefined} src={reviewCover.coverUrl} alt={reviewCover.title} />
          <figcaption className="ey">{reviewCover.caption}</figcaption>
        </figure>
      ) : null}
      <article className="panel move-ticket">
        <p>{review.official ? 'Official fixture collection · ' : ''}{review.state.phase[0] + review.state.phase.slice(1).toLowerCase()} · {BigInt(review.outpoint.satoshis).toLocaleString('en-US')} sats. Add this record to your device. This does not give you its key.</p>
        <dl className="kv">
          <div><dt>Box id</dt><dd className="mono">{review.boxId}</dd></div>
          <div><dt>Seal</dt><dd>{review.state.phase === "SEALED" ? `Seal ${review.state.sealNo} · unbroken` : review.state.phase === "OPENED" ? `Seal ${review.state.sealNo} · broken` : "Not sealed yet"}</dd></div>
        </dl>
        <div className="actions"><button className="primary" disabled={busy} onClick={submitChain}>Add to my collection</button>
          <button disabled={busy} onClick={() => {setReview(null);setChainError(null)}}>Back to lookup</button></div>
        {chainError ? <ErrorBox error={chainError}/> : null}
      </article>
    </section>;
  }

  const submit = async () => {
    setBusy(true);
    setHexError(null);
    try {
      arrive(await api.invoke("importBox", { parentTxHex, vout: Number(vout), label: label || undefined }));
    } catch (e) {
      setHexError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Back to={{ name: "boxes" }} />
      <p className="eyebrow">{chain?'Import / Chain lookup':'Your collection / Import'}</p>
      {chain ? <Title sub="Paste the full ID, including the number after the colon. Looking it up does not transfer ownership.">Find a Box by its chain ID</Title> : <Title sub="Use the transaction file that holds the Box. This wallet checks its script against the fixture collection; it does not look up ownership online.">Check a Box file</Title>}
      <label className="field">
        <span>Name on this device</span>
        <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} />
      </label>
      {!chain && <div className="panel">
        <h2>From a transaction you supply</h2>
        <p className="muted small">Paste the transaction that holds the Box output, or choose a file: a block explorer export or another wallet. No chain is involved this way.</p>
        <Field label="Transaction that holds the Box output (hex)">
          <textarea rows={5} value={parentTxHex} onChange={(e) => setParentTxHex(e.target.value)} placeholder="02000000…" />
        </Field>
        <button onClick={pick}>Choose a file…</button>
        <div className="row">
          <label className="field" style={{ width: 160 }}>
            <span>Box output number</span>
            <input type="number" min={0} value={vout} onChange={(e) => setVout(e.target.value)} />
          </label>
        </div>
        {hexError && /not a QPS2 lock script|not an official Box of the pinned collection|this wallet recognises network/.test(errorMessage(hexError)) ? <section role="alert"><h2>Not part of this collection</h2><p>This file does not match the official fixture template. No Box was added. Ask the sender for the correct transaction.</p></section> : null}
        {hexError ? <ErrorBox error={hexError} /> : null}
        <div className="actions">
          <button className="primary" disabled={busy || !parentTxHex.trim()} onClick={submit}>
            Check and import
          </button>
        </div>
      </div>}
      <div className="panel">
        <h2>{chain?'Chain ID from the sender':'Or look it up on the chain'}</h2>
        <Info>
          Only if you want this: it asks WhatsOnChain (BSV <strong>test</strong> network) for that one transaction, and nothing else. It is a read - nothing is sent for the Box, and
          nothing is asked again unless you ask.
        </Info>
        <Field label="Transaction id : output index (txid:vout)">
          <input autoFocus={chain} type="text" className="mono" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="0000…0000:0" />
        </Field>
        {chainError ? <ErrorBox error={chainError} /> : null}
        <div className="actions">
          <button disabled={busy || !ref.trim()} onClick={submitChain}>
            Look up this Box
          </button>
        </div>
      </div>
    </div>
  );
}
