// Standalone offline test: bun --no-install scripts/bmp-d3b-e2e.ts <bmp checkout>
// Set TEMP/TMP/TMPDIR to private scratch. Nothing is broadcast or retained.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { MerklePath, P2PKH, Transaction } from '@bsv/sdk';
import { initVault } from '../src/vault';
import { negotiate, pay, deliver, type D3bAgreement, type D3bPayment } from './bmp-d3b-agreement';

assert.equal(process.argv.length, 3, 'provide the pinned BMP checkout');
const bmp = resolve(process.argv[2]);
const venv = join(bmp, 'poc/.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-C', bmp, ...args], {encoding:'utf8', timeout:5000}).trim();
assert.equal(git('rev-parse','HEAD'), 'a5a2509cac513935f830ea834e24aeeb60b1c860');
assert.equal(git('status','--porcelain','--untracked-files=all','--','poc'), '');
const root = mkdtempSync(join(tmpdir(), 'd3b-e2e-'));
process.env.DOGFOOD_WALLET_DIR = join(root,'unused-default');
const deny = (): never => { throw Error('offline test: fetch forbidden'); };
globalThis.fetch = Object.assign(deny, {preconnect:deny});
try {
  const {address} = initVault(join(root,'requester'));
  initVault(join(root,'provider'));
  const a = await negotiate(root);
  const parent = Transaction.fromHex('0100000001'+'ab'.repeat(32)+'0000000000ffffffff010100000000000000015100000000');
  parent.outputs = [{satoshis:1100, lockingScript:new P2PKH().lock(address)}];
  const rawTx = parent.toHex(), txid = Transaction.fromHex(rawTx).id('hex');
  const path = new MerklePath(101, [[{offset:0,hash:'bc'.repeat(32)}, {offset:1,hash:txid,txid:true}]]);
  const p = await pay(root,a,{satoshis:1100,vout:0,txid,rawTx,merklePathHex:path.toHex()});
  assert.equal(p.status,'signed-not-broadcast');
  const receivedAt = Math.floor(Date.now()/1000);
  const request = (a:D3bAgreement,p:D3bPayment) => ({history:a.history,rawTx:p.rawTx,envelopeHex:p.envelopeHex,receivedAt});
  function python(stage:string, req:ReturnType<typeof request>, checkedAt:number, closeout?:unknown) {
    return JSON.parse(execFileSync(venv,['-IB',join(import.meta.dir,'bmp-d3b-e2e-fixture.py'),bmp,stage,join(root,'fixture.sqlite')],{
      encoding:'utf8',timeout:10000,input:JSON.stringify({request:req, parent:rawTx, checkedAt, closeout}),
    }));
  }
  function verdict(actual: ReturnType<typeof python>, authorized:boolean, revision:number) {
    assert.deepEqual(actual,{status:'CURRENT',reason:'zero-conf',paymentId:p.paymentId,feeSats:100,parentHeight:101,
      authorized,revision,checkedAt:receivedAt+revision-1});
  }
  verdict(python('qualify',request(a,p),receivedAt),false,1);
  let rechecks = 0;
  const signed = await deliver(root,a,p,async (agreement,payment) => {
    ++rechecks;
    const result = python('authorize',request(agreement,payment),receivedAt+1);
    verdict(result,true,2);
    return result;
  });
  assert.equal(rechecks,1);
  assert.deepEqual(python('closeout',request(a,p),Math.floor(Date.now()/1000),signed),{verified:true});
  console.log('PASS offline D3B: signed payment; C2/C4/C5 CURRENT zero-conf revisions 1→2; Python verified signed DELIVER and accepted RECEIPT.');
} finally { rmSync(root,{recursive:true,force:true}); }
