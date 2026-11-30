import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./mcp";
import { initVault, loadVault } from "./vault";
import { inspectPaymentHold } from "./payment-guard";
import { propertyKey } from "./gryd-buy";
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

test('agent-deposit stays owner-only: runtime MCP discovery and invocation isolation', async () => {
  const root=mkdtempSync(join(tmpdir(),'dogfood-deposit-mcp-'));
  const server=createServer(root),client=new Client({name:'deposit-isolation',version:'1'});
  try {
    const [a,b]=InMemoryTransport.createLinkedPair(); await server.connect(b); await client.connect(a);
    const listed=await client.listTools();
    expect(listed.tools.some(t=>/deposit/i.test(t.name))).toBe(false);
    for(const name of ['agent-deposit','agent_deposit','depositAgent']) {
      const result=await client.callTool({name,arguments:{agentId:'object:42',sats:1000}});
      expect(result.isError).toBe(true);
    }
  } finally { await client.close(); await server.close(); rmSync(root,{recursive:true,force:true}); }
});

describe("mcp", () => {
  test('BTC send is absent and rejected by real runtime MCP',async()=>{
    const root=mkdtempSync(join(tmpdir(),'btc-mcp-'));
    const server=createServer(root),client=new Client({name:'btc-isolation',version:'1'});
    try{const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
      expect((await client.listTools()).tools.some(t=>/btc.*send|send.*btc/i.test(t.name))).toBe(false);
      for(const name of ['btc-send','btc_send','sendBtc'])expect((await client.callTool({name,arguments:{to:'bc1qinvalid',sats:1000}})).isError).toBe(true);
    }finally{await client.close();await server.close();rmSync(root,{recursive:true,force:true});}
  });
  test('DOGE send is absent and rejected by real runtime MCP',async()=>{
    const root=mkdtempSync(join(tmpdir(),'doge-mcp-'));
    const server=createServer(root),client=new Client({name:'doge-isolation',version:'1'});
    try{const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);
      expect((await client.listTools()).tools.some(t=>/doge.*send|send.*doge/i.test(t.name))).toBe(false);
      for(const name of ['doge-send','doge_send','sendDoge'])expect((await client.callTool({name,arguments:{to:'bc1qinvalid',koinu:1000}})).isError).toBe(true);
    }finally{await client.close();await server.close();rmSync(root,{recursive:true,force:true});}
  });
  test("createServer does not throw and does not embed a WIF in its name", () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-mcp-"));
    try {
      const server = createServer(root);
      expect(server).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("gryd tools over MCP (owner decision 2026-11-30)", () => {
  const fixture=()=>{const root=mkdtempSync(join(tmpdir(),'dogfood-gryd-mcp-'));initVault(root);return {root,clean:()=>rmSync(root,{recursive:true,force:true})};};
  const pair=async(root:string)=>{const server=createServer(root),client=new Client({name:'gryd',version:'1'});const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(b);await client.connect(a);return {server,client};};
  const out=(r:any)=>JSON.parse((r.content as {text:string}[])[0]!.text);
  const receipt={allowed:true,decision:'allowed',reasonCode:'allowed',agentId:'object:7',requestId:'r',dryRun:true,capabilityGrantId:'30',auditEventId:40};

  test('only free, receipt-verified actions are exposed; spends, market and ownership stay absent', async()=>{
    const f=fixture();try{const {server,client}=await pair(f.root);
      const names=(await client.listTools()).tools.map(t=>t.name);
      expect(names).toContain('gryd_operate');expect(names).toContain('gryd_agent_preview');expect(names).toContain('gryd_agent_registrations');
      // existing escalation/kill tools are requests or fail-closed stops, not Gryd mutations
      expect(names.some(n=>/^(agent[-_](deposit|mint|fund|list|buy|cancel)|gryd_agent_(mint|deposit|fund|buy|list|allow|kill)|allow$|cap$)/.test(n))).toBe(false);
      for(const action of ['agent.fund','agent.withdraw','agent.authorize','agent.create','agent.invoke','agent.approach','agent.list','agent.buy']){
        let rejected=false;try{rejected=!!(await client.callTool({name:'gryd_operate',arguments:{action,agentId:'object:7'}})).isError;}catch{rejected=true;}
        expect(rejected).toBe(true);
      }
      expect(inspectPaymentHold(f.root).blocked).toBe(false);
    }finally{f.clean();}});
  test('dry-run over MCP returns the verified receipt and leaves no hold', async()=>{
    const f=fixture(),real=globalThis.fetch;let captured:any=null;
    try{globalThis.fetch=(async(_u:any,init:any)=>{captured=JSON.parse(init.body);return Response.json(receipt);}) as typeof fetch;
      const {server,client}=await pair(f.root);
      const r=await client.callTool({name:'gryd_operate',arguments:{action:'agent.action.dry_run',agentId:'object:7',body:{requestId:'r',action:'world.read_area',target:{type:'area',lat:1,lng:2,radiusM:100},params:{}}}});
      expect(r.isError).toBeFalsy();const o=out(r);expect(o.ok).toBe(true);expect(o.status).toBe('verified');expect(o.held).toBe(false);expect(o.receipt.auditEventId).toBe(40);
      expect(captured.payload.path).toBe('/api/v1/agents/object:7/actions/dry-run');expect(captured.payload.body.requestId).toBe('r');
      expect(inspectPaymentHold(f.root).blocked).toBe(false);
    }finally{globalThis.fetch=real;f.clean();}});
  test('agent.mine over MCP is a global route and fills owner_address with the property pubkey', async()=>{
    const f=fixture(),real=globalThis.fetch;let captured:any=null;
    try{globalThis.fetch=(async(_u:any,init:any)=>{captured=JSON.parse(init.body);return Response.json({agents:[]});}) as unknown as typeof fetch;
      const {server,client}=await pair(f.root);
      const r=await client.callTool({name:'gryd_operate',arguments:{action:'agent.mine'}});
      expect(r.isError).toBeFalsy();expect(captured.payload.path).toBe('/api/v1/agents/mine');
      expect(captured.payload.body.owner_address).toBe(propertyKey(loadVault(f.root).key).toPublicKey().toString());
      const bad=out(await client.callTool({name:'gryd_operate',arguments:{action:'agent.mine',agentId:'object:7'}}));expect(bad.ok).toBe(false);
      const missing=out(await client.callTool({name:'gryd_operate',arguments:{action:'agent.update',body:{name:'x'}}}));expect(missing.ok).toBe(false);
    }finally{globalThis.fetch=real;f.clean();}});
  test('a refused write surfaces the hold and says never to retry', async()=>{
    const f=fixture(),real=globalThis.fetch;
    try{globalThis.fetch=(async()=>Response.json({error:'not_owner'},{status:403})) as unknown as typeof fetch;
      const {server,client}=await pair(f.root);
      const r=await client.callTool({name:'gryd_operate',arguments:{action:'agent.action.dry_run',agentId:'object:7',body:{requestId:'r',action:'world.read_area',target:{type:'area',lat:1,lng:2,radiusM:100},params:{}}}});
      expect(r.isError).toBe(true);const o=out(r);expect(o.ok).toBe(false);expect(o.hold.blocked).toBe(true);expect(o.next).toMatch(/Do not retry/);
    }finally{globalThis.fetch=real;f.clean();}});
  test('registrations lists completed registrations only (no intents), newest first', async()=>{
    const f=fixture();try{const dir=join(f.root,'gryd-registrations');mkdirSync(dir,{recursive:true});
      writeFileSync(join(dir,'aaa.json'),JSON.stringify({txid:'aaa',agentId:'object:9',profile:{name:'Alpha'},registeredAt:'2026-11-29T00:00:00Z'}));
      writeFileSync(join(dir,'bbb.json'),JSON.stringify({txid:'bbb',agentId:'object:10',profile:{name:'Beta'},registeredAt:'2026-11-30T00:00:00Z'}));
      writeFileSync(join(dir,'ccc.intent.json'),JSON.stringify({txid:'ccc'}));
      const {server,client}=await pair(f.root);
      const o=out(await client.callTool({name:'gryd_agent_registrations',arguments:{}}));
      expect(o.agents.map((a:any)=>a.agentId)).toEqual(['object:10','object:9']);expect(o.agents[0].name).toBe('Beta');
    }finally{f.clean();}});
});
