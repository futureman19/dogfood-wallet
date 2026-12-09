import {test,expect} from 'bun:test';
import {initialRules as p,applyRule,examplePayment as proof,consumeFixturePermit,recordFixturePayment} from '../src/shared/safety';
test('allow is not payment or a policy change; terminal decisions have no retry',()=>{
 const permit=applyRule(p,'allowOnce');expect(permit).toMatchObject({approved:['Records Desk'],daily:1800,perPayment:400,today:210,used:630,permit:'available'});
 const withdrawn=applyRule(permit,'withdraw');expect(()=>applyRule(withdrawn,'allowOnce')).toThrow();expect(()=>applyRule(withdrawn,'withdraw')).toThrow();expect(()=>applyRule(applyRule(p,'denyOnce'),'allowOnce')).toThrow();expect(()=>applyRule(applyRule(p,'stop'),'allowOnce')).toThrow();
 expect(()=>applyRule(applyRule(p,'denyRaise'),'raise')).toThrow();expect(()=>applyRule(applyRule(p,'denyRecipient'),'add')).toThrow();
});
test('only one matching example payment consumes a permission',()=>{
 const available=applyRule(p,'allowOnce'),matching={...proof,permitId:p.permitId};
 for(const mismatch of [proof,{...matching,recipient:p.archive},{...matching,confirmed:false},{...matching,amount:1}]) expect(()=>recordFixturePayment(available,mismatch)).toThrow();
 const recorded=recordFixturePayment(available,matching);expect(recorded).toMatchObject({permit:'used',receipt:matching});expect(()=>recordFixturePayment(recorded,matching)).toThrow();expect(()=>applyRule(recorded,'withdraw')).toThrow();
 const consume=(s:Parameters<typeof consumeFixturePermit>[0],id:string)=>consumeFixturePermit(s,id,p.candidate,p.amount,proof);
 expect(()=>consume('available','different')).toThrow();const used=consume('available',proof.permitId);expect(used).toBe('used');expect(()=>consume(used,proof.permitId)).toThrow();expect(()=>consume('withdrawn',proof.permitId)).toThrow();
});
