import { useState } from "react";
import { api } from "../api";
import { Title, useNav } from "../App";
import { BROADCAST_SETTING_LABEL, BROADCAST_SETTING_OFF, BROADCAST_SETTING_ON, ErrorBox, Info, Warning } from "../ui";

/**
 * Settings: ONE switch, for broadcasting. It is off until the owner turns it on, it is persisted in
 * the data directory, and turning it on sends nothing - every broadcast stays a separate press.
 */
export function SettingsScreen() {
  const { settings, reloadSettings } = useNav();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const on = settings?.allowBroadcast === true;

  const flip = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await api.invoke("setAllowBroadcast", { enabled });
      reloadSettings();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Title sub="One switch. It is off until you turn it on, and nothing here is needed to sign or export.">Settings</Title>
      <div className="panel">
        <h2>Broadcasting</h2>
        <label className="check">
          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => flip(e.target.checked)} />
          <span>{BROADCAST_SETTING_LABEL}</span>
        </label>
        {on ? <Warning>{BROADCAST_SETTING_ON}</Warning> : <Info>{BROADCAST_SETTING_OFF}</Info>}
        {on && settings?.allowBroadcastAt ? (
          <p className="muted small">Switched on {settings.allowBroadcastAt}. Turn it off any time; a move already sent keeps its record.</p>
        ) : null}
        {error ? <ErrorBox error={error} /> : null}
      </div>
      <div className="panel">
        <h2>Chain</h2>
        <p className="small">
          The chain is read through WhatsOnChain, BSV <strong>test</strong> network, and only when you ask for it: looking a transaction up at import, or following a move
          this app broadcast. Nothing is asked in the background and nothing is ever sent to mainnet.
        </p>
      </div>
    </div>
  );
}
