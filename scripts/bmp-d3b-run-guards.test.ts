import {expect,test} from 'bun:test';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createFunding} from './bmp-d3b-funding';
import {TREASURY} from './bmp-d3a-preflight';

// Replay the production guard factory, not run(): copy source into scratch with
// only its builtins and substitute a directory containing reviewed code as data.
// No grant file, treasury command, vault, subprocess or chain transport required.
const installed='C:/Users/futur/.hermes/agent-treasury';
const names=['treasury.ts','atomic-test/runtime.mjs','normal-send.mjs','expected-plan.mjs'];
const source=readFileSync(join(import.meta.dir,'bmp-d3b-run.ts'),'utf8');
test('private runner wires the same consumed claim and both guards into funding',()=>{
 expect(source).toContain('const guards=fundingGuards(authority,root,requester)');
 expect(source).toContain('},guards);');
 expect(source).toContain('requireBoundReconcile(); verifyPrograms();');
});
test.skipIf(!existsSync(join(installed,names[0])))('exact T2 and retained requester are required before any funding IO',async()=>{
 const root=mkdtempSync(join(tmpdir(),'d3b-guards-'));
 try {
  const dir=join(root,'programs');mkdirSync(join(dir,'atomic-test'),{recursive:true});mkdirSync(join(root,'requester'));
  const addr='1L2F8wYxTRagCZLnsm2engg8ngGECSeuE5',file=join(root,'requester/address.txt');writeFileSync(file,addr+'\n');
  const copy=source.replace(/^import .* from '(?:\.\.?\/).*';$/gm,'').replace("'"+installed+"'",JSON.stringify(dir));
  const module=join(root,'guard.ts');writeFileSync(module,copy+'\nexport {fundingGuards};');
  const {fundingGuards}=await import(pathToFileURL(module).href);
  for(const n of names)copyFileSync(join(installed,n),join(dir,n));
  let valid=true,calls=0;const claim={revalidate(){if(!valid)throw Error('WRONG_GRANT');}};
  const guards=fundingGuards(claim,root,addr);
  const attempt=(r=root,a=addr,g=guards)=>createFunding(async()=>{calls++;throw Error('UNEXPECTED_OPERATOR');},{...g,treasuryRoot:join(root,'absent-ledger'),get:async()=>{calls++;throw Error('UNEXPECTED_NETWORK');}})(r,a,()=>{});
  expect(guards.verifyGuard(root,addr)).toBe(true);expect(guards.requireBoundReconcile()).toBe(true);
  await expect(attempt(root+'x')).rejects.toThrow('FUNDING_LOCKED');await expect(attempt(root,addr+'x')).rejects.toThrow('FUNDING_LOCKED');
  valid=false;await expect(attempt()).rejects.toThrow('WRONG_GRANT');valid=true;
  writeFileSync(file,'changed\n');await expect(attempt()).rejects.toThrow('FUNDING_LOCKED');writeFileSync(file,addr+'\n');
  rmSync(join(dir,names[1]));await expect(attempt()).rejects.toThrow('OPERATOR_DRIFT');copyFileSync(join(installed,names[1]),join(dir,names[1]));
  for(const n of names){writeFileSync(join(dir,n),'unreviewed bytes');await expect(attempt()).rejects.toThrow('OPERATOR_DRIFT');copyFileSync(join(installed,n),join(dir,n));}
  // Optional controller replay with the actual pre-install T1 source backup.
  const previous=process.env.D3B_TEST_T1_SOURCE;
  if(previous){for(const n of names.slice(0,2))copyFileSync(join(previous,n),join(dir,n));await expect(attempt()).rejects.toThrow('OPERATOR_DRIFT');for(const n of names.slice(0,2))copyFileSync(join(installed,n),join(dir,n));}
  expect(calls).toBe(0);
  const ledger=join(root,'fixture-ledger');mkdirSync(ledger);
  for(const [n,data] of Object.entries({'address.txt':TREASURY,'SPENDING_INITIALIZED':'test','spending-state.json':'{"history":[],"pending":null}'}))writeFileSync(join(ledger,n),data);
  const seen:string[][]=[];
  const fund=createFunding(async argv=>{seen.push([...argv]);throw Error('OFFLINE_STATUS_SENTINEL');},{...guards,treasuryRoot:ledger,get:async()=>{throw Error('unexpected chain access');}});
  await expect(fund(root,addr,()=>{})).rejects.toThrow('OFFLINE_STATUS_SENTINEL');expect(seen).toEqual([['atomic-test','status']]);
 }finally{rmSync(root,{recursive:true,force:true});}
});
