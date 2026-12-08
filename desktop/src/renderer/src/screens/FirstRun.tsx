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
      <h1>Before you use this wallet</h1>
      <p className="muted">Read this once. It does not change later.</p>
      <Danger>
        <strong>{LOST_WARNING}</strong>
        <p style={{ marginTop: 8 }}>
          Your keys are Lamport one-time keys created on this device. Each key signs <em>once</em>. There is no server, no account and nobody who can
          restore a Box for you. A Box moves only when its current key has a backup that was proven by an actual restore.
        </p>
      </Danger>
      <Info>
        <p>
          <strong>What this app does:</strong> creates your keys, writes encrypted backups, plans and signs Box transactions, and exports the signed bytes
          to a file. <strong>What it never does:</strong> broadcast, read the chain, or contact any network service.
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
