import {useEffect,useState} from 'react';
import {api} from '../api';
import {useNav} from '../App';
import type {BoxDto, SendBsvResultDto, SettingsDto, WalletBalanceDto} from '../../../shared/types';
import type {Rules} from '../../../shared/safety';
import './installation.css';
import './wallet.css';
type WalletBackupStatus = { savedAt: string; changesBehind: number };

export function WalletHome({backup, folder, address}: {backup: WalletBackupStatus | null; folder: string | null; address:string|null}) {
  const {go}=useNav();
  const [boxes,setBoxes]=useState<BoxDto[]|null>(null);
  const [rules,setRules]=useState<Rules|null>(null);
  const [settings,setSettings]=useState<SettingsDto|null>(null);
  const [copiedAddr,setCopiedAddr]=useState(false);
  const [balance,setBalance]=useState<WalletBalanceDto|null>(null);
  const [balBusy,setBalBusy]=useState(false);
  const [balErr,setBalErr]=useState<string|null>(null);
  const [sendOpen,setSendOpen]=useState(false);
  const [sendTo,setSendTo]=useState('');
  const [sendAmt,setSendAmt]=useState('');
  const [sendBusy,setSendBusy]=useState(false);
  const [sendErr,setSendErr]=useState<string|null>(null);
  const [sendRes,setSendRes]=useState<SendBsvResultDto|null>(null);
  const [copiedTxid,setCopiedTxid]=useState(false);
  useEffect(()=>{
    api.invoke('listBoxes',undefined).then(setBoxes,()=>{});
    api.invoke('fixtureRules',undefined).then(setRules,()=>{});
    api.invoke('settings',undefined).then(setSettings,()=>{});
  },[]);
  const sealedCount = boxes ? boxes.filter(b => b.state.phase === 'SEALED').length : 0;
  const openCount = boxes ? boxes.filter(b => b.state.phase === 'OPENED').length : 0;
  const copyAddress = () => {
    if (!address) return;
    navigator.clipboard?.writeText(address).catch(()=>{});
    setCopiedAddr(true);
    setTimeout(()=>setCopiedAddr(false), 2000);
  };
  const checkBalance = async () => {
    setBalBusy(true); setBalErr(null);
    try { setBalance(await api.invoke('walletBalance', undefined)); }
    catch (e) { setBalErr(e instanceof Error ? e.message : String(e)); }
    finally { setBalBusy(false); }
  };
  const submitSend = async (broadcast: boolean) => {
    setSendBusy(true); setSendErr(null); setSendRes(null);
    try {
      const amountSats = Number(sendAmt.trim());
      const res = await api.invoke('sendBsv', { to: sendTo.trim(), amountSats, broadcast });
      setSendRes(res);
    } catch (e) {
      setSendErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSendBusy(false);
    }
  };
  return <div className="installation wallet-view"><div className="ey">Wallet · Everyday vault</div><h1>Your wallet</h1>
    <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',marginBottom:16}}>
      <p className="folder" style={{margin:0}}>Address: {address}</p>
      {address && <button type="button" onClick={copyAddress}>{copiedAddr ? 'Copied address' : 'Copy address'}</button>}
    </div>
    <section className="settings-grid" style={{marginBottom:16}}>
      <article className="panel">
        <div className="ey-row"><span className="ey">Backup</span><span className={'state ' + (backup?.changesBehind === 0 ? 'ok' : 'wait')}>{!backup ? 'No backup on record' : backup.changesBehind === 0 ? 'Backup is up to date' : `${backup.changesBehind} ${backup.changesBehind === 1 ? 'change' : 'changes'} behind`}</span></div>
        {backup !== null && <><h2>One file for everything</h2><p className="muted">Last saved {new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric'}).format(new Date(backup.savedAt))} to {folder}. It holds this wallet; Box keys are not in it yet.</p></>}
        <button onClick={()=>go({name:'backup-wallet'})}>Back up again</button>
      </article>
      <article className="panel">
        <div className="ey-row"><span className="ey">BSV Balance</span><span className="state ok">{balance ? `${(balance.total / 1e8).toFixed(8)} BSV` : 'On demand'}</span></div>
        <h2>{balance ? `${balance.total.toLocaleString('en-US')} sats` : 'Not checked yet'}</h2>
        <p className="muted">{balance ? `${balance.confirmed.toLocaleString('en-US')} confirmed · ${balance.unconfirmed.toLocaleString('en-US')} unconfirmed` : 'Checks WhatsOnChain mainnet only when you click.'}</p>
        {balErr && <div className="warn-box" style={{marginTop:10}}>{balErr}</div>}
        <div className="acts">
          <button type="button" disabled={balBusy} onClick={checkBalance}>{balBusy ? 'Checking…' : balance ? 'Refresh balance' : 'Check balance'}</button>
          <button type="button" onClick={()=>{setSendOpen(v=>!v); setSendErr(null);}}>{sendOpen ? 'Close send' : 'Send BSV'}</button>
        </div>
        {sendOpen && <div style={{marginTop:14}}>
          <div className="field">
            <label htmlFor="send-bsv-to">Recipient BSV address</label>
            <input id="send-bsv-to" type="text" placeholder="1…" value={sendTo} onChange={e=>setSendTo(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="send-bsv-amt">Amount (satoshis)</label>
            <input id="send-bsv-amt" type="number" min={546} step={1} placeholder="e.g. 2000 (min 546)" value={sendAmt} onChange={e=>setSendAmt(e.target.value)} />
            {Number(sendAmt) >= 546 && <small>≈ {(Number(sendAmt) / 1e8).toFixed(8)} BSV</small>}
          </div>
          <div className="acts">
            <button type="button" disabled={sendBusy} onClick={()=>submitSend(false)}>{sendBusy ? 'Signing…' : 'Sign (dry run)'}</button>
            <button type="button" disabled={sendBusy || !settings?.allowBroadcast} onClick={()=>submitSend(true)} title={settings?.allowBroadcast ? 'Sign and broadcast to BSV mainnet' : 'Turn on Broadcast in Settings first'}>Sign &amp; broadcast</button>
            {!settings?.allowBroadcast && <button type="button" onClick={()=>go({name:'settings'})}>Broadcast settings</button>}
          </div>
          {!settings?.allowBroadcast && <p className="muted" style={{marginTop:8}}>Broadcast is off in Settings — dry-run signing works anytime.</p>}
          {sendErr && <div className="warn-box" style={{marginTop:10}}>{sendErr}</div>}
          {sendRes && <div className="ok-box" style={{marginTop:10}}>
            <div><strong>{sendRes.broadcast ? 'Broadcast sent' : 'Signed (dry run — not broadcast)'}</strong> · fee {sendRes.feeSats.toLocaleString('en-US')} sats</div>
            <div style={{marginTop:6,display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}}>
              <code style={{fontSize:12,wordBreak:'break-all'}}>{sendRes.txid}</code>
              <button type="button" onClick={()=>{navigator.clipboard?.writeText(sendRes.txid).catch(()=>{}); setCopiedTxid(true); setTimeout(()=>setCopiedTxid(false), 2000);}}>{copiedTxid ? 'Copied txid' : 'Copy txid'}</button>
            </div>
          </div>}
        </div>}
      </article>
    </section>
    <section className="settings-grid">
      <article className="panel">
        <div className="ey">BoxSV Vault</div>
        <h2>{boxes ? `${boxes.length} ${boxes.length === 1 ? 'Box' : 'Boxes'}` : 'Loading…'}</h2>
        <p className="muted">{boxes ? (boxes.length ? `${sealedCount} sealed · ${openCount} open` : 'No Boxes in this wallet yet.') : 'Checking local collection…'}</p>
        <div className="acts"><button onClick={()=>go({name:'boxes'})}>Open BoxSV</button><button onClick={()=>go({name:'receive'})}>Receive ID</button></div>
      </article>
      <article className="panel">
        <div className="ey">Agents</div>
        <h2>{rules ? (rules.stopped ? 'Spending stopped' : rules.permit === 'pending' ? '1 request waiting' : 'Active') : 'Loading…'}</h2>
        <p className="muted">{rules ? `${rules.agent} · ${rules.perPayment.toLocaleString('en-US')} sats/tx · ${rules.daily.toLocaleString('en-US')} sats/day` : 'Checking agent policies…'}</p>
        <div className="acts"><button onClick={()=>go({name:'agents'})}>Manage agents</button></div>
      </article>
    </section></div>;
}
