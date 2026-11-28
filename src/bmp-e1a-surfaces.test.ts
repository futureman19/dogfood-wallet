import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PrivateKey } from '@bsv/sdk';
import { initVault } from './vault';
import { BMP_INPUT_MAX } from './bmp-e1a';
import vectors from '../testdata/bmp-agent/positive.json';
import { createServer } from './mcp';

const ops = ['verify', 'status', 'recover', 'advertise', 'request', 'offer'];
const secret = 'synthetic-sensitive-canary';
const cli = join(import.meta.dir, 'cli.ts');
const preload = join(import.meta.dir, 'test-support', 'bmp-e1a-deny.ts');

test('BMP entry branches call only the offline dispatcher and surface plumbing', () => {
  // Check the actual shared dispatch branches, not unrelated payment tools in the same files.
  for (const [file, condition, allowed] of [
    ['cli.ts', "cmd.startsWith('bmp-')", ['bmpOperations.find','die','b.startsWith','console.log','JSON.stringify','runBmp','parseBmpInput','bmpSource']],
    ['mcp.ts', 'bmpOperations', ['server.registerTool','z.strictObject','z.string().max(BMP_INPUT_MAX).describe','z.string().max','z.string','text','runBmp','parseBmpInput']],
  ] as const) {
    const source=ts.createSourceFile(file,readFileSync(join(import.meta.dir,file),'utf8'),ts.ScriptTarget.Latest,true);
    const calls=new Set<string>(); let matches=0;
    function collect(n:ts.Node) {
      if(ts.isCallExpression(n)||ts.isNewExpression(n)) calls.add(n.expression.getText(source));
      ts.forEachChild(n,collect);
    }
    function visit(n:ts.Node) {
      if((ts.isIfStatement(n)||ts.isForOfStatement(n)) && n.expression.getText(source)===condition) {
        matches++; collect(ts.isIfStatement(n)?n.thenStatement:n.statement);
      } else ts.forEachChild(n,visit);
    }
    visit(source); expect(matches).toBe(1); expect([...calls].sort()).toEqual([...allowed].sort());
  }
  const scanner=new Bun.Transpiler({loader:'ts'});
  for(const [file,allowed] of Object.entries({
    'bmp-e1a':['node:crypto','node:fs','node:os','node:path','./bmp-agent','./bmp-storage','./bmp-e1a-input'],
    'bmp-e1a-input':['node:util'], 'bmp-agent':['node:fs','node:path','./vault','./bmp-agent-context','./bmp-agent-wire'],
    'bmp-storage':['node:crypto','node:fs','node:path'], 'bmp-agent-context':['node:crypto'],
    'bmp-agent-wire':['node:crypto','node:util','@bsv/sdk','./bmp-agent-schema'], 'bmp-agent-schema':['@bsv/sdk'],
  })) {
    const code=readFileSync(join(import.meta.dir,file+'.ts'),'utf8');
    expect([...new Set(scanner.scan(code).imports.map(i=>i.path))].sort(),file).toEqual(allowed.sort());
    expect(code).not.toMatch(/\b(?:fetch|WebSocket|XMLHttpRequest|Bun|require|eval|Function)\s*[.(]|\bimport\s*\(/);
  }
});
function bmpEnv(root: string, signing = false) {
  const env:Record<string,string>={};
  for(const k of ['PATH','SystemRoot','WINDIR','ComSpec','TEMP','TMP','TMPDIR']) if(process.env[k]) env[k]=process.env[k]!;
  return { ...env, HOME:`${root}-home`, USERPROFILE:`${root}-home`, BUN_RUNTIME_TRANSPILER_CACHE_PATH:'0', DOGFOOD_WALLET_DIR: `${root}-unused`, DOGFOOD_BMP_DISPOSABLE_DIR: root, BMP_TEST_SIGN: signing ? '1' : '0' };
}
function run(root: string, args: string[], stdin = '', signing = false) {
  const p = Bun.spawnSync([process.execPath, '--no-install', '--preload', preload, cli, ...args], { env: bmpEnv(root, signing), stdin: Buffer.from(stdin) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test('BMP CLI advertises only six offline operations; rejects malformed source and arguments without echo', () => {
  const root = mkdtempSync(join(tmpdir(), 'bmp-cli-'));
  try {
    const help = run(root, ['--help']);
    expect(help.code).toBe(0);
    expect([...help.out.matchAll(/src\/cli\.ts bmp-(\w+)/g)].map(m => m[1]).sort()).toEqual([...ops].sort());
    for (const args of [['bmp-offer', '--stdin', secret], ['bmp-request', '--other', secret], ['bmp-recover', '--file', join(root, secret)], ['bmp-accept', '--stdin']]) {
      const r = run(root, args);
      expect(r.code).not.toBe(0); expect(r.out).toBe(''); expect(r.err).not.toContain(secret);
    }
    const file = join(root, 'input.json'); writeFileSync(file, secret);
    for (const args of [['bmp-verify', '--stdin'], ['bmp-verify', '--file', file]]) {
      const r = run(root, args, secret);
      expect(r.code).not.toBe(0); expect(r.out).toBe(''); expect(r.err).not.toContain(secret); expect(r.err).not.toContain('Unknown command');
    }
    // Valid document plus trailing whitespace: without a transport cap this would be accepted.
    const oversized = '{"now":0,"history":[]}' + ' '.repeat(BMP_INPUT_MAX);
    writeFileSync(file, oversized);
    for (const args of [['bmp-status', '--stdin'], ['bmp-status', '--file', file]]) {
      const r = run(root,args,oversized); expect(r.code).not.toBe(0); expect(r.err.trim()).toBe('BMP_INPUT_INVALID');
    }
  } finally { rmSync(root, {recursive:true, force:true}); }
}, 30000);

test('actual MCP discovery and invocation: closed, bounded BMP schemas and sanitized errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmp-mcp-'));
  const server = createServer(root), client = new Client({name:'bmp-boundary',version:'1'});
  try {
    const [a,b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await client.connect(a);
    const tools = (await client.listTools()).tools.filter(t => t.name.startsWith('bmp_'));
    expect(tools.map(t=>t.name).sort()).toEqual(ops.map(op=>`bmp_${op}`).sort());
    for (const { name, inputSchema: s } of tools) {
      expect(s.additionalProperties).toBe(false); expect(Object.keys(s.properties ?? {})).toEqual(['input']); expect(s.required).toEqual(['input']);
      const p = s.properties!.input as {type:string,maxLength:number}; expect(p.type).toBe('string'); expect(p.maxLength).toBeGreaterThan(0);
      for (const args of [{}, {input: {private:secret}}, {input:'{}',[secret]:true}, {input:secret}, {input:'x'.repeat(p.maxLength+1)}]) {
        const r = await client.callTool({name,arguments:args}); expect(r.isError).toBe(true); expect(JSON.stringify(r)).not.toContain(secret);
      }
    }
    expect((await client.callTool({name:'bmp_accept',arguments:{input:secret}})).isError).toBe(true);
    const empty = await client.callTool({name:'bmp_status',arguments:{input:'{"now":0,"history":[]}'}});
    expect(empty.isError).not.toBe(true);
    expect(JSON.parse((empty.content as {text:string}[])[0].text)).toEqual({count:0,lastAction:null,lastSha256:null});
    for(const [name,input] of [['bmp_status','{}'],['bmp_recover','{}'],['bmp_recover',JSON.stringify({recordKey:'../'+secret})]]) {
      const r=await client.callTool({name,arguments:{input}}); expect(r.isError).toBe(true); expect(JSON.stringify(r)).not.toContain(secret);
    }
  } finally { await client.close(); await server.close(); rmSync(root,{recursive:true,force:true}); }
});

// Compare paths and byte digests (not access times); failure diagnostics never display file contents.
function snapshot(root: string): Record<string,string> {
  const entries: Record<string,string> = {};
  function walk(dir: string) {
    for (const item of readdirSync(join(root,dir),{withFileTypes:true})) {
      const rel=join(dir,item.name);
      entries[rel]=item.isDirectory()?'dir':item.isFile()?createHash('sha256').update(readFileSync(join(root,rel))).digest('hex'):'special';
      if(item.isDirectory()) walk(rel);
    }
  }
  walk(''); return entries;
}

test('caught forbidden operations still terminate the preloaded child', () => {
  const root=mkdtempSync(join(tmpdir(),'bmp-controls-'));
  try {
    const scripts=join(root,'scripts'); mkdirSync(scripts);
    const inert=join(scripts,'bmp-d3b-inert.ts'); writeFileSync(inert,'export {};');
    for(const expr of ["fetch('data:,synthetic')", "(await import('./src/send')).sendPayment()",
      "(await import('./src/bmp-payment')).prepareBmpPayment()", `await import(${JSON.stringify(inert)})`,
      "(await import('./src/utxo-treasury')).compactSize(1)", "(await import('./src/vault')).loadVault(process.env.DOGFOOD_BMP_DISPOSABLE_DIR)",
      "(await import('node:fs')).readFileSync(process.env.DOGFOOD_WALLET_DIR+'/wif.enc')",
      "(await import('node:fs/promises')).readFile(process.env.HOME+'/agent-treasury/address.txt')",
      "(await import('@bsv/sdk')).Transaction.prototype.sign()",
    ]) {
      const p=Bun.spawnSync([process.execPath,'--no-install','--preload',preload,'-e',`try {await (${expr})} catch {}`],{env:bmpEnv(root),cwd:join(import.meta.dir,'..')});
      expect(p.exitCode,expr).toBe(86);
    }
  } finally {rmSync(root,{recursive:true,force:true});}
}, 30000);

test('CLI and stdio MCP repeat the six offline results without durable changes', async () => {
  type Id = keyof typeof vectors.cases;
  const {cases,now} = vectors;
  const candidate = (id: Id, before: Id[]) => {
    const bytes = Buffer.from(cases[id].envelopeHex,'hex');
    return {now, created:bytes.readUInt32BE(7), expires:bytes.readUInt32BE(11), payload:JSON.parse(bytes.subarray(85).toString()), history:before.map(key=>({envelopeHex:cases[key].envelopeHex,receivedAt:now}))};
  };
  const matrix: [number,string,object,object][] = [
    [0,'verify',{now,envelopeHex:cases.offer.envelopeHex},{action:'OFFER',sha256:cases.offer.sha256,created:candidate('offer',[]).created,expires:candidate('offer',[]).expires,contextChecked:false}],
    [0,'status',{now,history:[{envelopeHex:cases['provider-ad'].envelopeHex,receivedAt:now}]},{count:1,lastAction:'ADVERTISE',lastSha256:cases['provider-ad'].sha256}],
    [0,'recover',{recordKey:'coin-'+'a'.repeat(64)},{recordType:'coin',status:'present',readOnly:true}],
    [1,'advertise',candidate('requester-ad',[]),signed('ADVERTISE','requester-ad')],
    [1,'request',candidate('request',['provider-ad']),signed('REQUEST','request')],
    [2,'offer',candidate('offer',['provider-ad','request']),signed('OFFER','offer')],
  ];
  function signed(action:string,id:Id) {return {action,envelopeHex:cases[id].envelopeHex,sha256:cases[id].sha256};}
  for (const key of [0,1,2]) {
    const sandbox=mkdtempSync(join(tmpdir(),'bmp-dispatch-')), root=join(sandbox,'fixture');
    mkdirSync(root);
    const client=new Client({name:'bmp-stdio',version:'1'});
    try {
      if(key) {
        const pick=spyOn(PrivateKey,'fromRandom').mockImplementation(()=>new PrivateKey(key));
        try {initVault(root);} finally {pick.mockRestore();}
      }
      mkdirSync(join(root,'bmp')); writeFileSync(join(root,'bmp','coin-'+'a'.repeat(64)+'.json'), JSON.stringify({point:secret,pair:secret}));
      const file=join(sandbox,'document.json'); writeFileSync(file,JSON.stringify(candidate('request',['provider-ad'])));
      const before=snapshot(sandbox);
      const transport=new StdioClientTransport({command:process.execPath,args:['--no-install','--preload',preload,cli,'mcp'],env:bmpEnv(root,!!key),stderr:'pipe'});
      let noisy=false; transport.stderr!.on('data',()=>{noisy=true;}); client.onerror=()=>{noisy=true;};
      await client.connect(transport);
      for(const [,op,body,expected] of matrix.filter(row=>row[0]===key)) {
        const input=JSON.stringify(body);
        for(let repeat=0;repeat<2;repeat++) {
          const r=run(root,op==='request'?['bmp-request','--file',file]:[`bmp-${op}`,'--stdin'], input,!!key);
          // Exact public output leaves no room for hidden/duplicate JSON fields or diagnostics.
          expect(r.err.length).toBe(0); expect(r.code).toBe(0);
          expect(r.out.trimEnd()===JSON.stringify(expected),op+' CLI public bytes').toBe(true);
          expect(snapshot(sandbox)).toEqual(before);
          const m=await client.callTool({name:`bmp_${op}`,arguments:{input}});
          expect(Object.keys(m).sort()).toEqual(['content','isError']); expect(m.isError).toBe(false);
          expect(JSON.stringify(m.content)===JSON.stringify([{type:'text',text:JSON.stringify(expected,null,2)}]),op+' MCP public bytes').toBe(true);
          expect(snapshot(sandbox)).toEqual(before);
        }
      }
      await client.close(); expect(noisy).toBe(false); expect(snapshot(sandbox)).toEqual(before);
    } finally {await client.close();rmSync(sandbox,{recursive:true,force:true});}
  }
},30000);
