import {useEffect,useState} from 'react';
import {api} from '../api';
import {useNav} from '../App';
import type {BoxDto} from '../../../shared/types';
import type {Rules} from '../../../shared/safety';
import './installation.css';
import './wallet.css';
type WalletBackupStatus = { savedAt: string; changesBehind: number };

export function WalletHome({backup, folder, address}: {backup: WalletBackupStatus | null; folder: string | null; address:string|null}) {
  const {go}=useNav();
  const [boxes,setBoxes]=useState<BoxDto[]|null>(null);
  const [rules,setRules]=useState<Rules|null>(null);
  const [copiedAddr,setCopiedAddr]=useState(false);
  useEffect(()=>{
    api.invoke('listBoxes',undefined).then(setBoxes,()=>{});
    api.invoke('fixtureRules',undefined).then(setRules,()=>{});
  },[]);
  const sealedCount = boxes ? boxes.filter(b => b.state.phase === 'SEALED').length : 0;
  const openCount = boxes ? boxes.filter(b => b.state.phase === 'OPENED').length : 0;
  const copyAddress = () => {
    if (!address) return;
    navigator.clipboard?.writeText(address).catch(()=>{});
    setCopiedAddr(true);
    setTimeout(()=>setCopiedAddr(false), 2000);
  };
  return <div className="installation wallet-view"><div className="ey">Wallet · Everyday vault</div><h1>Your wallet</h1>
    <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',marginBottom:16}}>
      <p className="folder" style={{margin:0}}>Address: {address}</p>
      {address && <button type="button" onClick={copyAddress}>{copiedAddr ? 'Copied address' : 'Copy address'}</button>}
    </div>
    <section className="settings-grid" style={{marginBottom:16}}><article className="panel">
      <div className="ey-row"><span className="ey">Backup</span><span className={'state ' + (backup?.changesBehind === 0 ? 'ok' : 'wait')}>{!backup ? 'No backup on record' : backup.changesBehind === 0 ? 'Backup is up to date' : `${backup.changesBehind} ${backup.changesBehind === 1 ? 'change' : 'changes'} behind`}</span></div>
      {backup !== null && <><h2>One file for everything</h2><p className="muted">Last saved {new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric'}).format(new Date(backup.savedAt))} to {folder}. It holds this wallet; Box keys are not in it yet.</p></>}
      <button onClick={()=>go({name:'backup-wallet'})}>Back up again</button>
    </article><article className="panel"><div className="ey">Box keys</div><h2>Box keys keep their own backups for now</h2><p className="muted">Every Box still has its own backup on its page. A later update moves Box keys into the wallet backup.</p></article></section>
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
