import { useState } from "react";
import { api } from "../api";
import { useNav } from "../App";
import { LOST_WARNING, Danger, ErrorBox, Info } from "../ui";

// First run: the blunt warning, then an explicit acknowledgement. Nothing else is reachable until the
// owner has read it and ticked the box. The wording is fixed on purpose and never softened.
export function FirstRun() {
  const { reloadSettings } = useNav();
  const [understood, setUnderstood] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const acknowledge = async () => {
    setBusy(true);
    try {
      await api.invoke("acknowledgeFirstRun", undefined);
      await reloadSettings();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <p className="eyebrow">Before you begin</p>
      <h1>Your keys. Your Boxes.</h1>
      <p>This wallet keeps your keys on this device. There is no account or password reset.</p>
      <Danger>
        <strong>{LOST_WARNING}</strong>
        <p style={{ marginTop: 8 }}>
          Each key signs once. Keep a backup away from this device. The wallet checks that the backup restores the right key before you can use it.
        </p>
      </Danger>
      <Info>
        <p>
          <strong>What this app does:</strong> creates your keys, writes encrypted backups, plans and signs Box transactions, and exports the signed bytes
          to a file. It checks the chain only when you ask. It never broadcasts unless you turn on broadcasting in Settings (testnet only) and choose to send.
        </p>
        <p>
          This build recognises the network-0 <em>fixture</em> collection only. It is a reference wallet, not a product for real Boxes.
        </p>
      </Info>
      <label className="check">
        <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
        <span>I understand that lost device + lost backup = locked forever, and that nothing can reset a Box.</span>
      </label>
      {error ? <ErrorBox error={error} /> : null}
      <button className="primary" disabled={!understood || busy} onClick={acknowledge}>
        I have read it - open the wallet
      </button>
    </div>
  );
}
