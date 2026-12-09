import { useState,useEffect,type ReactNode } from 'react';
import {api} from '../api';
import type {Rules,RuleAction} from '../../../shared/safety';
import './safety.css';
const n=(x:number)=>x.toLocaleString('en-US');
type Page='safety'|'stop'|'stopped'|'hold'|'raise'|'raised'|'limit'|'limited'|'allowlist'|'recipient'|'added'|'removed';
export function Safety(){
 const [p,set]=useState<Rules|null>(null),[page,go]=useState<Page>('safety'),[error,fail]=useState(''),[busy,lock]=useState(false);
 useEffect(()=>{api.invoke('fixtureRules',undefined).then(set,e=>fail(String(e)));},[]);
 useEffect(()=>{document.querySelector('#desk-main')?.scrollTo(0,0)},[page]);
 if(!p)return <p role="status">{error||'Opening spending rules…'}</p>;
 const {vault:v,agent:a,candidate:c,daily,perPayment,approved}=p;
 const nav=(label:string,target:Page)=><button onClick={()=>go(target)}>{label}</button>;
 const decide=(label:string,action:RuleAction,target:Page)=><button disabled={busy} onClick={async()=>{lock(true);try{set(await api.invoke('fixtureDecision',{action,revision:p.revision}));go(target)}catch(e){fail(String(e))}finally{lock(false)}}}>{label}</button>;
 const back=nav('Back to spending rules','safety');
 let title:string,eye='Safety',body:ReactNode,actions:ReactNode;
 switch(page){
 case 'safety':eye=`Safety · ${v}`;title='Spending rules';body=<><span className="pill">{p.stopped?'Spending stopped':'Agent spending is on'}</span><section className="rule-grid">{[['One payment',p.perPayment,'sats'],['Today',p.today,`of ${n(daily)} sats`],['All time',p.used,`of ${n(p.lifetime)} sats`]].map(([k,x,u],i)=><article className="panel" key={k}><div className="ey">{k}</div><strong>{n(Number(x))}</strong> {u}{i?<progress value={Number(x)} max={i===1?daily:p.lifetime}/>:<p>Up to, each payment</p>}</article>)}<article className="panel"><div className="ey">Allowed recipients</div><h2>{approved.join(', ')||'None'}{approved.length===1?' only':''}</h2>{nav('Inspect approved recipients →','allowlist')}</article></section><article className="panel"><h2>When the wallet cannot check a rule, it does not sign.</h2><div className="actions">{p.stopped?nav('Inspect spending stop','stopped'):nav('Stop spending','stop')}{daily<2800&&nav('Review a limit change','raise')}{daily>900&&nav('Lower the daily limit','limit')}{nav('Inspect uncertain payment','hold')}</div></article><article className="panel"><div className="ey">Recent safety events</div>{p.events.length?p.events.map((s,i)=><p key={i}>{s}</p>):<p>No changes recorded.</p>}</article></>;break;
 case 'stop':title='Stop new spending?';body='New spending requests will be blocked. This cannot undo a payment that has already been signed.';actions=<>{decide('Stop new spending now','stop','stopped')}{nav('Leave spending on','safety')}</>;break;
 case 'stopped':title='Spending stopped';body='No new payments may be signed. Already signed payments may still reach the network.';actions=nav('Check outstanding payment','hold');break;
 case 'hold':eye='Safety / Recovery';title='Do not retry this payment';body=`${a} · ${p.held} sats. The wallet may already have signed. Keep the payment record and your vault folder. New attempts against the same funds are blocked until the outcome is checked. A missing receipt is not proof of failure.`;break;
 case 'raise':eye='Safety / Owner decision';title='Raise the daily limit?';body=`${a} wants to raise ${v}’s daily spending limit from ${n(daily)} to 2,800 sats for future orders. This affects every agent using this vault, not just ${a}. The single-payment limit stays at ${n(perPayment)} sats.`;actions=<>{decide('Set daily limit to 2,800 sats','raise','raised')}{nav('Keep current limit','safety')}</>;break;
 case 'raised':eye='Safety / Decision';title='Daily limit raised';body=`${v}’s daily limit is now ${n(daily)} sats. No payment was made.`;break;
 case 'limit':eye='Safety / Owner decision';title='Lower the daily limit?';body=<><p>{v} · Daily spending: {n(daily)} → 900 sats. Already used today: {n(p.today)} sats.</p><p>This changes future payments, not past ones. Other limits and recipients stay the same.</p></>;actions=<>{decide('Set daily limit to 900 sats','lower','limited')}{nav('Keep current limit','safety')}</>;break;
 case 'limited':title='Daily limit changed';body=`${v} now allows up to ${n(daily)} sats per day. The single-payment and all-time limits have not changed.`;break;
 case 'allowlist':eye=`Safety / ${v}`;title='Approved recipients';body=approved.length?`${approved.length===1?`${approved[0]} is the only approved recipient.`:`Approved: ${approved.join(', ')}.`} Removing ${approved[0]} blocks future ordinary payments to it. No past payment changes.`:'No recipients remain approved for ordinary agent payments. An empty list is not permission to pay anyone.';actions=<>{approved.length>0&&<>{decide(`Remove ${approved[0]}`,'remove','removed')}{nav(`Keep ${approved[0]}`,'safety')}</>}{!approved.includes(c)&&nav(`Review adding ${c}`,'recipient')}</>;break;
 case 'recipient':eye='Safety / Owner decision';title=`Let ${a} pay ${c} again?`;body=`${a} wants ${c} added to ${v}’s approved recipients for future payments. This is not a one-time permission. Current limits still apply.`;actions=<>{decide(`Add ${c} to recipients`,'add','added')}{nav('Keep current recipients','allowlist')}</>;break;
 case 'added':eye='Safety / Decision';title='Recipient added';body=`${c} is now an approved recipient for ${v}. No payment was made.`;break;
 case 'removed':eye=`Safety / ${v}`;title='Recipient removed';body=approved.length?`Still approved: ${approved.join(', ')}. No past payment changes.`:'No recipients remain approved for ordinary agent payments. An empty list is not permission to pay anyone.';break;
 }
 return <section className="safety-view" data-safety={page}><small>Offline training policy · No real funds or permissions</small><div className="ey">{eye}</div><h1>{title}</h1>{page==='safety'?body:<article className="panel">{body}<div className="actions">{actions}</div></article>}{page!=='safety'&&back}{error&&<p role="alert">{error}</p>}</section>;
}
