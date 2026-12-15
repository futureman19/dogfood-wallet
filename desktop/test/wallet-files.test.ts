import {expect,test,spyOn} from 'bun:test';
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {openWalletLifecycle} from '../src/main/wallet-lifecycle';
import {WalletStore} from '../src/main/wallet-store';
import {API_METHODS} from '../src/shared/api';

test('two backup calls extend the exact bridge; neither changes the Box service mode',()=>{
  expect(API_METHODS.map(String).sort()).toEqual('walletStatus setupWallet unlockWallet lockWallet backupWallet restoreWallet walletBalance sendBsv fixtureRules fixtureDecision previewBoxFromChain info settings acknowledgeFirstRun setAllowBroadcast importBox importBoxFromChain listBoxes boxDetail setBoxLabel forgetBox listKeys prepareReceive backupBox planAction signAction exportSigned archivedBytes applyConfirmedMove sendNow applyAfterConfirmation ledgerStatus pickOpenPath pickSavePath readTextFile copyReceivingId'.split(' ').sort());
  const root=resolve(import.meta.dir,'../src');
  const main=readFileSync(join(root,'main/index.ts'),'utf8');
  const options=main.match(/BoxsvService\.open\(\{([\s\S]*?)\}\);/g);expect(options?.length).toBeGreaterThan(0);expect(options!.join('')).not.toMatch(/\bwallet\s*:/);
  const renderer=[...new Bun.Glob('**/*.{ts,tsx}').scanSync({cwd:join(root,'renderer')})].map(f=>readFileSync(join(root,'renderer',f),'utf8')).join('\n');
  for(const method of ['restoreWallet','backupWallet'])expect(renderer.split(method)).toHaveLength(2);
});

test('restore checks occupied directories before any store access; backup and restore preserve identity',async()=>{
 const base=mkdtempSync(join(tmpdir(),'s13-files-')), src=join(base,'src'),dst=join(base,'dst');mkdirSync(src);mkdirSync(dst);
 const source=openWalletLifecycle(src,()=>{},()=>60),target=openWalletLifecycle(dst,()=>{},()=>60);
 const pass='disposable test wallet',path=join(base,'second.boxw'), empty={boxes:0,records:0};
 try {
  await source.setup(pass,base);await expect(source.backupAgain(path)).rejects.toThrow();const wallet=await source.unlock(pass);
  expect(await source.backupAgain(path)).toMatchObject({path,changesBehind:0});
  const status=spyOn(WalletStore.prototype,'status'),restore=spyOn(WalletStore.prototype,'restoreFrom');
  try {for(const [owner,counts] of [[source,empty],[target,{boxes:1,records:0}],[target,{boxes:0,records:2}]] as const){
   expect(await owner.restore(path,pass,counts)).toEqual({refusal:`a backup is restored onto an empty data directory, and this one already holds ${counts.boxes} Box record(s) and ${counts.records} ledger record(s). Nothing was changed: restore into a new data directory.`});
  }expect(status).not.toHaveBeenCalled();expect(restore).not.toHaveBeenCalled();}finally{status.mockRestore();restore.mockRestore();}
  const before=readdirSync(dst);expect(await target.restore(path,'wrong',empty)).toEqual({wrongPassword:true});expect(readdirSync(dst)).toEqual(before);
  expect(await target.restore(path,pass,empty)).toMatchObject({status:{exists:true,unlocked:true,address:wallet.address},boxes:0});
 } finally {source.close();target.close();rmSync(base,{recursive:true,force:true});}
},15000);

test('copy success requires a clipboard readback match',()=>{
 const main=readFileSync(resolve(import.meta.dir,'../src/main/index.ts'),'utf8');
 const copy=main.split('case "copyReceivingId": {')[1]?.split('case "prepareReceive":')[0] ?? '';
 expect(copy).toContain('await clipboard.writeText(value)');
 expect(copy).toContain('await clipboard.readText() !== value');
});
