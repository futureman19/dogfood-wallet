import { useEffect, useState } from "react";
import { api } from "../api";
import { useNav } from "../App";
import type { AppInfoDto } from '../../../shared/types';
import type { Rules } from '../../../shared/safety';
import { BROADCAST_SETTING_LABEL, BROADCAST_SETTING_OFF, BROADCAST_SETTING_ON, ErrorBox, Info, Warning } from "../ui";

/**
 * Settings: ONE switch, for broadcasting. It is off until the owner turns it on, it is persisted in
 * the data directory, and turning it on sends nothing - every broadcast stays a separate press.
 */
export function SettingsScreen({info}: {info: AppInfoDto}) {
  const { settings, reloadSettings, go } = useNav();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [rules, setRules] = useState<Rules | null>(null);
  const [safetyBusy, setSafetyBusy] = useState(false);
  const on = settings?.allowBroadcast === true;

  useEffect(() => {
    api.invoke("fixtureRules", undefined).then(setRules, () => {});
  }, []);

  const stopAllAgents = async () => {
    if (!rules) return;
    setSafetyBusy(true);
    try {
      setRules(await api.invoke("fixtureDecision", { action: "stop", revision: rules.revision }));
    } catch (e) {
      setError(e);
    } finally {
      setSafetyBusy(false);
    }
  };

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
    <div className="installation">
      <div className="ey">Settings · This computer</div><h1>Your installation</h1>
      <section className="settings-grid"><article className="panel">
        <div className="ey">Network and signing</div><h2>Network</h2>
        <p>This wallet uses the real BSV network (mainnet) only. Boxes and the wallet's own BSV address are both on it. Boxes from a test network are not recognised. There is no switch here that moves your money between networks.</p>
        <label className="check">
          <input type="checkbox" checked={on} disabled={busy} onChange={(e) => flip(e.target.checked)} />
          <span>{BROADCAST_SETTING_LABEL}</span>
        </label>
        {on ? <Warning>{BROADCAST_SETTING_ON}</Warning> : <Info>{BROADCAST_SETTING_OFF}</Info>}
        {on && settings?.allowBroadcastAt ? (
          <p className="muted small">Switched on {settings.allowBroadcastAt}. Turn it off any time; a move already sent keeps its record.</p>
        ) : null}
        {error ? <ErrorBox error={error} /> : null}
      </article><article className="panel"><div className="ey">Where your records live</div>
        <h2>One folder for the whole wallet</h2><p className="folder">{info.dataDir}</p>
        <p>Keep the whole folder together, including payment records.</p>
      </article></section>
      <article className="panel backup-lock"><div className="ey">Backup and lock</div><h2>Locks after 15 minutes idle</h2>
        <p>Nothing on this computer opens the wallet without your password. It also locks when you step away, lock the screen or shut down.</p>
        <div className="acts"><button onClick={()=>go({name:'restore-wallet'})}>Restore from a backup</button><button onClick={()=>go({name:'backup-wallet'})}>Back up again</button></div></article>
      <article className="panel"><div className="ey">Generalized safety</div><h2>Global agent guardrails</h2>
        <p>Per-agent limits live in the Agents tab. Use this emergency switch to halt new spending across every agent at once.</p>
        {rules?.stopped ? <Warning>Global spending stop is ON. No new agent payments may be signed.</Warning> : <Info>Agent spending is active under each agent’s individual limits.</Info>}
        <div className="acts" style={{marginTop:12}}>
          <button disabled={safetyBusy || !rules || rules.stopped} onClick={stopAllAgents}>{rules?.stopped ? 'All agent spending stopped' : 'Stop all agent spending'}</button>
          <button onClick={()=>go({name:'agents'})}>Manage per-agent limits</button>
        </div>
      </article>
      <article className="panel"><div className="ey">About Dogfood Wallet</div><p className="tagline">Your agent’s first Bitcoin wallet.</p>
        <p className="muted">Edition: Windows desktop, version {info.version}.</p></article>
    </div>
  );
}