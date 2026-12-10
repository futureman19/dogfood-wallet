import {test, expect} from 'bun:test';
import {walletActivity} from '../src/main/wallet-activity';
function harness() {
  const h = {unlocked:true, seconds:60, touches:0, polls:0, stopped:false, tick:()=>{}};
  const activity=walletActivity({status:()=>({unlocked:h.unlocked}),touch:()=>{h.touches++;}},()=>{h.polls++;return h.seconds;},(tick,ms)=>{expect(ms).toBe(30_000);h.tick=tick;return ()=>{h.stopped=true;};});
  return {h,activity};
}
test('dispatched bridge call touches an unlocked store',()=>{const {h,activity}=harness(); activity.bridgeCall();expect(h.touches).toBe(1);});
test('only a system idle reading below sixty seconds touches',()=>{const {h,activity}=harness();activity.start();h.tick();expect(h.touches).toBe(0);h.seconds=59;h.tick();expect(h.touches).toBe(1);});
test('locked wallet ignores both signals, even an already queued timer',()=>{const {h,activity}=harness();activity.start();h.unlocked=false;activity.stop();h.seconds=0;h.tick();activity.bridgeCall();expect(h.stopped).toBe(true);expect(h.polls).toBe(0);expect(h.touches).toBe(0);});
test('without bridge use or recent input the store deadline is not extended',()=>{const {h,activity}=harness();activity.start();for(let i=0;i<30;i++) h.tick();expect(h.polls).toBe(30);expect(h.touches).toBe(0);});
