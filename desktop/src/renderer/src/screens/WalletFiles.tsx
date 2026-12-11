import {useState} from 'react';
import {api} from '../api';
import {ErrorBox} from '../ui';
import type {WalletView} from '../../../shared/api';

const headings = {again:'Back up again',saved:'Backup is up to date',file:'Restore your wallet',password:'Enter the password for this backup',wrong:'That password did not open the file',restored:'Wallet restored'};
const filter = [{name:'Wallet backup', extensions:['boxw']}];
export function WalletFiles({backup,wallet,update,done}:{backup:boolean;wallet:WalletView;update:(w:WalletView)=>void;done:()=>void}) {
  const [page,setPage]=useState<keyof typeof headings>(backup?'again':'file');
  const [path,setPath]=useState(''),[password,setPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[boxes,setBoxes]=useState(0);
  const record=wallet.backup;
  const run=async (f:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError(null);try{await f();}catch(e){setError(e);}finally{setBusy(false);}};
  const date=new Date(); const filename=`dogfood-wallet-backup-${date.getFullYear()}${String(date.getMonth()+1).padStart(2,'0')}${String(date.getDate()).padStart(2,'0')}.boxw`;
  const pick=()=>run(async()=>{const chosen=backup?await api.invoke('pickSavePath',{defaultName:filename,filters:filter}):await api.invoke('pickOpenPath',{filters:filter});if(chosen)setPath(chosen.path);});
  const save=()=>run(async()=>{const saved=await api.invoke('backupWallet',{path});update({...wallet,backup:{...saved,folder:saved.path.replace(/[^\\/]+$/,'').replace(/[\\/]$/,'')}});setPage('saved');});
  const restore=()=>run(async()=>{let result;try{const call=api.invoke('restoreWallet',{backupPath:path,password});setPassword('');result=await call;}catch(e){setPassword('');setPage('file');setError(e);return;}if('wrongPassword' in result)setPage('wrong');else if('refusal' in result){setPage('file');setError(new Error(result.refusal));}else{update(result.status);setBoxes(result.boxes);setPage('restored');}});
  const field=(label:string,value:string)=><div className="field"><label>{label}</label><span className="value readonly">{value}</span></div>;
  return <div className="installation wallet-view"><div className="ey">{backup?'Wallet · Backup':'Welcome · Restore'+(page==='file'?'':page==='restored'?' · Done':' · Password')}</div><h1>{headings[page]}</h1><section className="panel form-panel">
    {page==='again'&&<><p>{record?`Your backup from ${new Date(record.savedAt).toLocaleDateString('en-US',{month:'short',day:'numeric'})} is ${record.changesBehind===0?'up to date':`${record.changesBehind} ${record.changesBehind===1?'change':'changes'} behind`}. Save a fresh copy to bring it up to date.`:'No backup is on record for this wallet. Save a copy now.'}</p>{field('Backup file',path.split(/[\\/]/).pop()||filename)}{field('Save to',path.replace(/[^\\/]+$/,''))}<div className="acts"><button className="btn ghost" disabled={busy} onClick={pick}>Choose a folder…</button><button className="btn primary" disabled={busy||!path} onClick={save}>Save a fresh copy</button></div><p className="aside">Older copies still open this wallet. Keep every copy as safe as the new one.</p></>}
    {page==='saved'&&record&&<><p className="ok-box">Saved today at {new Date(record.savedAt).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})} to {record.path}.</p><dl className="kv saved-inventory"><div><dt>Address</dt><dd>{wallet.address}</dd></div><div><dt>In this backup</dt><dd>It holds this wallet; Box keys are not in it yet.</dd></div></dl><button className="btn primary" onClick={done}>Done</button></>}
    {page==='file'&&<><p>Pick the backup file you saved on another computer or USB stick.</p>{field('Backup file',path)}<div className="acts"><button className="btn ghost" disabled={busy} onClick={pick}>Choose a file…</button><button className="btn primary" disabled={busy||!path} onClick={()=>{setError(null);setPage('password');}}>Continue</button></div></>}
    {page==='password'&&<form onSubmit={e=>{e.preventDefault();void restore();}}><p>The file does not open without it.</p><div className="field"><label htmlFor="restore-password">Password</label><input id="restore-password" autoComplete="off" type="password" value={password} onChange={e=>setPassword(e.target.value)}/></div><button className="btn primary" disabled={busy||!password}>Restore</button></form>}
    {page==='wrong'&&<><p className="warn-box">There is no reset. Try again, or use a copy of the backup you are sure about.</p><div className="acts"><button className="btn primary" onClick={()=>setPage('password')}>Try again</button><button className="btn ghost" onClick={()=>{setPath('');setPage('file');}}>Choose another file</button></div></>}
    {page==='restored'&&<><p className="ok-box">This computer now holds your wallet.</p><dl className="kv"><div><dt>Address</dt><dd>{wallet.address}</dd></div><div><dt>Boxes on record</dt><dd>{boxes}</dd></div></dl><p className="warn-box">Retire any other computer that still has this wallet, and take a new receive ID for your next Box.</p><button className="btn primary" onClick={done}>Open my wallet</button></>}
    {error!=null&&<ErrorBox error={error}/>}</section></div>;
}
