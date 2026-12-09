import { useState } from "react";
import type { BackupVariantName, KeyDto } from "../../../shared/types";
import { api, short, errorMessage } from "../api";
import { Back, Title, useNav } from "../App";
import { Danger, ErrorBox, Field, Info, LOST_WARNING, OkBox, SHARES_WARNING, StateBadge, Steps, Warning, useLoad } from "../ui";

const VARIANTS: { name: BackupVariantName; title: string; text: string; strict?: boolean }[] = [
  {
    name: "plain-shares",
    title: "Use plain recovery shares · default",
    text: "Plain shares (default): any two people plus the file, no password.",
  },
  { name: "password", title: "Use password backup", text: "Password only: file plus password." },
  {
    name: "sealed-shares",
    title: "Use password-protected shares",
    text: "Sealed shares: any two plus the file AND password.",
    strict: true,
  },
];

/** One flow: choose → (one password prompt + one confirmation) → files → fresh-context restore check → verified. */
export function BackupFlow({ boxId, onCancel }: { boxId?: string; onCancel?: () => void }) {
  const { settings, reloadSettings, refreshBoxes, go } = useNav();
  const { value: box } = useLoad(() => (boxId ? api.invoke("boxDetail", { boxId }) : Promise.resolve(null)), [boxId]);
  const [step, setStep] = useState(0);
  const [variant, setVariant] = useState<BackupVariantName>("plain-shares");
  const [label, setLabel] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [sourcePath, setSourcePath] = useState("");
  const [sourcePassword, setSourcePassword] = useState("");
  const [sourceShares, setSourceShares] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [copyNote, setCopyNote] = useState("");
  const [result, setResult] = useState<KeyDto | null>(null);
  const [resultBox, setResultBox] = useState<{ boxId: string; backupVerified: boolean } | null>(null);

  const firstBackup = (settings?.backupsCreated ?? 0) === 0;
  const needsPassword = variant !== "plain-shares";
  const shares = variant !== "password";

  const pickSource = async () => {
    setError(null);
    try {
      const picked = await api.invoke("pickOpenPath", { title: "The existing backup of the current key", filters: [{ name: "BoxSV backup", extensions: ["json"] }] });
      if (picked) setSourcePath(picked.path);
    } catch (e) {
      setError(e);
    }
  };
  const pickShare = async (index: number) => {
    setError(null);
    try {
      const picked = await api.invoke("pickOpenPath", { title: `Share ${index + 1} (of the current key's backup)`, filters: [{ name: "BoxSV share", extensions: ["json"] }] });
      if (picked) setSourceShares((prev) => {
        const next = [...prev];
        next[index] = picked.path;
        return next;
      });
    } catch (e) {
      setError(e);
    }
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      if (needsPassword && password !== confirm) throw new Error("The two passwords do not match.");
      const backup = await api.invoke("pickSavePath", { title: "Where to write the encrypted backup", defaultName: "boxsv-backup.json", filters: [{ name: "BoxSV backup", extensions: ["json"] }] });
      if (!backup) throw new Error("cancelled: no backup was written");
      let sharePaths: string[] | undefined;
      if (shares) {
        sharePaths = [];
        for (const i of [1, 2, 3]) {
          const picked = await api.invoke("pickSavePath", { title: `Share ${i} of 3 - give this file to custodian ${i}`, defaultName: `boxsv-share-${i}-of-3.json`, filters: [{ name: "BoxSV share", extensions: ["json"] }] });
          if (!picked) throw new Error("cancelled: no backup was written");
          sharePaths.push(picked.path);
        }
      }
      if (boxId) {
        const updated = await api.invoke("backupBox", {
          boxId,
          source: { backupPath: sourcePath, password: sourcePassword || undefined, sharePaths: sourceShares.filter(Boolean) },
          variant,
          password: needsPassword ? password : undefined,
          backupPath: backup.path,
          sharePaths,
        });
        setResultBox({ boxId: updated.boxId, backupVerified: updated.backupVerified });
      } else {
        const key = await api.invoke("prepareReceive", { label: label || undefined, variant, password: needsPassword ? password : undefined, backupPath: backup.path, sharePaths });
        if (!key.backupVerified) throw new Error("Backup not verified. No receiving ID is available.");
        setResult(key);
      }
      setPassword("");
      setConfirm("");
      setSourcePassword("");
      await reloadSettings();
      refreshBoxes();
      setStep(2);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const back = boxId ? { name: "box" as const, boxId } : { name: "receive" as const };

  return (
    <div>
      {onCancel ? <button disabled={busy} onClick={onCancel}>← Back to Receive</button> : <Back to={back} />}
      <p className="eyebrow">{error ? 'Backup / Not verified' : step === 2 ? boxId ? 'Restore / Key matched' : 'Receive / Backup verified' : `Backup / Step ${step+1} of 3`}</p>
      <Title>{error ? errorMessage(error).includes('cancelled') ? 'No backup was written' : errorMessage(error).includes('another key') ? 'The restore did not match' : 'Backup not verified' : step === 2 ? boxId ? 'Backup restored' : 'Your receiving ID is ready' : step === 0 ? 'Choose how to recover' : 'Save your recovery files'}</Title>

      {step === 0 ? (
        <div className="panel">
          {box?.backupVerified && <section><h2>Manage recovery copies</h2><p>Add shares or replace the saved backup by making and checking another copy of the same key. Keep the old copy until the new one passes. Existing copies are not revoked.</p></section>}
          <Warning>
            <strong>{LOST_WARNING}</strong>
            <p style={{ marginTop: 6 }}>
              Save the encrypted backup outside this device. Every option below includes a restore check before you finish.
            </p>
          </Warning>
          {firstBackup ? (
            <label className="check">
              <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
              <span>I understand: lost device + lost backup = locked forever. Nobody can reset a Box and there is no 12-word recovery.</span>
            </label>
          ) : null}
          <h3>Backup kind</h3>
          {VARIANTS.map((v) => (
            <label key={v.name} className="check">
              <input type="radio" name="variant" checked={variant === v.name} onChange={() => setVariant(v.name)} />
              <span>
                <strong>{v.title}</strong>
                <div className="muted small">{v.text}</div>
              </span>
            </label>
          ))}
          {variant === "plain-shares" ? (
            <Danger>
              <strong>{SHARES_WARNING}</strong>
            </Danger>
          ) : null}
          {variant === "sealed-shares" ? <Info>The strict variant is an explicit choice. With it, a forgotten password leaves the Box locked even with all three shares.</Info> : null}
          <div className="actions">
            <button className="primary" disabled={firstBackup && !understood} onClick={() => setStep(1)}>
              Continue
            </button>
          </div>
        </div>
      ) : null}

      {step === 1 && error ? <section className="panel" role="alert">{errorMessage(error).includes('another key') ? <><h2>These files do not match</h2><p>Select the original backup and any two matching shares if required. Another Box’s backup cannot unlock this one.</p></> : boxId && /decrypt|authenticat|unlock|wrong password/i.test(errorMessage(error)) ? <><h2>Password did not unlock the file</h2><p>Nothing was restored. Check the password for this backup. There is no password reset.</p></> : null}<p>{boxId ? 'No replacement backup was verified.' : 'No receiving ID was released.'} Check that you selected the matching files and, if required, the right password.</p><ErrorBox error={error}/><button onClick={() => setError(null)}>Review recovery files</button></section> : null}
      {step === 1 && !error ? (
        <div className="panel">
          {boxId ? (
            <>
              <p>Choose the existing backup and its required password or shares to unlock the current key.</p>
              <p>Keep the old files. Making a replacement does not cancel copies held by anyone else.</p>

              <Field label="Existing backup file of the current key">
                <input type="text" value={sourcePath} onChange={(e) => setSourcePath(e.target.value)} />
              </Field>
              <div className="row">
                <button onClick={pickSource}>Choose the existing backup…</button>
                {[0, 1].map((i) => (
                  <button key={i} onClick={() => pickShare(i)}>
                    {sourceShares[i] ? `Share ${i + 1}: ${short(sourceShares[i], 30, 0)}…` : `Choose share ${i + 1}…`}
                  </button>
                ))}
              </div>
              <Field label="Password of the existing backup (only if it needs one)">
                <input type="password" value={sourcePassword} onChange={(e) => setSourcePassword(e.target.value)} autoComplete="off" />
              </Field>
              <h2>The new backup</h2>
            </>
          ) : (
            <Field label="Label for this key (stays on this device)">
              <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="receive key 1" />
            </Field>
          )}
          {needsPassword ? (
            <div className="row">
              <label className="field" style={{ flex: 1, minWidth: 220 }}>
                <span>New backup password</span>
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
              </label>
              <label className="field" style={{ flex: 1, minWidth: 220 }}>
                <span>Confirm password</span>
                <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
              </label>
            </div>
          ) : (
            <p>Two of your three people together can recover this Box — choose people you would trust with the Box itself. They need the backup and any two shares, without a password.</p>
          )}
          <Info>
            {needsPassword && <p>{shares ? 'Recovery needs the backup, your password AND any two of the three shares. Lose the password and the shares alone cannot recover the Box.' : 'Recovery needs the backup file and its password. Neither works alone.'}</p>}
            Save the encrypted backup on separate media. {shares && 'Save three separate share files and give one to each person.'}
          </Info>
          <details><summary>Check the saved files</summary><p>The wallet reopens the saved backup in a separate worker with no access to the original key. The restored key must match. This check does not sign anything.</p></details>
          {error ? <ErrorBox error={error} /> : null}
          <div className="actions">
            <button disabled={busy} onClick={() => {setError(null);setStep(0)}}>
              Change recovery method
            </button>
            <button
              className="primary"
              disabled={busy || (boxId && !sourcePath) || (needsPassword && (!password || password !== confirm))}
              onClick={create}
            >
              Save files and check restore
            </button>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="panel">
          <OkBox>
            {boxId ? 'The files recover the expected key. An empty history is not proof the key is unused.' : '✓ The restored key matched. Share only this public ID with the sender, then compare it over a separate trusted channel.'}
          </OkBox>
          {result ? (
            <dl className="kv">
              <dt>Public receiving ID</dt>
              <dd><code data-receiving-id>{result.keyId}</code> <button onClick={async () => { try { await api.invoke('copyReceivingId', {keyId:result.keyId}); setCopyNote("Copied."); } catch { setCopyNote("Select the ID and copy it manually."); } }}>Copy receiving ID</button> <span role="status">{copyNote}</span></dd>
              <dt>Label</dt>
              <dd>{result.label}</dd>
              <dt>Backup</dt>
              <dd>
                {result.backup?.variant} · <span className="mono">{result.backup?.backupFile}</span>
                {result.backup?.shareFiles.map((f, i) => (
                  <div key={f} className="mono">
                    share {i + 1}: {f}
                  </div>
                ))}
              </dd>
            </dl>
          ) : null}
          {resultBox ? (
            <p>
              Box <span className="mono">{short(resultBox.boxId)}</span> · Current key backup verified
            </p>
          ) : null}
          <p>Never share the backup, password or shares.</p>
          <div className="actions">
            <button className="primary" onClick={() => go(boxId ? { name: "box", boxId } : { name: "boxes" })}>
              {boxId ? "Find the Box" : "Return to BoxSV"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function Receive() {
  const { boxesTick } = useNav();
  const { value: keys } = useLoad(() => api.invoke("listKeys", undefined), [boxesTick]);
  const [creating, setCreating] = useState(false);
  if (creating) return <BackupFlow onCancel={() => setCreating(false)} />;
  return (
    <div>
      <p className="eyebrow">Receive / Step 1</p>
      <Title>Prepare a receiving key</Title>
      <div className="panel">
        {keys?.length===0 && <><h2>Make your first receiving key</h2><p>The key is made on this device, not by BoxSV. No ID is shown until its backup passes a restore check.</p></>}
        <p>Your public key ID stays hidden until the saved backup restores successfully. Nothing to copy yet.</p>
        <div className="actions">
          <button className="primary" onClick={() => setCreating(true)}>
            Create key and back it up
            {keys?.length===0 && ' · I understand. Make a key here'}
          </button>
        </div>
      </div>
      <div className="panel">
        <h2>Your keys</h2>
        {!keys ? (
          <p className="muted">Loading…</p>
        ) : keys.length === 0 ? (
          <p className="muted">None yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Label</th>
                <th>Key ID</th>
                <th>Backup</th>
                <th>Ledger</th>
                <th>Current key of</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.keyId}>
                  <td>{k.label}</td>
                  <td className="mono">{k.backupVerified ? k.keyId : "Hidden until verified"}</td>
                  <td>{k.backupVerified ? <span className="badge ok">{k.backup?.variant}</span> : <span className="badge bad">unverified</span>}</td>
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
          A key with a ledger state other than "unused" has signed (or was burned while trying). It can never sign again and can never be an owner key again; it is never offered as a rotation target.
        </p>
      </div>
    </div>
  );
}
