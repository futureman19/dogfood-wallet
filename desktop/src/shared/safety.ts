// Offline policy rehearsal only. No interface to signing, payment or vault storage.
export type RuleAction = 'raise'|'lower'|'add'|'remove'|'stop'|'allowOnce'|'denyOnce'|'withdraw'|'denyRaise'|'denyRecipient';
type Permit = 'pending'|'available'|'withdrawn'|'denied'|'used';
type PaymentEvidence = {permitId:string;recipient:string;amount:number;fee:number;confirmed:boolean};
export const examplePayment:PaymentEvidence = { permitId:'example-report', recipient:'Juniper Press', amount:250, fee:5, confirmed:true };
// Only matching offline evidence consumes a permit. This is not a renderer action.
export function consumeFixturePermit(status:Permit,id:string,recipient:string,amount:number,evidence:typeof examplePayment):Permit {
  if(status!=='available'||!evidence.confirmed||evidence.permitId!==id||evidence.recipient!==recipient||evidence.amount!==amount) throw Error('No matching unused permission.');
  return 'used';
}
export const initialRules = {
  vault:'Training', agent:'Courier', archive:'Records Desk', candidate:'Juniper Press',
  perPayment:400, daily:1800, lifetime:9000, today:210, used:630, held:75,
  approved:['Records Desk'], stopped:false, events:[] as string[], revision:0,
  permit:'pending' as Permit, permitId:'current-report', amount:250, deniedRaise:false, deniedRecipient:false,
  // A separate historical example, never evidence of use of the outstanding request.
  exampleReceipt:consumeFixturePermit('available','example-report','Juniper Press',250,examplePayment)==='used'?examplePayment:null,
  receipt:null as PaymentEvidence|null, acceptedRaise:false, acceptedRecipient:false,
};
export type Rules = typeof initialRules;
export function recordFixturePayment(p:Rules,evidence:PaymentEvidence):Rules {
  const permit=consumeFixturePermit(p.permit,p.permitId,p.candidate,p.amount,evidence);
  return {...p,permit,receipt:{...evidence},revision:p.revision+1};
}
export function applyRule(p:Rules, action:RuleAction):Rules {
  let change:Partial<Rules>, event:string;
  switch(action){
    case 'allowOnce': case 'denyOnce':
      if(p.permit!=='pending') throw Error('Request already decided.');
      if(action==='allowOnce'&&(p.stopped||p.amount>p.perPayment||p.today+p.amount>p.daily||p.used+p.amount>p.lifetime)) throw Error('Permission is not a payment. Stopped spending stays stopped.');
      change={permit:action==='allowOnce'?'available':'denied'}; event=action==='allowOnce'?'One-time permission available':'Payment request denied';break;
    case 'withdraw': if(p.permit!=='available') throw Error('No unused permission.'); change={permit:'withdrawn'};event='Permission withdrawn';break;
    case 'denyRaise': if(p.deniedRaise||p.acceptedRaise||p.daily>=2800) throw Error('Request already decided.');change={deniedRaise:true};event='Limit request denied';break;
    case 'denyRecipient': if(p.deniedRecipient||p.acceptedRecipient||p.approved.includes(p.candidate)) throw Error('Request already decided.');change={deniedRecipient:true};event='Recipient request denied';break;
    case 'raise': case 'lower': {
      const daily=action==='raise'?2800:900;
      if(action==='raise'&&p.deniedRaise) throw Error('Request already denied.');
      if(action==='raise'?p.daily>=daily:p.daily<=daily) throw Error('Limit already changed.');
      if(action==='raise'&&p.acceptedRaise) throw Error('Request already decided.');
      change={daily,acceptedRaise:p.acceptedRaise||action==='raise'};event=`Daily limit set to ${daily.toLocaleString('en-US')} sats`;break;
    }
    case 'add': if(p.deniedRecipient||p.acceptedRecipient||p.approved.includes(p.candidate)) throw Error('Request already decided.'); change={acceptedRecipient:true,approved:[...p.approved,p.candidate]};event=`${p.candidate} added to approved recipients`;break;
    case 'remove': if(!p.approved.length) throw Error('No approved recipients.');change={approved:p.approved.slice(1)};event=`${p.approved[0]} removed from approved recipients`;break;
    case 'stop': if(p.stopped) throw Error('Spending already stopped.');change={stopped:true};event='Spending stopped';break;
    default: throw Error('Unknown owner action.');
  }
  return {...p,...change,revision:p.revision+1,events:[event,...p.events]};
}
