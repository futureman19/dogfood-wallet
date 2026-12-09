import { useState } from "react";
import { api } from "../api";
import { useNav } from "../App";
import { LOST_WARNING, Danger, ErrorBox, Info } from "../ui";

// First run: the blunt warning, then an explicit acknowledgement. Nothing else is reachable until the
// owner has read it and ticked the box. The wording is fixed on purpose and never softened.
export function FirstRun() {
  const { reloadSettings, go } = useNav();
  const [understood, setUnderstood] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const acknowledge = async (name: 'boxes' | 'receive') => {
    setBusy(true);
    try {
      await api.invoke("acknowledgeFirstRun", undefined);
      await reloadSettings();
      go({name});
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <p className="eyebrow">Welcome / 01</p>
      <h1>Only you hold the keys.</h1>
      <p>Your wallet creates its keys on this device. There is no BoxSV account and no signing server.</p>
      <Danger>
        <strong>{LOST_WARNING}</strong>

      </Danger>

      <label className="check">
        <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
        <span>I understand that lost device + lost backup = locked forever, and that nothing can reset a Box.</span>
      </label>
      {error ? <ErrorBox error={error} /> : null}
      <button className="primary" disabled={!understood || busy} onClick={() => acknowledge('receive')}>I understand. Make a key here</button>
      <button disabled={!understood || busy} onClick={() => acknowledge('boxes')}>
        I understand there is no reset. Open my wallet
      </button>
    </div>
  );
}
