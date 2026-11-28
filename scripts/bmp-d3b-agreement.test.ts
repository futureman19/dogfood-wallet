import { expect, test, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Transaction, P2PKH, MerklePath, ATOMIC_BEEF, BEEF_V1 } from '@bsv/sdk';
import { initVault } from '../src/vault';
import { decodeWire } from '../src/bmp-agent-wire';
import { checkPayWindow, negotiate, pay, deliver } from './bmp-d3b-agreement';

test('fresh retained pair, guarded no-change payment, durable receiver recheck before delivery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'd3b-offline-'));
  const offline = (): never => { throw Error('network forbidden'); };
  const net = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(offline,{preconnect:offline}));
  try {
    const {address} = initVault(join(root, 'requester'));
    const provider = initVault(join(root, 'provider')).address;
    const a = await negotiate(root);
    const messages = a.history.map(r => decodeWire(Buffer.from(r.envelopeHex, 'hex')));
    expect(messages.map(m => m.action)).toEqual(['ADVERTISE','ADVERTISE','REQUEST','OFFER','ACCEPT','ACCEPT_ACK']);
    expect(messages[3].payload.body.terms).toMatchObject({priceSats:1000,paymentAddress:provider,confirmationPolicy:'zero-conf'});
    await expect(negotiate(root)).rejects.toThrow();
    const tx = Transaction.fromHex('0100000001'+'ab'.repeat(32)+'0000000000ffffffff010100000000000000015100000000');
    tx.outputs = [{satoshis:1100, lockingScript:new P2PKH().lock(address)}];
    const rawTx = tx.toHex(), txid = Transaction.fromHex(rawTx).id('hex');
    const source = {satoshis:1100,vout:0,txid,rawTx, merklePathHex:new MerklePath(100,[[{offset:0,hash:'bc'.repeat(32)},{offset:1,hash:txid,txid:true}]]).toHex()};
    await expect(pay(root,a,{...source,merklePathHex:''})).rejects.toThrow();
    await expect(pay(root,a,{...source,satoshis:1101})).rejects.toThrow();
    const clock = spyOn(Date,'now');
    try {
      clock.mockReturnValue(messages[5].expires*1000);
      expect(()=>checkPayWindow(root,a)).not.toThrow();
      clock.mockReturnValue((messages[5].expires+1)*1000);
      expect(()=>checkPayWindow(root,a)).toThrow('expired');
      clock.mockReturnValue((messages[3].payload.body.terms.payBy+1)*1000);
      expect(()=>checkPayWindow(root,a)).toThrow('expired');
      await expect(pay(root,a,source)).rejects.toThrow('expired');
    } finally {clock.mockRestore();}
    const p = await pay(root,a,source);
    expect((await pay(root,a,source)).rawTx).toBe(p.rawTx);
    expect(p.feeSats).toBe(100);
    expect(Transaction.fromHex(p.rawTx).outputs.map(o=>o.satoshis)).toEqual([1000,0]);
    expect(decodeWire(Buffer.from(p.envelopeHex,'hex')).payload.body.atomicBeef).toBe(p.atomicBeef);
    const beef=Buffer.from(p.atomicBeef,'base64');
    expect(beef.readUInt32LE(0)).toBe(ATOMIC_BEEF);
    expect(beef.readUInt32LE(36)).toBe(BEEF_V1);
    const forged=structuredClone(a); forged.history[5].receivedAt=messages[5].expires+1;
    await expect(pay(root,forged,source)).rejects.toThrow('local agreement mismatch');
    const ok = {status:'CURRENT',reason:'zero-conf',authorized:true,paymentId:p.paymentId};
    for (const bad of [{status:'PENDING'}, {authorized:false}, {paymentId:'wrong'}])
      await expect(deliver(root,a,p,async()=>({...ok,...bad}))).rejects.toThrow();
    let checks=0;
    await expect(deliver(root,a,p,async()=>{checks++;return ok;},a.history[5].receivedAt-1)).rejects.toThrow('clock rollback');
    expect(checks).toBe(0);
    const d=await deliver(root,a,p,async()=>ok,a.history[5].receivedAt);
    expect(decodeWire(Buffer.from(d.deliverHex,'hex')).payload.from.address).toBe(provider);
    expect(decodeWire(Buffer.from(d.receiptHex,'hex')).payload.from.address).toBe(address);
    expect(net).not.toHaveBeenCalled();
  } finally { net.mockRestore(); rmSync(root,{recursive:true,force:true}); }
},30000);

for (const race of ['ACK expiry','controller refuses','requester stopped'] as const) {
  test(`final transaction signer denied: ${race}`,async()=>{
    const root=mkdtempSync(join(tmpdir(),'d3b-boundary-'));
    try {
      const {address}=initVault(join(root,'requester')); initVault(join(root,'provider'));
      const a=await negotiate(root), ack=decodeWire(Buffer.from(a.history[5].envelopeHex,'hex'));
      const tx=Transaction.fromHex('0100000001'+'ab'.repeat(32)+'0000000000ffffffff010100000000000000015100000000');
      tx.outputs=[{satoshis:1100,lockingScript:new P2PKH().lock(address)}];
      const rawTx=tx.toHex(),txid=Transaction.fromHex(rawTx).id('hex');
      const source={satoshis:1100,vout:0,txid,rawTx,merklePathHex:new MerklePath(100,[[{offset:0,hash:'bc'.repeat(32)},{offset:1,hash:txid,txid:true}]]).toHex()};
      const unlock=spyOn(P2PKH.prototype,'unlock'), sign=spyOn(Transaction.prototype,'sign'), clock=spyOn(Date,'now');
      try {
        const controller=()=>{
          if (!unlock.mock.calls.length) return;
          if (race==='ACK expiry') clock.mockReturnValue((ack.expires+1)*1000);
          if (race==='controller refuses') throw Error('controller refused');
          if (race==='requester stopped') writeFileSync(join(root,'requester','STOP_SPENDING'),'stop');
        };
        await expect(pay(root,a,source,controller)).rejects.toThrow(race==='ACK expiry'?'expired':race==='controller refuses'?'controller refused':'STOP_SPENDING');
        expect(unlock).toHaveBeenCalled(); expect(sign).not.toHaveBeenCalled();
      } finally {clock.mockRestore(); sign.mockRestore(); unlock.mockRestore();}
    } finally {rmSync(root,{recursive:true,force:true});}
  },30000);
}
