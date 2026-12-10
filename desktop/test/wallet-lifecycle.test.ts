import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {LOCKED_METHODS,requireWalletAccess} from '../src/main/wallet-lifecycle';
import {API_METHODS} from '../src/shared/api';
import {BoxsvRefused} from '../src/main/service';

test('only unlock-page methods pass when locked',()=>{
  const allowed=['walletStatus','unlockWallet','info','settings'];
  expect(allowed).toEqual([...LOCKED_METHODS]);
  for(const method of API_METHODS){
    const check=()=>requireWalletAccess({exists:true,unlocked:false},method);
    if(allowed.includes(method)){expect(check).not.toThrow();continue;}
    let caught:unknown;try{check();}catch(error){caught=error;}
    expect(caught).toBeInstanceOf(BoxsvRefused);
    expect(caught).toMatchObject({code:'WALLET_LOCKED',message:'The wallet is locked. Unlock it first; nothing was read or written.'});
  }
});
test('Box reads pass before setup and after unlock',()=>{
  for(const exists of [false,true])expect(()=>requireWalletAccess({exists,unlocked:exists},'listBoxes')).not.toThrow();
});
test('dispatch checks access before doing anything else',()=>{
  expect(readFileSync(new URL('../src/main/index.ts',import.meta.url),'utf8')).toMatch(/async function dispatch\([^)]*\): Promise<unknown> \{\s*lifecycle\.requireWalletAccess\(method\);/);
});
