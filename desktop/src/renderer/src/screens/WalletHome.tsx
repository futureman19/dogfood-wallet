import {useNav} from '../App';
import './installation.css';
import './wallet.css';
type WalletBackupStatus = { savedAt: string; changesBehind: number };

export function WalletHome({backup, folder, address}: {backup: WalletBackupStatus | null; folder: string | null; address:string|null}) {
  const {go}=useNav();
  return <div className="installation wallet-view"><div className="ey">Wallet · Everyday vault</div><h1>Your wallet</h1>
    <p className="folder">Address: {address}</p>
    <section className="settings-grid"><article className="panel">
      <div className="ey-row"><span className="ey">Backup</span><span className={'state ' + (backup?.changesBehind === 0 ? 'ok' : 'wait')}>{!backup ? 'No backup on record' : backup.changesBehind === 0 ? 'Backup is up to date' : `${backup.changesBehind} ${backup.changesBehind === 1 ? 'change' : 'changes'} behind`}</span></div>
      {backup !== null && <><h2>One file for everything</h2><p className="muted">Last saved {new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric'}).format(new Date(backup.savedAt))} to {folder}. It holds this wallet; Box keys are not in it yet.</p></>}
      <button onClick={()=>go({name:'backup-wallet'})}>Back up again</button>
    </article><article className="panel"><div className="ey">Box keys</div><h2>Box keys keep their own backups for now</h2><p className="muted">Every Box still has its own backup on its page. A later update moves Box keys into the wallet backup.</p></article></section></div>;
}
