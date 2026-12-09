// Offline policy rehearsal only. No interface to signing, payment or vault storage.
export type RuleAction = 'raise'|'lower'|'add'|'remove'|'stop';
export const initialRules = {
  vault:'Training', agent:'Courier', archive:'Records Desk', candidate:'Juniper Press',
  perPayment:400, daily:1800, lifetime:9000, today:210, used:630, held:75,
  approved:['Records Desk'], stopped:false, events:[] as string[], revision:0,
};
export type Rules = typeof initialRules;
export function applyRule(p:Rules, action:RuleAction):Rules {
  let change:Partial<Rules>, event:string;
  switch(action){
    case 'raise': case 'lower': {
      const daily=action==='raise'?2800:900;
      if(action==='raise'?p.daily>=daily:p.daily<=daily) throw Error('Limit already changed.');
      change={daily};event=`Daily limit set to ${daily.toLocaleString('en-US')} sats`;break;
    }
    case 'add': if(p.approved.includes(p.candidate)) throw Error('Already approved.'); change={approved:[...p.approved,p.candidate]};event=`${p.candidate} added to approved recipients`;break;
    case 'remove': if(!p.approved.length) throw Error('No approved recipients.');change={approved:p.approved.slice(1)};event=`${p.approved[0]} removed from approved recipients`;break;
    case 'stop': if(p.stopped) throw Error('Spending already stopped.');change={stopped:true};event='Spending stopped';break;
    default: throw Error('Unknown owner action.');
  }
  return {...p,...change,revision:p.revision+1,events:[event,...p.events]};
}
