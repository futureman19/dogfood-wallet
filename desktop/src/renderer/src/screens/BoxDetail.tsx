import { useState } from "react";
import type { BoxAction, BoxDto } from "../../../shared/types";
import { OWNER_ACTIONS } from "../../../shared/types";
import { api, short } from "../api";
import { Back, Title, useNav } from "../App";
import { lookupBoxCover } from "../boxsv-catalogue";
import { ErrorBox, Danger, Info, MoveStatus, OkBox, StateBadge, Warning, useLoad, SWITCH_OFF, CHECK_CHAIN_LABEL, canBroadcast, canCheckChain } from "../ui";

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

import {SendTicket, SentReceipt} from './SendTicket';
export function BoxDetail({ boxId, initialTicket=false }: { boxId: string; initialTicket?: boolean }) {
  const [ticket,setTicket]=useState(initialTicket);
  const [sent,setSent]=useState(false);
  const { go, boxesTick, refreshBoxes, settings } = useNav();
  const { value: box, error, reload } = useLoad(() => api.invoke("boxDetail", { boxId }), [boxId, boxesTick]);
  const [label, setLabel] = useState("");
  const [explainer, setExplainer] = useState<'protection' | 'unavailable' | null>(null);
  const [busy, setBusy] = useState(false);
  const [showStatus, setShowStatus] = useState(false);
  const [certificate, setCertificate] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [chainNote, setChainNote] = useState<string | null>(null);

  if (certificate) return <section className="box-paper">
    <div className="eyebrow">Collection / Certificate</div><h1>Certificate of Authenticity</h1>
    <article className="panel">
      <p>No certificate was supplied for this Box. A verified certificate would identify its issuer, collection, Box number and original transaction. The card points to the Box; selling the card does not sell the Box.</p>
      {box ? (
        <dl className="kv">
          <div><dt>Box</dt><dd>{box.label || `Box ${short(box.boxId)}`}</dd></div>
          <div><dt>Box id</dt><dd className="mono">{box.boxId}</dd></div>
          <div><dt>Seal</dt><dd>{box.state.phase === "SEALED" ? `Seal ${box.state.sealNo} · unbroken` : box.state.phase === "OPENED" ? `Seal ${box.state.sealNo} · broken` : "Not sealed yet"}</dd></div>
        </dl>
      ) : null}
      <div className="actions">
        <button className="primary" onClick={() => go({name:'boxes'})}>Return to collection</button>
        <button onClick={() => setCertificate(false)}>Back to this Box</button>
      </div>
    </article>
  </section>;
  if (error) return <ErrorBox error={error} />;
  if (!box) return <p className="muted">Loading…</p>;

  const pending = box.pending;
  const canExport = pending !== null && (pending.ledgerState === "signed" || pending.ledgerState === "released" || pending.keyId === null);
  const canApply = !!pending?.exportedTo && !pending.watch && !pending.broadcastAt && (pending.keyId === null || pending.ledgerState === "released");
  // the broadcast switch (Settings, off by default); settings are loaded before this screen renders
  const allowBroadcast = settings?.allowBroadcast === true;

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

  // Only the ticket's confirmation submits the archived bytes. No file export is needed.
  const broadcast = () =>
    run(async () => {
      const result = await api.invoke("sendNow", { boxId });
      setTicket(false);
      setSent(result.outcome==='accepted');
      setShowStatus(result.outcome!=='accepted');
      setChainNote(result.note);
    });

  const checkChain = () =>
    run(async () => {
      setChainNote(null);
      await api.invoke("applyAfterConfirmation", { boxId });
    });

  const forget = () => run(() => api.invoke("forgetBox", { boxId }).then(() => go({ name: "boxes" })));

  if (ticket && pending && canBroadcast(pending)) return <SendTicket boxName={box.label || 'Box'} method={pending.action==='claim'?'claim':'move'} feeSats={pending.feeSats} network="BSV testnet" busy={busy} error={actionError} onSend={broadcast} onCancel={()=>{setActionError(null);setTicket(false);}}/>;
  if (sent && pending) return <SentReceipt method={pending.action==='claim'?'claim':'move'} onStatus={()=>{setSent(false);setShowStatus(true);}} onBack={()=>go({name:'boxes'})}/>;
  if (showStatus && pending) return <section className="panel">
    <p className="eyebrow">History / Move status</p><Title>Where is my move?</Title>
    {pending.watch && !pending.watch.terminal && <h2>Waiting for confirmation</h2>}
    <MoveStatus pending={pending} />
    {actionError ? <ErrorBox error={actionError} /> : null}
    {pending.watch && <button disabled={busy || !canCheckChain(pending)} onClick={checkChain}>Check the chain</button>}
    {canApply && <><button disabled={busy} onClick={() => run(() => api.invoke('applyConfirmedMove', { boxId }))}>I sent the signed file with another tool and it confirmed — apply it here</button><p>This records what you say happened. This wallet did not see it on the chain.</p></>}
    {pending.watch && !pending.watch.terminal && <p>Submission is not confirmation. {pending.keyId ? 'Leave the key marked used. Do not sign again.' : 'This purchase does not use an owner signing key.'}</p>}
    {pending.watch && <details><summary>What if I cannot reach the chain?</summary><p>Without a lookup, no ownership or confirmation is checked. Your local records do not change.</p></details>}
    <button onClick={() => setShowStatus(false)}>Back to the Box</button>
  </section>;

  if (explainer && box.state.phase === 'SEALED') return <section className="panel">
    <p className="eyebrow">{explainer === 'protection' ? 'Box / Protection' : 'Action unavailable'}</p>
    <Title>{explainer === 'protection' ? 'What the seal protects' : 'Open the Box before withdrawing'}</Title>
    <p>{explainer === 'protection' ? 'Opening this Box requires its one-time owner key. That protection does not cover issuance, deposit or ordinary payment outputs after withdrawal.' : 'This Box is sealed. Opening permanently breaks the numbered seal. You can leave the Box as it is without paying a fee.'}</p>
    <button onClick={() => setExplainer(null)}>{explainer === 'protection' ? `Back to ${box.label || 'the Box'}` : 'Keep seal intact'}</button>
    {explainer === 'unavailable' && box.official && box.holder === 'self' && box.backupVerified && !pending && !box.lost && box.currentKeyLedgerState === null && <button onClick={() => go({name:'action',boxId,action:'open'})}>Review opening</button>}
  </section>;

  const cover = lookupBoxCover(box.collectionId, box.boxId);

  return (
    <div>
      <Back to={{ name: "boxes" }} />
      <p className="eyebrow">{box.state.price !== '0' ? 'Listed Box' : 'Box record'}</p>
      {box.state.phase==='OPENED'?<><Title>{box.label || 'Box'}</Title><span className="badge">Not checked on the chain</span></>:<Title sub="Not checked on the chain">{box.label || 'Box'}</Title>}
      {cover ? (
        <figure className="box-cover">
          <img className={cover.contain ? "actual-model" : undefined} src={cover.coverUrl} alt={cover.title} />
          <figcaption className="ey">{cover.caption}</figcaption>
        </figure>
      ) : null}
      <div className="actions">
        <button onClick={() => setCertificate(true)}>View certificate</button>
        {cover ? (
          <a className="btn ghost" href={cover.siteUrl} target="_blank" rel="noreferrer">
            See in 3D on boxsv.com
          </a>
        ) : null}
      </div>
      {cover ? <p className="aside">Opens in your browser.</p> : null}
      {box.state.price !== '0' && <p>{box.state.phase === 'SEALED' ? 'Sealed' : 'Opened'} · Listed for {box.state.price} sats. Buying pays the listed seller and moves the Box to your verified receiving key.</p>}
      <div className="row" style={{ marginBottom: 12 }}>
        <span className={`badge ${box.official ? "ok" : "bad"}`}>{box.official ? "official Box" : "NOT official"}</span>
        <span className="badge info">{box.state.phase}</span>
        <span className="badge">seal #{box.state.sealNo}</span>
        <span className="badge">generation {box.state.gen}</span>
        <span className="badge">{BigInt(box.outpoint.satoshis).toLocaleString('en-US')} sats</span>
        {box.state.price !== "0" ? <span className="badge warn">listed for {box.state.price} sats</span> : null}
        {box.holder === "self" ? <span className="badge ok">Key held on this device</span> : null}

        {box.lost ? <span className="badge bad">raced away: lost to this wallet</span> : null}
      </div>

      {box.lost ? (
        <Danger>
          <p className="eyebrow">Problem / Ownership changed</p><h2>Another move spent this Box first</h2>
          <strong>The chain shows this Box was spent by another transaction. It is lost to this wallet.</strong>
          <button onClick={() => go({name:'ledger'})}>Key history</button>
          <p className="small" style={{ margin: "8px 0" }}>
            {box.lost.reason}
          </p>
          <p className="small">
            Spent outpoint <span className="mono">{box.lost.outpoint.txid}:{box.lost.outpoint.vout}</span>, by{" "}
            <span className="mono">{box.lost.spentBy ?? "a transaction the chain did not name"}</span>. The move this wallet signed,{" "}
            <span className="mono">{box.lost.byTxid}</span>, can never confirm, and its key will never sign again. Nothing here plans, signs, sends or applies anything
            for this Box, and nothing is retried. If you hold it at another outpoint, import it again from the transaction that holds it now.
          </p>
          <div className="actions">
            <button className="danger" disabled={busy} onClick={forget}>
              Forget this Box
            </button>
          </div>
          {actionError ? <ErrorBox error={actionError} /> : null}
        </Danger>
      ) : null}
      <section className="panel"><span className="box-seal" aria-hidden="true">◇</span><h2>{({PACKED:"Packed · Not sealed yet",SEALED:`Sealed · Seal #${box.state.sealNo} intact`,OPENED:`Opened · Seal #${box.state.sealNo} permanently broken`})[box.state.phase]}</h2>
        <h3>Inside this Box</h3><p>{BigInt(box.outpoint.satoshis).toLocaleString('en-US')} sats. No item list supplied; a contents fingerprint is not proof that a particular card is inside.</p>
        <p>{box.official?'Matches the official fixture collection':'Does not match the official fixture collection'} · Not a real collectible</p><p>Tier: Quantum-Sealed design · Value inside: {BigInt(box.outpoint.satoshis).toLocaleString('en-US')} sats · {box.state.price === '0' ? 'Not listed' : `Listed for ${box.state.price} sats`}</p>{box.state.phase==='OPENED' && <p>{box.backupVerified?'Current key backup verified on this device.':'No verified backup for the current key on this device.'}</p>}{box.state.phase==='OPENED'?<span className="badge">Certificate and chain history not verified.</span>:<p className="muted small">Certificate and chain history not verified.</p>}
      </section>
      {box.official && box.state.phase === 'SEALED' && <div className="actions"><button onClick={() => setExplainer('unavailable')}>Why can't I withdraw?</button><button onClick={() => setExplainer('protection')}>Understand the protection</button></div>}
      <details className="panel">
        <summary>Technical details</summary>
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
            network {box.network} · {box.collectionId ? short(box.collectionId, 12, 8) : 'Collection not recorded'}
          </dd>
        </dl>
      </details>

      {!box.lost && box.holder === "self" ? (
        <div className="panel">
          <h2>Current key</h2>
          {box.backupVerified ? (
            <OkBox>✓ Current key backup verified on this device.</OkBox>
          ) : (
            <Warning>
              Movement locked. Verify a backup of the current key first.
            </Warning>
          )}
          {box.currentKeyLedgerState ? (
            <Warning>
              This key's ledger state is <StateBadge state={box.currentKeyLedgerState} />. A one-time key signs once: there is no retry and nothing is ever re-signed.
            </Warning>
          ) : null}
          <div className="actions">
            <button disabled={busy} onClick={() => go({ name: "backup", boxId })}>
              {box.backupVerified ? 'Manage backups' : 'Verify current key backup'}
            </button>
            <label className="field" style={{ flex: 1, maxWidth: 360, minWidth: 200, margin: 0 }}>
              <span>Label</span>
              <input type="text" value={label || box.label} onChange={(e) => setLabel(e.target.value)} />
            </label>
            <button disabled={busy || !label || label === box.label} onClick={() => run(() => api.invoke("setBoxLabel", { boxId, label }))}>
              Save label
            </button>
            <button className="danger" disabled={busy} onClick={forget}>
              Forget this Box
            </button>
          </div>
        </div>
      ) : box.lost ? null : (
        <Warning><strong>Imported · ownership not verified</strong><p>The file identifies this Box. This device has no verified backup for the key named in it.</p></Warning>
      )}

      {box.lost ? null : pending ? (
        <div className="panel">
          <h2>Signed move</h2>
          <button onClick={() => setShowStatus(true)}>Where is my move?</button>
          {pending.exportedTo && !pending.watch && <><p className="eyebrow">Handover / Exported</p><h3>Not broadcast</h3><p>Your signed file is saved. Nothing has been submitted.</p></>}
          <MoveStatus pending={pending} />
          <Info>
            <p>Network fee: {pending.feeSats} sats.</p>Transaction <span className="mono">{pending.txid}</span>, {pending.bytes} bytes. Ledger state:{" "}
            <StateBadge state={pending.ledgerState} />. The Box will be <strong>{pending.successor.phase}</strong>, seal #{pending.successor.sealNo}, generation {pending.successor.gen},
            owner <span className="mono">{short(pending.targetKeyId)}</span> once the transaction confirms.
            {pending.keyId ? " The key that signed is used and will never sign again." : ""}
          </Info>
          {pending.exportedTo ? <p className="small">Exported to <span className="mono">{pending.exportedTo}</span></p> : null}
          {chainNote ? <Info>{chainNote}</Info> : null}
          {actionError ? <ErrorBox error={actionError} /> : null}
          <div className="actions">
            <button className="primary" disabled={busy || !canExport} onClick={() => run(() => api.invoke("exportSigned", { boxId }))}>
              {pending.ledgerState === "released" || pending.keyId === null ? (pending.exportedTo ? "Export again (same bytes)" : "Export the signed file") : "Export the signed file"}
            </button>
            {canBroadcast(pending) ? (
              <button className="primary" disabled={busy} onClick={()=>{if (!allowBroadcast) return setActionError(SWITCH_OFF); setActionError(null);setTicket(true);}}>
                {pending.exportedTo ? 'Send this saved move…' : 'Send this move…'}
              </button>
            ) : null}
            {pending.watch ? (
              <button className="primary" disabled={busy || !canCheckChain(pending)} onClick={checkChain}>
                {CHECK_CHAIN_LABEL}
              </button>
            ) : null}

          </div>
          <p className="muted small">
            {pending.watch
              ? "The chain decides from here. This wallet applies the move only when the chain shows it confirmed with the planned successor Box inside, and marks the Box lost if another transaction spent it first. Applying never signs."
              : "Broadcast happens outside this app unless you allow it in Settings (BSV testnet only). Applying only records; it never signs."}
          </p>
        </div>
      ) : box.holder === "self" || (box.official && box.state.price !== '0') ? (
        <div className="panel">
          <h2>Actions</h2>
          {box.currentKeyLedgerState === "quarantined" ? (
            <Warning><h3>This key cannot sign again.</h3>The key was reserved, but its exact signed file is missing. It may already have signed. Treat it as burned.<p>Nothing here proves a broadcast. A backup cannot make this key safe to use again.</p><button onClick={() => go({name:'ledger'})}>Back to key history</button></Warning>
          ) : null}
          <div className="grid">
            {([...(box.holder === 'self' ? OWNER_ACTIONS : []), ...(box.holder !== 'self' && box.state.price !== '0' ? ['claim'] : [])] as BoxAction[]).filter(action => {
              if (action === 'seal') return box.state.phase === 'PACKED';
              if (action === 'open') return box.state.phase === 'SEALED';
              if (action === 'reseal' || action === 'withdraw') return box.state.phase === 'OPENED';
              if (action === 'list') return box.state.phase !== 'PACKED' && box.state.price === '0';
              if (action === 'delist') return box.state.price !== '0';
              return true;
            }).map((action) => (
              <button key={action} data-action={action} disabled={busy || !box.official || box.currentKeyLedgerState !== null} onClick={() => go({ name: "action", boxId, action })}>
                <strong>{({seal:'Plan first seal',transfer:'Plan transfer',open:`Plan opening seal #${box.state.sealNo}`,withdraw:'Review withdrawal',reseal:`Plan seal #${BigInt(box.state.sealNo)+1n}`,addValue:'Add value',list:'List for sale',delist:'Remove listing',claim:'Buy this Box'})[action]}</strong>
                <div className="muted small" style={{ marginTop: 4 }}>
                  {ACTION_HELP[action]}
                </div>
              </button>
            ))}
          </div>
          <p className="muted small" style={{ marginTop: 8 }}>
            Reviewing this move does not sign it or use your key.
          </p>
        </div>
      ) : null}

      {!box.history.length && <section className="panel"><h2>History on this device</h2><p>No applied moves on this device.</p></section>}
      {box.history.length ? (
        <div className="panel">
          <h2>History on this device</h2>
          {box.history.at(-1)?.via === 'chain' && <><p className="eyebrow">Testnet / Confirmed</p><h3>Move applied</h3><p>Confirmed transaction matches the signed plan. The Box record now uses the new key and outpoint.</p></>}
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
                  <td>{h.action}{h.via === 'owner' && <p>Applied on your word · not checked by this wallet</p>}{h.signedHex && <a download={`${h.txid}.hex`} href={`data:text/plain;charset=utf-8,${h.signedHex}`}>Download signed file</a>}</td>
                  <td className="mono">{short(h.txid)}</td>
                  <td className="mono">{short(h.toKeyId)}</td>
                  <td className="small"><time dateTime={h.at}>{new Date(h.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
