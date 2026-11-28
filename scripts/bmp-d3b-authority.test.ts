import { test, expect } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Exercise a separately compiled copy in a disposable repository. No production path,
// production discriminator or injectable validation hook in the fixture entry point.
const scratch = join(userInfo().homedir, '.hermes/profiles/telegram2/cache/scratch');
const ps = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const git = 'C:/Program Files/Git/cmd/git.exe';
test.skipIf(process.platform !== 'win32')('controller fixture: fixed path, permissions, git state, bounds, identity and single use', async () => {
 const root = fs.mkdtempSync(join(scratch,'d3b-unit-'));
 try {
  const repo = join(root,'repository'), dir = join(root,'control');
  const scripts = join(repo,'scripts'); fs.mkdirSync(scripts,{recursive:true});
  const name = 'bmp-d3b-authority.ts';
  const source = fs.readFileSync(join(import.meta.dir,name),'utf8');
  const copy = source.replace("'C:/Users/futur/Desktop/dogfood-wallet-d3b-execution'",JSON.stringify(repo)).replace("'C:/Users/futur/.hermes/profiles/telegram2/cache/scratch/bmp-d3b-control'",JSON.stringify(dir)).replaceAll('BMP-D3B-ONE-RUN','SYNTHETIC-NOT-LIVE');
  expect(copy).not.toContain('bmp-d3b-control'); expect(copy).toContain('SYNTHETIC-NOT-LIVE');
  fs.writeFileSync(join(scripts,name),copy);
  const g = (...args:string[])=>execFileSync(git,['-C',repo,...args],{encoding:'utf8'}).trim();
  g('init','-q','-b','main'); g('add','.'); g('-c','user.name=Fixture','-c','user.email=test@invalid','commit','-qm','fixture');
  const commit = g('rev-parse','HEAD'); g('update-ref','refs/remotes/origin/main',commit);
  const { claimAuthority } = await import(pathToFileURL(join(scripts,name)).href);
  expect(()=>claimAuthority()).toThrow(); expect(fs.existsSync(dir)).toBe(false);
  fs.mkdirSync(dir); const file=join(dir,'authority.json'), marker=join(dir,'claimed.json');
  const setAcl=(path:string, directory:boolean)=>execFileSync(ps,['-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'; $s=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=Get-Acl -LiteralPath $env:fixture; $acl.SetSecurityDescriptorSddlForm(('O:{0}D:P(A;${directory?'OICI':''};FA;;;{0})' -f $s)); Set-Acl -LiteralPath $env:fixture -AclObject $acl`],{env:{...process.env,fixture:path}});
  setAcl(dir,true);
  const issuedAt=Date.now()-5000;
  const body={schema:'SYNTHETIC-NOT-LIVE',commit,fundingCount:1,fundingSats:1100,fundingProjectedFeeSats:226,paymentCount:1,paymentSats:1000,paymentFeeSats:100,totalCapSats:1500,approval:'Ill go with your recommended order',confirmation:'I approve',issuedAt,expiresAt:issuedAt+3600000};
  const write=(changes={})=>fs.writeFileSync(file,JSON.stringify({...body,...changes}));
  write(); const denied=()=>{expect(()=>claimAuthority()).toThrow(); expect(fs.existsSync(marker)).toBe(false)};
  denied(); // Inherited file ACL is not the required protected file ACL.
  setAcl(file,false);
  for(const changes of [{commit:'0'.repeat(40)},{approval:'yes'},{totalCapSats:1501},{fundingCount:2},{expiresAt:issuedAt+1000},{expiresAt:issuedAt+86400000},{extra:1}]) {write(changes);denied()}
  write(); fs.linkSync(file,join(root,'alias')); denied(); fs.unlinkSync(join(root,'alias'));
  fs.renameSync(dir,dir+'-real'); fs.symlinkSync(dir+'-real',dir,'junction'); denied();fs.unlinkSync(dir);fs.renameSync(dir+'-real',dir);
  fs.writeFileSync(join(repo,'untracked'),'dirty'); denied(); fs.unlinkSync(join(repo,'untracked'));
  g('update-ref','-d','refs/remotes/origin/main');denied();g('update-ref','refs/remotes/origin/main',commit);
  const claim=claimAuthority(); expect(claim.controlDir).toBe(dir); claim.revalidate(); expect(()=>claimAuthority()).toThrow();
  write({expiresAt:body.expiresAt+1}); expect(()=>claim.revalidate()).toThrow();
  write(); expect(()=>claim.revalidate()).toThrow(); // Revocation latches; no retry.
 } finally {fs.rmSync(root,{recursive:true,force:true})}
},120000);
