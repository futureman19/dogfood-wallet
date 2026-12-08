import { useState } from "react";
import type { BackupVariantName, KeyDto } from "../../../shared/types";
import { api, short } from "../api";
import { Back, Title, useNav } from "../App";
import { Danger, ErrorBox, Field, Info, LOST_WARNING, OkBox, SHARES_WARNING, StateBadge, Steps, Warning, useLoad } from "../ui";

const VARIANTS: { name: BackupVariantName; title: string; text: string; strict?: boolean }[] = [
  {
    name: "plain-shares",
    title: "2-of-3 shares (default)",
    text: "Three share files, one per custodian. Any two restore the key WITHOUT the password. One share reveals nothing.",
  },
  { name: "password", title: "Password", text: "One file sealed with your password. A forgotten password leaves the Box locked; there is no reset." },
  {
    name: "sealed-shares",
    title: "2-of-3 shares + password (strict)",
    text: "The password AND any two of the three shares. A forgotten password leaves the Box locked, exactly as with the password variant.",
    strict: true,
  },
];

/** One flow: choose → (one password prompt + one confirmation) → files → fresh-context restore check → verified. */
export function BackupFlow({ boxId }: { boxId?: string }) {
  const { settings, reloadSettings, refreshBoxes, go } = useNav();
  const { value: box } = useLoad(() => (boxId ? api.invoke("boxDetail", { boxId }) : Promise.resolve(null)), [boxId]);
  const { value: keys } = useLoad(() => api.invoke("listKeys", undefined), [boxId]);
  const currentBackup = (keys ?? []).find((k) => k.keyId === box?.currentKeyId)?.backup ?? null;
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
        return next.filter(Boolean);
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
          source: { backupPath: sourcePath, password: sourcePassword || undefined, sharePaths: sourceShares },
          variant,
          password: needsPassword ? password : undefined,
          backupPath: backup.path,
          sharePaths,
        });
        setResultBox({ boxId: updated.boxId, backupVerified: updated.backupVerified });
      } else {
        setResult(await api.invoke("prepareReceive", { label: label || undefined, variant, password: needsPassword ? password : undefined, backupPath: backup.path, sharePaths }));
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
      <Back to={back} />
      <Title sub={boxId ? (box ? `Current key ${short(box.currentKeyId)}` : "Loading…") : "A fresh one-time key is created on this device and backed up in the same flow. Its key ID is shown only after the backup was proven by a restore."}>
        {boxId ? "Back up the Box's current key" : "Create a receive key"}
      </Title>
      <Steps names={["Read, choose the backup kind", "Password and files", "Restore check and result"]} current={step} />

      {step === 0 ? (
        <div className="panel">
          <Warning>
            <strong>{LOST_WARNING}</strong>
            <p style={{ marginTop: 6 }}>
              A backup file never holds the key in the clear. After writing, this wallet restores the key from the files on disk in a separate, empty context and only then counts the backup as
              verified. Nothing is shown for receiving before that.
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
          {shares ? (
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

      {step === 1 ? (
        <div className="panel">
          {boxId ? (
            <>
              <h2>Where the current key is today</h2>
              <p className="muted small">The key is recovered from the backup you already hold, then written again in the kind you chose and proven.</p>
              <Field label="Existing backup file of the current key">
                <input type="text" value={sourcePath} onChange={(e) => setSourcePath(e.target.value)} />
              </Field>
              <div className="row">
                <button onClick={pickSource}>Choose the existing backup…</button>
                {currentBackup && currentBackup.variant !== "password" ? (
                  [0, 1].map((i) => (
                    <button key={i} onClick={() => pickShare(i)}>
                      {sourceShares[i] ? `Share ${i + 1}: ${short(sourceShares[i], 30, 0)}…` : `Choose share ${i + 1}…`}
                    </button>
                  ))
                ) : null}
              </div>
              {currentBackup && currentBackup.variant !== "plain-shares" ? (
                <Field label="Password of the existing backup">
                  <input type="password" value={sourcePassword} onChange={(e) => setSourcePassword(e.target.value)} autoComplete="off" />
                </Field>
              ) : null}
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
                <span>Password (one prompt, then one confirmation)</span>
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
              </label>
              <label className="field" style={{ flex: 1, minWidth: 220 }}>
                <span>Repeat the password</span>
                <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
              </label>
            </div>
          ) : (
            <p className="muted small">Plain shares restore without a password, so there is none to type. One file per custodian: 3 files, any 2 restore.</p>
          )}
          <Info>
            {shares ? "You will be asked for 4 destinations: the encrypted backup and three share files." : "You will be asked for one destination: the encrypted backup file."} An existing file is never overwritten. The password is used for this call
            only and is never written to disk.
          </Info>
          {error ? <ErrorBox error={error} /> : null}
          <div className="actions">
            <button disabled={busy} onClick={() => setStep(0)}>
              Back
            </button>
            <button
              className="primary"
              disabled={busy || (boxId && !sourcePath) || (needsPassword && (!password || password !== confirm))}
              onClick={create}
            >
              {boxId ? "Write the backup and run the restore check" : "Create the key, write the backup and run the restore check"}
            </button>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="panel">
          <OkBox>
            <strong>Verified.</strong> The backup was written, then the key was restored from those files in a fresh context (a separate thread that holds nothing of this wallet) and hashed to the
            same key ID. {boxId ? "The Box's current key now has a verified backup: the Box may move." : "The key ID below may now be used for receiving."}
          </OkBox>
          {result ? (
            <dl className="kv">
              <dt>Key ID</dt>
              <dd className="mono">{result.keyId}</dd>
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
              Box <span className="mono">{short(resultBox.boxId)}</span>: backup verified = <strong>{String(resultBox.backupVerified)}</strong>
            </p>
          ) : null}
          <p className="muted small">A seller sends a Box to this key ID. Each key is one-time: after it signs one move it is never an owner key again, so create a new receive key for every rotation.</p>
          <div className="actions">
            <button className="primary" onClick={() => go(boxId ? { name: "box", boxId } : { name: "boxes" })}>
              {boxId ? "Back to the Box" : "Done"}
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
  if (creating) return <BackupFlow />;
  return (
    <div>
      <Title sub="Keys are created here, backed up in the same flow, and only then shown. Buyer-held keys: no server, no account.">Receive</Title>
      <div className="panel">
        <p>Create a fresh one-time key. A Box sent to its key ID is yours; its first move needs that key's backup, which this flow makes and proves before the key ID is revealed.</p>
        <div className="actions">
          <button className="primary" onClick={() => setCreating(true)}>
            Create a receive key (backup included)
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
                  <td className="mono">{k.keyId}</td>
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
