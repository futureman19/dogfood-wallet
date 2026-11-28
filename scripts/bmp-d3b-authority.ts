import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

// Fixed to the controller's reviewed checkout and active profile, NOT the caller's cwd/home/env.
const repo = 'C:/Users/futur/Desktop/dogfood-wallet-d3b-execution';
const controlDir = 'C:/Users/futur/.hermes/profiles/telegram2/cache/scratch/bmp-d3b-control';
const grant = join(controlDir,'authority.json'), marker = join(controlDir,'claimed.json');
const powershell = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const git = 'C:/Program Files/Git/cmd/git.exe';
const frozen = Object.freeze({fundingCount:1,fundingSats:1100,fundingProjectedFeeSats:226,paymentCount:1,paymentSats:1000,paymentFeeSats:100,totalCapSats:1500,approval:'Ill go with your recommended order',confirmation:'I approve'});
const refuse = (): never => {throw Error('D3B controller authority unavailable or changed')};
const env = {SystemRoot:'C:\\Windows',PATH:'C:\\Windows\\System32',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL',GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0', TEMP:dirname(controlDir), TMP:dirname(controlDir)};
function reviewed(commit:string) {
 const run=(...args:string[])=>execFileSync(git,['--no-optional-locks','-c','core.fsmonitor=false','-c','core.untrackedCache=false','-c','core.ignoreStat=false','-C',repo,...args],{encoding:'utf8',env,timeout:10000,stdio:['ignore','pipe','pipe']});
 if(relative(repo,run('rev-parse','--show-toplevel').trim()) || relative(join(repo,'scripts','bmp-d3b-authority.ts'),import.meta.path) ||
    run('rev-parse','--verify','HEAD^{commit}').trim()!==commit || run('rev-parse','--verify','refs/remotes/origin/main^{commit}').trim()!==commit ||
    run('ls-files','--error-unmatch','scripts/bmp-d3b-authority.ts').trim()!=='scripts/bmp-d3b-authority.ts' ||
    run('ls-files','-v','-z').split('\0').some(x=>x && !x.startsWith('H ')) || run('status','--porcelain=v1','--untracked-files=all','--ignore-submodules=none')) refuse();
}

// .NET ReparsePoint includes junctions and other tags that lstat().isSymbolicLink() misses.
// Inspect the raw DACL, not only .Access (which may omit non-standard ACEs).
function security(claimed:boolean) {
 execFileSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-Command',`
 $ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 foreach ($p in @($env:D3B_ROOT,$env:D3B_REPO)) {
   while ($p) { if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) {exit 1}; $p=[IO.Path]::GetDirectoryName($p) }
 }
 $names=@('', 'authority.json'); if ($env:D3B_CLAIM -eq '1') { $names+='claimed.json' }
 foreach ($n in $names) {
   $p=[IO.Path]::Combine($env:D3B_ROOT,$n); $attr=[IO.File]::GetAttributes($p)
   if (($attr -band [IO.FileAttributes]::ReparsePoint) -or ([bool]($attr -band [IO.FileAttributes]::Directory) -ne ($n -eq ''))) {exit 1}
   $acl=Get-Acl -LiteralPath $p; $raw=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
   if ($raw.Owner.Value -ne $sid -or $raw.DiscretionaryAcl.Count -ne 1) {exit 1}
   $a=$raw.DiscretionaryAcl[0]; $flags=if (!$n) {3} elseif ($n -eq 'claimed.json') {16} else {0}
   if ($a.AceType -ne 'AccessAllowed' -or $a.SecurityIdentifier.Value -ne $sid -or $a.AccessMask -ne 2032127 -or [int]$a.AceFlags -ne $flags -or ($n -ne 'claimed.json' -and !$acl.AreAccessRulesProtected)) {exit 1}
 }`],{env:{...env,D3B_ROOT:resolve(controlDir),D3B_REPO:resolve(repo),D3B_CLAIM:claimed?'1':'0'},timeout:10000,stdio:'ignore'});
}
function id(s:fs.BigIntStats) {if (!s.ino) refuse(); return `${s.dev}:${s.ino}`}
function read(path:string) {
 const before=fs.lstatSync(path,{bigint:true});
 if(!before.isFile() || before.nlink!==1n || before.size>2048n) refuse();
 const fd=fs.openSync(path,'r');
 try {
  const st=fs.fstatSync(fd,{bigint:true}); if(id(st)!==id(before) || st.nlink!==1n || st.size!==before.size) refuse();
  const bytes=Buffer.alloc(2049), n=fs.readSync(fd,bytes,0,bytes.length,0);
  if(BigInt(n)!==st.size || id(fs.lstatSync(path,{bigint:true}))!==id(st)) refuse();
  return {bytes:bytes.subarray(0,n),identity:id(st)};
 } finally {fs.closeSync(fd)}
}
/** No options, env unlock, network, key access, reset or grant writer. */
export function claimAuthority():Readonly<{controlDir:string;revalidate():void}> {
 if(arguments.length || process.platform!=='win32' || !fs.existsSync(grant)) refuse();
 security(false);
 const directory=id(fs.lstatSync(controlDir,{bigint:true}));
 const original=read(grant); const {commit,issuedAt,expiresAt}=JSON.parse(original.bytes.toString('utf8'));
 const expected=JSON.stringify({schema:'BMP-D3B-ONE-RUN',commit,...frozen,issuedAt,expiresAt});
 if(!original.bytes.equals(Buffer.from(expected)) || typeof commit!=='string' || !/^[0-9a-f]{40}$/.test(commit) || !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || expiresAt<=issuedAt || expiresAt-issuedAt>4*60*60*1000) refuse();
 const wall=Date.now(), mono=performance.now();
 function time() {const now=Date.now(); if(now<wall || now<issuedAt || now>=expiresAt || performance.now()-mono>=expiresAt-wall) refuse()}
 function verify(claimed:boolean) {
  time(); reviewed(commit); security(claimed);
  if(id(fs.lstatSync(controlDir,{bigint:true}))!==directory) refuse();
  const current=read(grant); if(current.identity!==original.identity || !current.bytes.equals(original.bytes)) refuse(); time();
 }
 verify(false);
 const bytes=Buffer.from(JSON.stringify({commit,grantSha256:createHash('sha256').update(original.bytes).digest('hex'),claim:randomUUID()}));
 const fd=fs.openSync(marker,'wx',0o600); let identity:string;
 try {identity=id(fs.fstatSync(fd,{bigint:true})); fs.writeFileSync(fd,bytes); fs.fsyncSync(fd)} finally {fs.closeSync(fd)}
 let revoked=false;
 function revalidate() {if(revoked) refuse(); try {verify(true); const m=read(marker); if(m.identity!==identity || !m.bytes.equals(bytes)) refuse(); time()} catch(e){revoked=true; throw e}}
 revalidate(); return Object.freeze({controlDir,revalidate});
}
