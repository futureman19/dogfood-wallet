import { useMemo, useState } from "react";
import type { BoxAction, BoxDto, PlanDto, SignedDto, ExportedDto } from "../../../shared/types";
import { api, isHex } from "../api";
import { Back, Title, useNav } from "../App";
import { Danger, ErrorBox, Field, Info, MoveStatus, OkBox, Warning, useLoad, SWITCH_OFF, CHECK_CHAIN_LABEL, canBroadcast, canCheckChain } from "../ui";

// A Box move, quoted and paid by the wallet (wallet mode; owner decision D20). The wallet derives
// the key that signs and the key that comes next; nothing is chosen here for a move that keeps the
// Box. The network fee is paid from the wallet's own confirmed BSV under the service's fee policy:
// there is no field for a pasted fee, a funding transaction or a private key. The quote is shown
// before anything is signed, and the chain is checked before every owner signature.

const ACTION_TITLE: Record<BoxAction, string> = {
  seal: "Seal",
  transfer: "Transfer",
  open: "Open",
  withdraw: "Withdraw sats",
  reseal: "Reseal",
  addValue: "Add sats to the Box",
  list: "List for sale",
  delist: "Delist",
  claim: "Buy",
};

/** The moves that put the Box on a receive ID the owner names (transfer, claim); every other move takes the next key of the Box's line. */
const PICKS_TARGET = (action: BoxAction): boolean => action === "transfer" || action === "claim";

/** The design's key sentence, on owner moves only and never on buy (FIDELITY.md, "BoxSV in the whole wallet"). */
const KEY_SENTENCE = "This move is signed with a one-time key that will never sign again. The next key is already in your wallet backup.";

export function ActionFlow({ boxId, action }: { boxId: string; action: BoxAction }) {
  const { go, refreshBoxes, settings } = useNav();
  const { value: box, error, reload } = useLoad(() => api.invoke("boxDetail", { boxId }), [boxId]);
  const { value: keys } = useLoad(() => api.invoke("listKeys", undefined), [boxId]);
  const allowBroadcast = settings?.allowBroadcast === true;
  const [step, setStep] = useState(0);
  const [targetKeyId, setTargetKeyId] = useState("");
  const [external, setExternal] = useState(action === 'transfer');
  const [externalKeyId, setExternalKeyId] = useState("");
  const [acknowledge, setAcknowledge] = useState(false);
  const [manifestHash, setManifestHash] = useState("");
  const [amount, setAmount] = useState("");
  const [payHash160, setPayHash160] = useState("");
  const [approved, setApproved] = useState(false);
  const [plan, setPlan] = useState<PlanDto | null>(null);
  const [signed, setSigned] = useState<SignedDto | null>(null);
  const [exported, setExported] = useState<ExportedDto | null>(null);
  const [chainNote, setChainNote] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  // a Box may be put only on a receive ID the wallet issued (derived from its seed) whose key has not signed and holds no Box yet: a key line holds one Box
  const receiveIds = useMemo(() => (keys ?? []).filter((k) => k.origin === "derived" && k.ledgerState === null && k.usedBy.length === 0), [keys]);

  const doPlan = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const target = PICKS_TARGET(action) ? (external ? externalKeyId.trim().toLowerCase() : targetKeyId) : undefined;
      const result = await api.invoke("planAction", {
        boxId,
        action,
        targetKeyId: target,
        manifestHash: manifestHash.trim().toLowerCase() || undefined,
        amount: amount.trim() || undefined,
        payHash160: payHash160.trim().toLowerCase() || undefined,
        acknowledgeExternalTarget: external ? acknowledge : undefined,
      });
      setPlan(result);
      setApproved(false);
      setStep(1);
    } catch (e) {
      setRefusal(e);
    } finally {
      setBusy(false);
    }
  };

  const doSign = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const result = await api.invoke("signAction", { planId: plan!.planId });
      setSigned(result);
      setStep(2);
      refreshBoxes();
      reload();
    } catch (e) {
      setRefusal(e);
    } finally {
      setBusy(false);
    }
  };

  const doExport = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      setExported(await api.invoke("exportSigned", { boxId }));
      refreshBoxes();
      reload();
    } catch (e) {
      setRefusal(e);
    } finally {
      setBusy(false);
    }
  };

  const doBroadcast = () => {
    if (!allowBroadcast) return setRefusal(SWITCH_OFF);
    go({name:'box',boxId,ticket:true});
  };

  // One watch step. When it applied the move, the Box screen shows the new outpoint and key.
  const doCheckChain = async () => {
    setBusy(true);
    setRefusal(null);
    setChainNote(null);
    try {
      await api.invoke("applyAfterConfirmation", { boxId });
      refreshBoxes();
      const after = await api.invoke("boxDetail", { boxId });
      if (!after.pending) go({ name: "box", boxId });
      else reload();
    } catch (e) {
      setRefusal(e);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <ErrorBox error={error} />;
  if (!box) return <p className="muted">Loading…</p>;

  const name = box.label || 'Box';
  const quantity = /^\d{1,20}$/.test(amount.trim()) ? BigInt(amount.trim()) : null;
  const value = BigInt(box.outpoint.satoshis);
  const shortFlow = ['withdraw','addValue','list','delist','claim'].includes(action);
  const ownerMove = action !== 'claim';
  const moveTitle = action === 'withdraw' || action === 'addValue' ? `${action === 'withdraw' ? 'Withdraw' : 'Add'} ${quantity ?? ''} sats`.replace('  ', ' ')
    : action === 'list' ? `List ${name}` : action === 'delist' ? `Remove ${name} listing`
    : action === 'transfer' && !external ? 'Transfer to my own key' : `${ACTION_TITLE[action]} ${name}`;
  const outcome = {
    seal: '', claim: `${box.state.price} sats to the listed seller. The Box keeps its value and moves to your verified key. No seller signature.`,
    transfer: external ? 'Next holder: external recipient. Compare the recipient’s public ID separately. Your wallet cannot prove their backup.' : `Next holder: unused local receiving key with a verified backup. The Box stays under your control.${box.state.phase === 'SEALED' ? ` Seal #${box.state.sealNo} stays intact.` : ''}`,
    open: `Seal #${box.state.sealNo} will be broken permanently if confirmed. Opening does not withdraw the value.`,
    reseal: `New seal #${BigInt(box.state.sealNo) + 1n} records the remaining contents. Seal #${box.state.sealNo} stays broken in the history.`,
    withdraw: quantity !== null && quantity > 0n && quantity < value ? `${quantity} sats to ${payHash160.trim() || 'your exit address'}; ${value - quantity} stay in the Box. Exit value is no longer protected.` : 'Choose how many sats to withdraw. Exit value is no longer protected.',
    addValue: quantity !== null && quantity > 0n ? `This wallet supplies ${quantity} sats plus the fee. The Box goes from ${value} to ${value + quantity} sats.` : 'This wallet supplies the added sats plus the fee.',
    list: `${quantity !== null ? `Asking price: ${quantity} sats. ` : ''}${payHash160.trim() ? `Seller payout: ${payHash160.trim()}. ` : ''}Listing does not itself sell the Box.`,
    delist: 'If confirmed first, the Box will no longer be available to claim at its listed price.',
  }[action];
  const canPlan = PICKS_TARGET(action)
    ? (external ? acknowledge && isHex(externalKeyId.trim().toLowerCase(), 32) : targetKeyId !== "")
    : true;
  return (
    <div>
      {shortFlow && step === 0 ? <button onClick={() => go({name:'box', boxId})}>Cancel</button> : <Back to={{ name: "box", boxId }} label="Back to the Box" />}
      <p className="eyebrow">Move / {exported ? '4 · Exported' : ['1 · Prepare','2 · Review','3 · Archived'][step]}</p>
      <Title>{step < 2 ? `${moveTitle}${step === 1 ? '?' : ''}` : exported ? box.pending?.watch || chainNote ? 'File saved.' : 'File saved. Not broadcast.' : 'Signed. Send it now?'}</Title>
      {step < 2 && outcome && <p>{outcome}</p>}

      {step === 0 ? (
        <div className="panel">
          <h2>Next holder</h2>
          <p>Reviewing this move does not sign it or use your key.</p>
          {action === "transfer" ? (
            <label className="check">
              <input type="checkbox" checked={!external} onChange={(e) => {setExternal(!e.target.checked); setAcknowledge(false);}} />
              <span>Transfer to my own verified key</span>
            </label>
          ) : null}
          {PICKS_TARGET(action) ? (
            external ? (
              <>
                <Field label="The recipient's key ID (64 hex characters)">
                  <input type="text" value={externalKeyId} onChange={(e) => setExternalKeyId(e.target.value)} />
                </Field>
                <label className="check">
                  <input type="checkbox" checked={acknowledge} onChange={(e) => setAcknowledge(e.target.checked)} />
                  <span>The holder of that key has their own verified backup. Lost key = Box locked forever; there is no reset.</span>
                </label>
              </>
            ) : (
              <Field label="One of your receive IDs">
                <select value={targetKeyId} onChange={(e) => setTargetKeyId(e.target.value)}>
                  <option value="">- choose -</option>
                  {receiveIds.map((k) => (
                    <option key={k.keyId} value={k.keyId}>
                      {k.label} · {k.keyId.slice(0, 12)}…
                    </option>
                  ))}
                </select>
              </Field>
            )
          ) : null}
          {PICKS_TARGET(action) && !external && receiveIds.length === 0 ? (
            <Warning>
              No unused receive ID. Take a new one first: <button className="link" onClick={() => go({ name: "receive" })}>Get a receive ID</button>. Use a new receive ID for every Box.
            </Warning>
          ) : null}

          {(action === "seal" || action === "reseal") ? (
            <Field label="Manifest hash: SHA-256 of the canonical content manifest of the seal being created (64 hex)">
              <input type="text" value={manifestHash} onChange={(e) => setManifestHash(e.target.value)} />
            </Field>
          ) : null}
          {(action === "withdraw" || action === "addValue" || action === "list") ? (
            <Field label={action === "withdraw" ? "Sats to withdraw (1 … V − 1)" : action === "addValue" ? "Sats to add (≥ 1)" : "Price in sats (≥ 1)"}>
              <input type="text" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
          ) : null}
          {(action === "withdraw" || action === "list") ? (
            <Field label={action === "withdraw" ? "Exit address hash160 (40 hex)" : "Your payout address hash160 (40 hex)"}>
              <input type="text" value={payHash160} onChange={(e) => setPayHash160(e.target.value)} />
            </Field>
          ) : null}

          {ownerMove && <p className="muted small">{KEY_SENTENCE}</p>}
          <p className="muted small">In this wallet the network fee is paid from the wallet’s own BSV, never from the Box. The quote is on the review; nothing is signed above the wallet's fee cap.</p>
          {refusal ? <ErrorBox error={refusal} /> : null}
          <div className="actions">
            <button className="primary" disabled={busy || !canPlan} onClick={doPlan}>
              {shortFlow ? 'Review fee and outcome' : 'Review fee and plan'}
            </button>
          </div>
        </div>
      ) : null}

      {step === 1 && plan ? (
        <div className="panel move-ticket">
          <p>Next holder: <code>{PICKS_TARGET(action) ? (external ? externalKeyId : targetKeyId) : plan.targetKeyId}</code></p>
          {manifestHash && <p>Manifest commitment: <code>{manifestHash}</code></p>}
          {amount && <p>{ACTION_TITLE[action]}: {amount} sats</p>}
          {payHash160 && <p>Payment destination: <code>{payHash160}</code></p>}
          <p>Network fee: {plan.quote.feeSats} sats.</p>
          <p className="muted small">The network fee also comes from this wallet.</p>
          {ownerMove && <p>Signing uses the current key once. It cannot sign again, even if you never broadcast.</p>}
          {plan.blockers.length ? <Danger>{plan.blockers.map((b) => <p key={b}>{b}</p>)}</Danger> : null}
          {refusal ? <ErrorBox error={refusal} /> : null}
          <label className="check">
            <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
            <span>
              I approve this move.
            </span>
          </label>
          <div className="actions">
            <button disabled={busy} onClick={() => setStep(0)}>
              {shortFlow ? 'Back to preparation' : 'Edit plan'}
            </button>
            <button className="primary" disabled={busy || !approved || !plan.canSign} onClick={doSign}>
              {action === 'claim' ? 'Approve this plan and sign' : 'Approve this plan and sign once'}
            </button>
          </div>
        </div>
      ) : null}

      {step === 2 && signed && !exported ? (
        <div className="panel">
          <OkBox>
            {name} · Exact signed bytes are archived. Nothing has been sent yet. Send it from here, or save the file and send it another way.
          </OkBox>
          <dl className="kv">
            <dt>Transaction</dt>
            <dd className="mono">{signed.txid}</dd>
            <dt>Size / fee</dt>
            <dd>
              {signed.bytes} bytes · {signed.feeSats} sats
            </dd>
            <dt>Signing key</dt>
            <dd className="mono">{signed.lamport?.keyId ?? "none (claim)"}</dd>
            <dt>Ledger state</dt>
            <dd>{signed.ledgerState ?? "no owner key involved"}</dd>
          </dl>
          {refusal ? <ErrorBox error={refusal} /> : null}
          <div className="actions">
            {canBroadcast(box.pending) && <button className="primary" disabled={busy} onClick={doBroadcast}>Send this move…</button>}
            <button disabled={busy} onClick={doExport}>
              Save the file instead
            </button>
          </div>

        </div>
      ) : null}

      {step === 2 && exported ? (
        <div className="panel">
          <OkBox>
            {name} · The exported bytes matched the archive. {box.pending?.watch ? 'Use the check to follow the move until this wallet applies it.' : 'Send it from here, or with a separate tool. The move is recorded here once the network confirms it.'}
          </OkBox>
          <p className="small muted">Written to <span className="mono">{exported.path}</span></p>
          {box.pending ? <MoveStatus pending={box.pending} /> : null}
          {chainNote ? <Info>{chainNote}</Info> : null}
          {refusal ? <ErrorBox error={refusal} /> : null}
          <div className="actions">
            {canBroadcast(box.pending) ? (
              <button className="primary" disabled={busy} onClick={doBroadcast}>
                Send this saved move…
              </button>
            ) : null}
            {box.pending && canCheckChain(box.pending) ? (
              <button className="primary" disabled={busy} onClick={doCheckChain}>
                {CHECK_CHAIN_LABEL}
              </button>
            ) : null}
            <button onClick={() => go({name:'ledger'})}>View key history</button><button onClick={() => go({name:'boxes'})}>Back to BoxSV</button>
            <button disabled={busy} onClick={() => go({ name: "box", boxId })}>View move status</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
