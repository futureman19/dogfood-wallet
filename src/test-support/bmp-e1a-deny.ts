// Only loaded in isolated Bun children. Exit, rather than throw: a handler's catch
// (or ignored promise) must never turn a forbidden attempt into a passing test.
import { mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vault from '../vault';
import { Transaction } from '@bsv/sdk';

function deny(): never { process.exit(86); }
const realLoad = vault.loadVault;
mock.module('../vault', () => ({ ...vault,
  loadVault(root: string) {
    if (process.env.BMP_TEST_SIGN !== '1' || typeof root !== 'string' ||
        resolve(root) !== resolve(process.env.DOGFOOD_BMP_DISPOSABLE_DIR!)) deny();
    return realLoad(root);
  },
  initVault: deny, killVault: deny, statusVault: deny, allowDestination: deny, updatePolicyCap: deny,
}));

// Some unrelated tools import these modules at startup. Preserve their export
// names, but do not evaluate production top-level code or allow a single call.
const scanner = new Bun.Transpiler({ loader: 'ts' });
for (const name of ['bmp-agreement','bmp-payment','bmp-payment-tx','bmp-payment-tx-wire',
  'send','utxo-treasury','payment-guard','btc','doge','evm','solana','allowance','fund-request',
  'x402-delegate','x402-pay','bridge-funded','agent-message-send']) {
  const path = resolve(import.meta.dir,'..',name+'.ts');
  const names = scanner.scan(readFileSync(path,'utf8')).exports;
  mock.module(path, () => Object.fromEntries(names.map(n => [n,deny])));
}
Bun.plugin({ name:'deny D3 scripts (including import-only runners)', setup(build) {
  build.onLoad({filter:/[\\/]scripts[\\/]bmp-d3[^\\/]*\.ts$/}, deny);
}});
Transaction.prototype.sign = deny;
Transaction.prototype.broadcast = deny;
globalThis.fetch = Object.assign(deny,{preconnect:deny});
for (const [target, names] of [
  [globalThis,['WebSocket']], [Bun,['connect','listen','serve','spawn','spawnSync']],
  [require('node:http'),['request','get']], [require('node:https'),['request','get']],
  [require('node:net').Socket.prototype,['connect']], [require('node:tls'),['connect']],
  [require('node:child_process'),['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']],
] as const) for (const name of names) Object.defineProperty(target,name,{value:deny});

// Catch direct reads as well as loadVault calls. A caught ENOENT in an empty
// synthetic ambient vault is not evidence that nobody attempted key access.
function guardPath(arg: unknown) {
  const path=arg instanceof URL ? fileURLToPath(arg) : Buffer.isBuffer(arg) ? arg.toString() : arg;
  if(typeof path!=='string') return;
  const absolute=resolve(path).replaceAll('\\','/').toLowerCase();
  if(/\/(?:agent-treasury|\.dogfood-wallet)(?:\/|$)/.test(absolute)) deny();
  if(/\/(?:wif\.enc|wrap\.key)$/.test(absolute)) {
    const allowed=resolve(process.env.DOGFOOD_BMP_DISPOSABLE_DIR!).replaceAll('\\','/').toLowerCase();
    if(process.env.BMP_TEST_SIGN!=='1' || !absolute.startsWith(allowed+'/')) deny();
  }
}
for (const [target,names] of [
  [require('node:fs'),['open','openSync','readFile','readFileSync','createReadStream','readdirSync']],
  [require('node:fs/promises'),['open','readFile','readdir']], [Bun,['file']],
] as const) for(const name of names) {
  const original=target[name];
  Object.defineProperty(target,name,{value:function(this:unknown,...args:unknown[]) {
    guardPath(args[0]); return Reflect.apply(original,this,args);
  }});
}
// Bun keeps named ESM built-in exports separate from the CommonJS binding.
for(const id of ['node:fs','node:fs/promises','node:http','node:https','node:tls','node:child_process']) {
  const builtin=require(id); mock.module(id,()=>({...builtin, default:builtin}));
}
