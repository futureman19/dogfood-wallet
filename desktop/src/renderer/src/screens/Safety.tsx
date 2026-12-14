import { useState,useEffect,type ReactNode } from 'react';
import {api} from '../api';
import type {Rules,RuleAction} from '../../../shared/safety';
import './safety.css';

import './agents.css';
import './safety-layout.css';
const n=(x:number)=>x.toLocaleString('en-US');
type AgentProfile = { id: string; name: string; perPayment: number; daily: number; paused: boolean; recipients: string[] };
type Page='agents'|'request'|'permit'|'revoked'|'denied'|'receipt'|'safety'|'stop'|'stopped'|'hold'|'raise'|'raised'|'limit'|'limited'|'allowlist'|'recipient'|'added'|'removed';
const AGENTS_STORAGE_KEY = 'dogfood:agent-profiles:v1';
function loadSavedAgents(): AgentProfile[] | null {
  try {
    const raw = localStorage.getItem(AGENTS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length ? parsed : null;
  } catch { return null; }
}
function saveAgents(list: AgentProfile[]): void {
  try { localStorage.setItem(AGENTS_STORAGE_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

export function Safety({initial}:{initial:'safety'|'agents'}){
 const [p,set]=useState<Rules|null>(null),[page,go]=useState<Page>(initial),[error,fail]=useState(''),[busy,lock]=useState(false);
 const [agents,setAgentsState]=useState<AgentProfile[]>([]);
 const setAgents=(updater: AgentProfile[] | ((prev: AgentProfile[]) => AgentProfile[]))=>{
   setAgentsState((prev)=>{
     const next = typeof updater === 'function' ? updater(prev) : updater;
     saveAgents(next);
     return next;
   });
 };
 const [creating,setCreating]=useState(false);
 const [editingId,setEditingId]=useState<string|null>(null);
 const [copiedId,setCopiedId]=useState<string|null>(null);
 const [newName,setNewName]=useState('');
 const [newPerTx,setNewPerTx]=useState('500');
 const [newDaily,setNewDaily]=useState('2000');
 useEffect(()=>{api.invoke('fixtureRules',undefined).then((rules)=>{
   set(rules);
   setAgentsState((prev)=>{
     if (prev.length) return prev;
     const saved = loadSavedAgents();
     if (saved) return saved;
     const init = [{id:'default',name:rules.agent,perPayment:rules.perPayment,daily:rules.daily,paused:rules.stopped,recipients:rules.approved}];
     saveAgents(init);
     return init;
   });
 },e=>fail(String(e)));},[]);
 useEffect(()=>{document.querySelector('#desk-main')?.scrollTo(0,0)},[page]);
 if(!p)return <p role="status">{error||'Opening spending rules…'}</p>;
 const {vault:v,agent:a,candidate:c,daily,perPayment,approved}=p;
 const nav=(label:string,target:Page)=><button className={'btn '+(target==='stop'?'danger':target==='request'||page==='stopped'?'primary':page==='request'?'text':'ghost')} onClick={()=>go(target)}>{label}</button>;
 const decide=(label:string,action:RuleAction,target:Page)=><button className={'btn '+(action==='stop'?'danger':action.startsWith('deny')?'danger-ghost':'primary')} disabled={busy} onClick={async()=>{lock(true);try{set(await api.invoke('fixtureDecision',{action,revision:p.revision}));go(target)}catch(e){fail(String(e))}finally{lock(false)}}}>{label}</button>;
 const link=(label:string,target:Page)=><a href={'#'+target} onClick={e=>{e.preventDefault();go(target)}}>{label}</a>;
 const examples=<>{!p.deniedRecipient&&!p.acceptedRecipient&&!approved.includes(c)&&<p>{link('See an example recipient request','recipient')}</p>}{!p.deniedRaise&&!p.acceptedRaise&&daily<2800&&<p>{link('See an example limit request','raise')}</p>}</>;
 const receipt=p.receipt??p.exampleReceipt;
 let title:string,eye='Safety',body:ReactNode,actions:ReactNode;
 switch(page){
 case 'agents':
   eye='Agents · Limits & Requests';title='Your agents';
   body=<>
     <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:12,flexWrap:'wrap',marginBottom:14}}>
       <p className="muted" style={{margin:0}}>Each agent has its own spending limits and recipient rules. Global emergency stop lives in Settings.</p>
       <button className="btn primary" onClick={()=>setCreating(v=>!v)}>{creating?'Cancel':'+ Create agent'}</button>
     </div>
     {creating && (
       <div className="panel" style={{marginBottom:16}}>
         <h3>New agent</h3>
         <div className="row" style={{marginTop:10}}>
           <label style={{flex:1,minWidth:160}}>Name<input value={newName} onChange={e=>setNewName(e.target.value)} placeholder="e.g. Research Bot" style={{width:'100%',marginTop:4}} /></label>
           <label style={{width:140}}>Per payment (sats)<input type="number" min={1} value={newPerTx} onChange={e=>setNewPerTx(e.target.value)} style={{width:'100%',marginTop:4}} /></label>
           <label style={{width:140}}>Daily limit (sats)<input type="number" min={1} value={newDaily} onChange={e=>setNewDaily(e.target.value)} style={{width:'100%',marginTop:4}} /></label>
         </div>
         <div className="actions">
           <button className="btn primary" disabled={!newName.trim()} onClick={()=>{
             const per = Math.max(1, Number(newPerTx) || 500);
             const day = Math.max(per, Number(newDaily) || 2000);
             setAgents(list=>[...list,{id:`agent-${Date.now()}`,name:newName.trim(),perPayment:per,daily:day,paused:false,recipients:[]}]);
             setNewName('');setCreating(false);
           }}>Save agent</button>
         </div>
       </div>
     )}
     <div style={{display:'grid',gap:12,marginBottom:18}}>
       {agents.map((ag)=>(
         <div key={ag.id} className="panel" style={{margin:0,padding:'16px 20px'}}>
           <div className="row" style={{justifyContent:'space-between'}}>
             <strong>{ag.name}</strong>
             <span className="pill">{p.stopped || ag.paused ? 'Paused' : 'Active'}</span>
           </div>
           <p className="muted small" style={{margin:'6px 0 10px'}}>
             Per payment: <strong>{n(ag.perPayment)} sats</strong> · Daily limit: <strong>{n(ag.daily)} sats</strong> · Recipients: {ag.recipients.length ? ag.recipients.join(', ') : 'None (fail-closed)'}
           </p>
           <div className="actions" style={{marginTop:8}}>
             <button className="btn ghost" onClick={()=>setAgents(list=>list.map(x=>x.id===ag.id?{...x,paused:!x.paused}:x))}>{ag.paused?'Resume agent':'Pause agent'}</button>
             <button className="btn ghost" onClick={()=>setEditingId(editingId===ag.id?null:ag.id)}>{editingId===ag.id?'Done':'Edit limits'}</button>
             <button className="btn ghost" onClick={()=>{
               const cfg = JSON.stringify({ mcpServers: { [`dogfood-${ag.name.toLowerCase().replace(/[^a-z0-9]+/g,'-')}`]: { command: "bun", args: ["src/cli.ts", "mcp"], env: { DOGFOOD_AGENT_NAME: ag.name } } } }, null, 2);
               navigator.clipboard?.writeText(cfg).catch(()=>{});
               setCopiedId(ag.id);
               setTimeout(()=>setCopiedId(id=>id===ag.id?null:id), 2000);
             }}>{copiedId===ag.id?'Copied MCP config':'Copy MCP config'}</button>
             {ag.id==='default' && <>{nav('Training rules','safety')}{link('Approved recipients →','allowlist')}</>}
           </div>
           {editingId===ag.id && (
             <div className="row" style={{marginTop:12,paddingTop:12,borderTop:'1px solid var(--line)'}}>
               <label style={{width:150}}>Per payment (sats)<input type="number" min={1} value={ag.perPayment} onChange={e=>setAgents(list=>list.map(x=>x.id===ag.id?{...x,perPayment:Math.max(1,Number(e.target.value)||1)}:x))} style={{width:'100%',marginTop:4}} /></label>
               <label style={{width:150}}>Daily limit (sats)<input type="number" min={1} value={ag.daily} onChange={e=>setAgents(list=>list.map(x=>x.id===ag.id?{...x,daily:Math.max(x.perPayment,Number(e.target.value)||1)}:x))} style={{width:'100%',marginTop:4}} /></label>
             </div>
           )}
         </div>
       ))}
     </div>
     <h2>{a} · Pending activity</h2>
     <p>{p.permit==='pending'?'One request needs your decision. Nothing has been paid.':'No payment request needs your decision.'}</p>
     <h2>One-time permissions</h2>
     <p>{p.permit==='available'?'One permission is available.':'No unused permissions in this example.'}</p>
   </>;
   actions=<>{p.permit==='pending'&&nav(`Read ${a}’s request`,'request')}{p.permit==='available'&&nav('Permission available','permit')}{p.permit==='withdrawn'&&nav('Permission withdrawn','revoked')}{p.permit==='denied'&&nav('Request denied','denied')}{receipt&&nav('See a used permission','receipt')}</>;break;
 case 'request':eye=`Agents · ${a}`;title='Allow one payment?';body=<article className="panel move-ticket agent-ticket"><span className="agent-stub">{a}</span><div className="request-body"><p className="agent-quote">“I need one report from {c}.”</p><dl><div><dt>Recipient</dt><dd>{c}</dd></div><div><dt>Payment</dt><dd><span className="amount">{p.amount}</span> sats, once, from {v}</dd></div></dl><p className="request-note"><strong>{approved.includes(c)?'Recipient approved.':'Exception.'}</strong> {approved.includes(c)?`${c} is on your list.`:`${c} is not on your list.`} This does not add it to the list or raise any spending limit.</p></div><span className="agent-stamp">Needs you</span></article>;actions=<>{!p.stopped&&decide('Allow this payment once','allowOnce','permit')}{decide('Deny request','denyOnce','denied')}{nav('Decide later','agents')}</>;break;
 case 'permit':eye='Agents / Permissions';title='Permission available';body=`${a} may use this permission once. Nothing has been paid. You can withdraw it while it is unused.`;actions=decide('Withdraw unused permission','withdraw','revoked');break;
 case 'revoked':eye='Agents / Permissions';title='Permission withdrawn';body=`${a} cannot use this permission. The recipient list and spending limits have not changed.`;break;
 case 'denied':eye='Agents / Requests';title='Request denied';body=`${a} was not given permission. No money moved.`;break;
 case 'receipt':eye='Agents / Example receipt';title='Permission used';body=receipt&&<><p>In this example, {a} paid {receipt.recipient} {receipt.amount} sats for one report.</p><p>Network fee: {receipt.fee} sats</p><p>The example record shows a matching confirmed payment. This permission cannot be used again. Confirmation proves payment, not the quality of the report.</p></>;break;
 case 'safety':eye=`Safety · ${v}`;title='Spending rules';body=<><span className="pill">{p.stopped?'Spending stopped':'Agent spending is on'}</span><section className="rule-grid">{[['One payment',p.perPayment,'sats'],['Today',p.today,`of ${n(daily)} sats`],['All time',p.used,`of ${n(p.lifetime)} sats`]].map(([k,x,u],i)=><article className="panel" key={k}><div className="ey">{k}</div><p className="limit-value"><span>{n(Number(x))}</span><span>{u}</span></p>{i?<div className="bar" role="progressbar" aria-label={String(k)} aria-valuemin={0} aria-valuemax={i===1?daily:p.lifetime} aria-valuenow={Number(x)}><i style={{width:`${Math.min(100,100*Number(x)/(i===1?daily:p.lifetime))}%`}}/></div>:<p>Up to, each payment</p>}{i===1&&daily>900&&link('Lower the daily limit →','limit')}</article>)}<article className="panel"><div className="ey">Allowed recipients</div><p className="recipient-value">{approved.join(', ')||'None'}{approved.length===1?' only':''}</p>{link('Inspect approved recipients →','allowlist')}</article></section><article className="panel"><h2>When the wallet cannot check a rule, it does not sign.</h2><div className="actions">{p.stopped?nav('Inspect spending stop','stopped'):nav('Stop spending','stop')}{!p.deniedRaise&&!p.acceptedRaise&&daily<2800&&nav('Review a limit change','raise')}{nav('Inspect uncertain payment','hold')}</div></article><article className="panel"><div className="ey">Recent safety events</div>{p.events.length?p.events.map((s,i)=><p key={i}>{s}</p>):<p>No changes recorded.</p>}</article></>;break;
 case 'stop':title='Stop new spending?';body='New spending requests will be blocked. This cannot undo a payment that has already been signed.';actions=<>{decide('Stop new spending now','stop','stopped')}{nav('Leave spending on','safety')}</>;break;
 case 'stopped':title='Spending stopped';body='No new payments may be signed. Already signed payments may still reach the network.';actions=nav('Check outstanding payment','hold');break;
 case 'hold':eye='Safety / Recovery';title='Do not retry this payment';body=`${a} · ${p.held} sats. The wallet may already have signed. Keep the payment record and your vault folder. New attempts against the same funds are blocked until the outcome is checked. A missing receipt is not proof of failure.`;break;
 case 'raise':eye='Safety / Owner decision';title='Raise the daily limit?';body=`${a} wants to raise ${v}’s daily spending limit from ${n(daily)} to 2,800 sats for future orders. This affects every agent using this vault, not just ${a}. The single-payment limit stays at ${n(perPayment)} sats.`;actions=<>{decide('Set daily limit to 2,800 sats','raise','raised')}{decide('Deny request','denyRaise','denied')}</>;break;
 case 'raised':eye='Safety / Decision';title='Daily limit raised';body=`${v}’s daily limit is now ${n(daily)} sats. No payment was made.`;break;
 case 'limit':eye='Safety / Owner decision';title='Lower the daily limit?';body=<><p>{v} · Daily spending: {n(daily)} → 900 sats. Already used today: {n(p.today)} sats.</p><p>This changes future payments, not past ones. Other limits and recipients stay the same.</p></>;actions=<>{decide('Set daily limit to 900 sats','lower','limited')}{nav('Keep current limit','safety')}</>;break;
 case 'limited':title='Daily limit changed';body=`${v} now allows up to ${n(daily)} sats per day. The single-payment and all-time limits have not changed.`;break;
 case 'allowlist':eye=`Safety / ${v}`;title='Approved recipients';body=approved.length?`${approved.length===1?`${approved[0]} is the only approved recipient.`:`Approved: ${approved.join(', ')}.`} Removing ${approved[0]} blocks future ordinary payments to it. No past payment changes.`:'No recipients remain approved for ordinary agent payments. An empty list is not permission to pay anyone.';actions=<>{approved.length>0&&<>{decide(`Remove ${approved[0]}`,'remove','removed')}{nav(`Keep ${approved[0]}`,'safety')}</>}</>;break;
 case 'recipient':eye='Safety / Owner decision';title=`Let ${a} pay ${c} again?`;body=`${a} wants ${c} added to ${v}’s approved recipients for future payments. This is not a one-time permission. Current limits still apply.`;actions=<>{decide(`Add ${c} to recipients`,'add','added')}{decide('Deny request','denyRecipient','denied')}</>;break;
 case 'added':eye='Safety / Decision';title='Recipient added';body=`${c} is now an approved recipient for ${v}. No payment was made.`;break;
 case 'removed':eye=`Safety / ${v}`;title='Recipient removed';body=approved.length?`Still approved: ${approved.join(', ')}. No past payment changes.`:'No recipients remain approved for ordinary agent payments. An empty list is not permission to pay anyone.';break;
 }
 const ticket=['stop','raise','limit','recipient'].includes(page);
 return <section className={'safety-view'+(ticket||page==='request'?' decision':'')} data-safety={page}>
   <small>Offline training policy · No real funds or permissions</small><div className="ey">{page==='raise'||page==='recipient'?'Agents / Example request':eye}</div><h1>{title}</h1>
   {page==='safety'?body:<>
     {page==='request'?<>{body}<p>{p.stopped&&<strong>Spending stopped. </strong>}Permission is not a payment. Stopped spending stays stopped.</p></>:
       <article className={ticket?'panel move-ticket agent-ticket':'panel'}>{ticket&&<><span className="agent-stub">{page==='raise'||page==='recipient'?a:v}</span><span className="agent-stamp">Needs you</span></>}{typeof body==='string'&&!ticket?<p className="notice-copy">{body}</p>:body}{!ticket&&actions&&<div className="actions">{actions}</div>}{page==='agents'&&examples}</article>}
    {(ticket||page==='request')&&actions&&<div className="actions">{actions}</div>}
   </>}{error&&<p role="alert">{error}</p>}</section>;
}
