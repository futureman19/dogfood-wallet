import { useMemo, useState } from "react";
import type { BoxAction, BoxDto, FeeInputRequest, KeyDto, PlanDto, SignedDto, ExportedDto } from "../../../shared/types";
import { api, errorMessage, errorCode, isHex } from "../api";
import { Back, Title, useNav } from "../App";
import { Danger, ErrorBox, Field, Info, MoveStatus, OkBox, SIGNED_NOT_BROADCAST, Steps, Warning, useLoad, BROADCAST_LABEL, CHECK_CHAIN_LABEL, canBroadcast, canCheckChain } from "../ui";

const ACTION_TITLE: Record<BoxAction, string> = {
  seal: "Seal",
  transfer: "Transfer",
  open: "Open (break the seal)",
  withdraw: "Withdraw sats",
  reseal: "Reseal",
  addValue: "Add sats to the Box",
  list: "List for sale",
  delist: "Delist",
  claim: "Claim (buy the listed Box)",
};

export function ActionFlow({ boxId, action }: { boxId: string; action: BoxAction }) {
  const { go, refreshBoxes, settings } = useNav();
  const { value: box, error, reload } = useLoad(() => api.invoke("boxDetail", { boxId }), [boxId]);
  const { value: keys } = useLoad(() => api.invoke("listKeys", undefined), [boxId]);
  const allowBroadcast = settings?.allowBroadcast === true;
  const [step, setStep] = useState(0);
  const [targetKeyId, setTargetKeyId] = useState("");
  const [external, setExternal] = useState(false);
  const [externalKeyId, setExternalKeyId] = useState("");
  const [acknowledge, setAcknowledge] = useState(false);
  const [manifestHash, setManifestHash] = useState("");
  const [amount, setAmount] = useState("");
  const [payHash160, setPayHash160] = useState("");
  const [rateSats, setRateSats] = useState("1");
  // the core's reference quote: 1 sat per 200 bytes. A Lamport signature makes a move ~100 kB, so
  // a per-byte rate would price every move out of reach of a normal fee input.
  const [rateBytes, setRateBytes] = useState("200");
  const [maxFeeSats, setMaxFeeSats] = useState("200000");
  const [fundingTxHex, setFundingTxHex] = useState("");
  const [fundingPath, setFundingPath] = useState("");
  const [outputIndex, setOutputIndex] = useState("0");
  const [wif, setWif] = useState("");
  const [approved, setApproved] = useState(false);
  const [password, setPassword] = useState("");
  const [plan, setPlan] = useState<PlanDto | null>(null);
  const [signed, setSigned] = useState<SignedDto | null>(null);
  const [exported, setExported] = useState<ExportedDto | null>(null);
  const [chainNote, setChainNote] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const usableKeys = useMemo(() => (keys ?? []).filter((k) => k.backupVerified && k.ledgerState === null && k.keyId !== box?.currentKeyId), [keys, box]);
  const currentKey: KeyDto | undefined = (keys ?? []).find((k) => k.keyId === box?.currentKeyId);
  const needsPassword = action !== "claim" && currentKey?.backup?.variant !== "plain-shares";

  const fee = (): FeeInputRequest => ({ fundingTxHex: fundingTxHex.trim(), outputIndex: Number(outputIndex), wif: wif.trim(), rateSats, rateBytes, maxFeeSats });

  const doPlan = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const target = external ? externalKeyId.trim().toLowerCase() : targetKeyId;
      const result = await api.invoke("planAction", {
        boxId,
        action,
        targetKeyId: target,
        manifestHash: manifestHash.trim().toLowerCase() || undefined,
        amount: amount.trim() || undefined,
        payHash160: payHash160.trim().toLowerCase() || undefined,
        acknowledgeExternalTarget: external ? acknowledge : undefined,
        fee: fee(),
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
      const result = await api.invoke("signAction", { planId: plan!.planId, fee: fee(), password: needsPassword ? password : undefined });
      setSigned(result);
      setPassword("");
      setWif("");
      setStep(2);
      refreshBoxes();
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

  // The archived, exported bytes go to the chain ONCE (only with the switch on); the answer is one sentence.
  const doBroadcast = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      setChainNote((await api.invoke("broadcastSigned", { boxId })).note);
      refreshBoxes();
      reload();
    } catch (e) {
      setRefusal(e);
    } finally {
      setBusy(false);
    }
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

  const doApply = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      await api.invoke("applyConfirmedMove", { boxId });
      refreshBoxes();
      go({ name: "box", boxId });
    } catch (e) {
      setRefusal(e);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <ErrorBox error={error} />;
  if (!box) return <p className="muted">Loading…</p>;

  const pickFunding = async () => {
    try {
      const picked = await api.invoke("pickOpenPath", { title: "The transaction holding the P2PKH output that pays the fee (hex)", filters: [{ name: "Transaction (hex)", extensions: ["hex", "txt"] }] });
      if (!picked) return;
      const { text } = await api.invoke("readTextFile", { path: picked.path });
      setFundingPath(picked.path);
      setFundingTxHex(text.trim());
    } catch (e) {
      setRefusal(e);
    }
  };

  return (
    <div>
      <Back to={{ name: "box", boxId }} label="Back to the Box" />
      <Title sub={<span className="mono">{box.boxId}</span>}>{ACTION_TITLE[action]}</Title>
      <Info>{SIGNED_NOT_BROADCAST}</Info>
      <Steps names={["Parameters and fee input", "Plan and quote", "Sign", "Export", "Apply after confirmation"]} current={step} />

      {step === 0 ? (
        <div className="panel">
          <h2>Next owner key</h2>
          <p className="muted small">
            Every Box transaction rotates the key. {action === "claim" ? "The Box becomes yours at this key." : "The Box moves to this key."} A key that already signed once can never be an owner again, and a key
            of yours must have a verified backup first.
          </p>
          {action === "transfer" ? (
            <label className="check">
              <input type="checkbox" checked={external} onChange={(e) => setExternal(e.target.checked)} />
              <span>Transfer to a key this wallet did not back up (a buyer's key)</span>
            </label>
          ) : null}
          {external ? (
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
            <Field label="One of your keys with a verified, unused backup">
              <select value={targetKeyId} onChange={(e) => setTargetKeyId(e.target.value)}>
                <option value="">- choose -</option>
                {usableKeys.map((k) => (
                  <option key={k.keyId} value={k.keyId}>
                    {k.label} · {k.keyId.slice(0, 12)}… · {k.backup?.variant}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {usableKeys.length === 0 && !external ? (
            <Warning>
              No unused key with a verified backup. Create one first: <button className="link" onClick={() => go({ name: "receive" })}>Receive key (backup included)</button>. A Box is never rotated to an unbacked key.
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

          <h3>Miner fee</h3>
          <p className="muted small">Paid by a P2PKH output you supply, never from the Box. The quote (rate and cap) is yours; nothing is signed above the cap.</p>
          <div className="row">
            <label className="field" style={{ width: 140 }}>
              <span>Rate: sats</span>
              <input type="text" inputMode="numeric" value={rateSats} onChange={(e) => setRateSats(e.target.value)} />
            </label>
            <label className="field" style={{ width: 140 }}>
              <span>per bytes</span>
              <input type="text" inputMode="numeric" value={rateBytes} onChange={(e) => setRateBytes(e.target.value)} />
            </label>
            <label className="field" style={{ width: 200 }}>
              <span>Maximum fee (sats)</span>
              <input type="text" inputMode="numeric" value={maxFeeSats} onChange={(e) => setMaxFeeSats(e.target.value)} />
            </label>
          </div>
          <Field label="The transaction holding the P2PKH output that pays the fee (hex)">
            <textarea rows={4} value={fundingTxHex} onChange={(e) => setFundingTxHex(e.target.value)} placeholder="02000000…" />
          </Field>
          <div className="row">
            <button onClick={pickFunding}>{fundingPath ? `File: ${fundingPath}` : "Choose the funding transaction file…"}</button>
            <label className="field" style={{ width: 160, margin: 0 }}>
              <span>Output index</span>
              <input type="number" min={0} value={outputIndex} onChange={(e) => setOutputIndex(e.target.value)} />
            </label>
            <label className="field" style={{ flex: 1, minWidth: 260, margin: 0 }}>
              <span>WIF private key of that output (used for this call only, never stored)</span>
              <input type="password" value={wif} onChange={(e) => setWif(e.target.value)} autoComplete="off" />
            </label>
          </div>
          {refusal ? <ErrorBox error={refusal} /> : null}
          <div className="actions">
            <button className="primary" disabled={busy || !(external ? acknowledge && isHex(externalKeyId.trim().toLowerCase(), 32) : targetKeyId) || !fundingTxHex.trim() || !wif.trim()} onClick={doPlan}>
              Plan it (quote only, signs nothing)
            </button>
          </div>
        </div>
      ) : null}

      {step === 1 && plan ? (
        <div className="panel move-ticket">
          <h2>Plan</h2>
          <div className="human">{plan.human.join("\n")}</div>
          {plan.blockers.length ? <Danger>{plan.blockers.map((b) => <p key={b}>{b}</p>)}</Danger> : null}
          {needsPassword ? (
            <Field label={`Password of the current key's backup (${currentKey?.backup?.variant})`}>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
            </Field>
          ) : (
            <p className="muted small">The current key's backup is plain 2-of-3 shares: no password is needed to sign.</p>
          )}
          {refusal ? <ErrorBox error={refusal} /> : null}
          <label className="check">
            <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
            <span>
              I approve this move, the rotation to the key above and a miner fee of at most {plan.quote.feeSats} sats ({plan.quote.budgetBytes} bytes). I understand the signing key is one-time: it
              signs now and never again.
            </span>
          </label>
          <div className="actions">
            <button disabled={busy} onClick={() => setStep(0)}>
              Back
            </button>
            <button className="primary" disabled={busy || !approved || !plan.canSign || (needsPassword && !password)} onClick={doSign}>
              Sign (one-time key, never broadcast by this app)
            </button>
          </div>
        </div>
      ) : null}

      {step === 2 && signed ? (
        <div className="panel">
          <h2>Signed</h2>
          <OkBox>
            <strong>Signed, not broadcast.</strong> The exact bytes are archived in the key ledger and the key will never sign again.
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
            <button className="primary" disabled={busy} onClick={doExport}>
              Export the signed transaction to a file…
            </button>
          </div>
          <p className="muted small">Exporting writes the archived bytes to a file you choose and only then releases the key in the ledger. Broadcasting is your separate step unless you allow it in Settings (BSV testnet only).</p>
        </div>
      ) : null}

      {step === 2 && exported ? (
        <div className="panel">
          <h2>Exported</h2>
          <OkBox>
            Written to <span className="mono">{exported.path}</span>. Ledger state: {exported.ledgerState ?? "n/a"}. <strong>Signed, not broadcast.</strong>
          </OkBox>
          {box.pending ? <MoveStatus pending={box.pending} /> : null}
          {chainNote ? <Info>{chainNote}</Info> : null}
          {refusal ? <ErrorBox error={refusal} /> : null}
          <div className="actions">
            <button disabled={busy} onClick={() => go({ name: "box", boxId })}>
              Later
            </button>
            {allowBroadcast && box.pending && !box.pending.watch ? (
              <button className="danger" disabled={busy || !canBroadcast(box.pending, allowBroadcast)} onClick={doBroadcast}>
                {BROADCAST_LABEL}
              </button>
            ) : null}
            {box.pending && canCheckChain(box.pending) ? (
              <button className="primary" disabled={busy} onClick={doCheckChain}>
                {CHECK_CHAIN_LABEL}
              </button>
            ) : null}
            <button className="primary" disabled={busy} onClick={doApply}>
              It confirmed - apply the move
            </button>
          </div>
          <p className="muted small">
            {box.pending?.watch
              ? "Use the check to follow the move until this wallet applies it; nothing is asked of the chain unless you press it."
              : "Broadcast it with the tool you trust. When it has confirmed, come back and apply it so this wallet records the Box's new outpoint and key."}
          </p>
        </div>
      ) : null}
    </div>
  );
}
