import type { ReactNode } from 'react';
import wordmark from '../../../../site/public/dogfood-wordmark.png';
import bowl from '../../../../site/public/cyber-bowl.png';
import './desk-shell.css';
import './box-desk.css';
const icons = [
<svg key="0" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H18a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z"/><path d="M3 8h15"/><path d="M15.5 13.5h2"/></svg>,
<svg key="1" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z"/></svg>,
<svg key="2" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8l8-4 8 4-8 4z"/><path d="M4 8v8l8 4 8-4V8"/><path d="M12 12v8"/></svg>,
<svg key="3" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/></svg>,
<svg key="4" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.6 5.3 3.6 8.5s-1 6.1-3.6 8.5c-2.6-2.4-3.6-5.3-3.6-8.5s1-6.1 3.6-8.5z"/></svg>,
<svg key="5" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="12" height="16" rx="1.5"/><path d="M14.5 12h.01"/></svg>,
<svg key="6" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v12H4z"/><path d="M8 10h8M8 14h5"/></svg>];
const items = ['Wallet','Agents','BoxSV','Settings','Gryd','Access & payments','Makers'];
const destinations = ['wallet','agents','boxes','settings','gryd','access','makers'] as const;
export function DeskShell({children,ready,section,onSection,collection,broadcast,onLock}:{children:ReactNode;ready:boolean;section:string;onSection:(name:NonNullable<typeof destinations[number]>|'safety')=>void;collection:string;broadcast:boolean;onLock?:()=>void}) {
  const link=(label:string,i:number)=>{const target=destinations[i];return <button key={label} type="button" className={'rail-link'+(i>=4?' soon':'')} disabled={!ready || !target} aria-current={ready && (section===label || (label==='Agents' && section==='Safety'))?'page':undefined} onClick={()=>target && onSection(target)}>{icons[i]}{label}{i>=4 && <span className="tag-soon">Soon</span>}</button>};
  return <div className="desk"><a className="skip" href="#desk-main">Skip to content</a><header className="mast"><div className="brand"><img alt="Dogfood" src={wordmark}/><span className="brand-wallet">Wallet</span></div><div style={{display:'flex',alignItems:'center',gap:8}}><span className={broadcast?'vault-chip broadcast-on':'vault-chip'}><img alt="" src={bowl}/><span className="dot"/><small>{broadcast?'Sending is ON: Box moves and BSV payments go to the real BSV network (mainnet)':'Signs only'}</small></span>{ready && onLock && <button type="button" className="vault-chip" style={{cursor:'pointer',padding:'0 12px'}} onClick={onLock}>Lock</button>}</div></header><nav className="rail" aria-label="Main navigation">{items.slice(0,4).map(link)}<div className="rail-group">Coming soon</div>{items.slice(4).map((s,i)=>link(s,i+4))}</nav><main id="desk-main" tabIndex={-1}>{children}</main><footer className="foot">{collection} Keys stay on this device, except in the backups you save.</footer></div>;
}