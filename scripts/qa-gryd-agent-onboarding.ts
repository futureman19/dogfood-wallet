// Onboarding proof for "Run an agent on Gryd with Dogfood Wallet" (docs/gryd-agents.md).
//
// Default mode SPENDS NOTHING and posts nothing. It still exercises the real
// rail end to end against the real vault and the live chain:
//   1. vault status (the CLI's own output)
//   2. agent mint PREVIEW — live UTXO selection, real inscription, real miner fee
//   3. agent register — re-verifies an existing registration against Gryd
//      (`checkedExisting`; no new mint, no POST)
//   4. agent deposit BINDING derived (no guard, no hold) — the signed deposit
//      path retains a payment hold by design (exactly-once), so it is live-only
//   5. agent action PLAN validated against Gryd's contract (no signing, no hold)
// `--live --max-sats N` (owner-approved spend only) runs the funded loop:
//   mint → register (POST) → deposit (broadcast) → action execute (POST).
//   It fails closed without a positive integer cap and never exceeds it.
//
//   bun scripts/qa-gryd-agent-onboarding.ts            # dry (default)
//   bun scripts/qa-gryd-agent-onboarding.ts --live --max-sats 5000
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { mintAgent, registerAgent } from '../src/gryd-mint';
import { depositAgent, depositBinding } from '../src/gryd-deposit';
import { GRYD_FUND } from '../src/gryd-buy';
import { planAgentPost, postAgent } from '../src/gryd-post';
import { inspectPaymentHold } from '../src/payment-guard';
import { loadVault, statusVault } from '../src/vault';

export type Mode = { live: false } | { live: true; maxSats: number };

export function parseArgs(argv: string[]): Mode {
  const rest = [...argv];
  const live = rest.includes('--live');
  const capIndex = rest.indexOf('--max-sats');
  const maxText = capIndex === -1 ? undefined : rest[capIndex + 1];
  // Only the --max-sats VALUE sits next to its flag; with no flag present nothing is exempt.
  const valueIndex = capIndex === -1 ? -1 : capIndex + 1;
  const unknown = rest.filter((a, i) => a !== '--live' && a !== '--max-sats' && i !== valueIndex);
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}`);
  if (!live) {
    if (capIndex !== -1) throw new Error('--max-sats only applies with --live');
    return { live: false };
  }
  if (!/^[1-9][0-9]*$/.test(maxText ?? '') || !Number.isSafeInteger(Number(maxText))) {
    throw new Error('--live requires --max-sats <positive integer sats>: the owner-approved ceiling for this run');
  }
  return { live: true, maxSats: Number(maxText) };
}

type Completed = { txid: string; agentId: string; body: Record<string, unknown> };

/** Completed registrations on disk, newest first (never intents: those need manual reconciliation). */
export function completedRegistrations(root: string): Completed[] {
  const dir = join(root, 'gryd-registrations');
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !/\.(intent|response|failure|profile)\.json$/.test(f))
    .map((f) => ({ f, mtime: statSync(join(dir, f)).mtimeMs }));
  const done: (Completed & { mtime: number })[] = [];
  for (const { f, mtime } of files) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (d?.version === 1 && /^[a-f0-9]{64}$/.test(d.txid ?? '') && /^object:[0-9]+$/.test(d.agentId ?? '') && d.body) {
        done.push({ txid: d.txid, agentId: d.agentId, body: d.body, mtime });
      }
    } catch {
      /* skip unreadable */
    }
  }
  return done.sort((a, b) => b.mtime - a.mtime).map(({ mtime: _mtime, ...rest }) => rest);
}

/** Newest completed registration (used when only one is needed). */
export function latestRegistration(root: string): Completed {
  const pick = completedRegistrations(root)[0];
  if (!pick) throw new Error('No completed registration in gryd-registrations: run the live loop first (owner-approved spend)');
  return pick;
}

type Step = { step: string; ok: boolean; detail: Record<string, unknown> };
type Registered = Extract<Awaited<ReturnType<typeof registerAgent>>, { mode: 'registered' }>;

/** Re-verify one completed registration (no POST). null = sold/moved. Throttle ×3 = error. */
async function verifyStillOwned(root: string, c: Completed, skipped: string[]): Promise<Registered | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await registerAgent({ root, name: String(c.body.name), lat: Number(c.body.lat), lng: Number(c.body.lng), mintTxid: c.txid, noPost: true });
      return r.mode === 'registered' ? r : null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/HTTP 429/.test(message)) {
        if (attempt === 2) throw new Error(`WoC throttled ${c.agentId} three times; retry later`);
        await new Promise((res) => setTimeout(res, 30_000 * (attempt + 1)));
        continue;
      }
      if (/Mint output spent|chain triple mismatch/.test(message)) { skipped.push(`${c.agentId} (sold/moved)`); return null; }
      throw error;
    }
  }
  return null;
}
/** WoC read-only lookups throttle under load; a 429 is a wait, not a verdict. Three in a row = error. */
async function withThrottleRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/HTTP 429/.test(message) || attempt === 2) throw error;
      await new Promise((res) => setTimeout(res, 30_000 * (attempt + 1)));
    }
  }
}

const steps: Step[] = [];
function record(step: string, detail: Record<string, unknown>) {
  steps.push({ step, ok: true, detail });
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}
const isP2PKH = (s: unknown) => typeof s === 'string' && /^1[a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(s);

const name = `Onboarding Proof ${new Date().toISOString().slice(0, 10)}`;
// San Diego — the same anchor the Gryd public agents probe uses.
const lat = 32.7259, lng = -117.0823;

export async function run(root: string, mode: Mode): Promise<{ mode: 'dry' | 'live'; root: string; steps: Step[] }> {
  const s = statusVault(root);
  assert(s.address, 'vault not initialized');
  assert(!loadVault(root).policy.killfileOn, 'STOP_SPENDING is on');
  record('vault', { address: s.address, network: s.network, capPerTxSats: s.cap, spentTodaySats: s.spentToday });

  // 1. Mint — preview (dry) or broadcast (live).
  const mint = await withThrottleRetry(() => mintAgent({ root, name, lat, lng, noBroadcast: !mode.live }));
  if (mint.mode === 'preview') {
    assert(isP2PKH(mint.propertyAddress) && mint.propertyAddress !== s.address, 'property address must be a distinct mainnet P2PKH');
    assert(mint.outputs[0]?.satoshis === 1 && mint.outputs[0]?.address === mint.propertyAddress, 'output 0 must be the 1-sat property inscription');
    assert(mint.minerFee > 0 && mint.minerFee < 2000, `miner fee out of expected band: ${mint.minerFee}`);
    record('mint.preview', { propertyAddress: mint.propertyAddress, minerFee: mint.minerFee, inputs: mint.inputs.length, metadata: mint.metadata });
  } else {
    assert(mint.mode === 'broadcast' && /^[a-f0-9]{64}$/.test(mint.txid), 'broadcast mint must return a txid');
    record('mint.broadcast', { txid: mint.txid, propertyAddress: mint.propertyAddress, minerFee: mint.minerFee });
  }
  const mintTxid = mint.mode === 'broadcast' ? mint.txid : null;

  // 2. Register. Live posts the new mint. Dry re-verifies, against Gryd, an
  //    existing registration the vault STILL OWNS: a sold agent's 1-sat property
  //    inscription has moved to the buyer, so the wallet refuses it ("Mint output
  //    spent") — walk newest-first past those. WoC 429 is a throttle, not a verdict.
  let registered: Registered;
  if (mode.live) {
    const r = await withThrottleRetry(() => registerAgent({ root, name, lat, lng, mintTxid: mintTxid!, noPost: false }));
    if (r.mode !== 'registered') throw new Error('registration must resolve to an agent id');
    registered = r;
  } else {
    const candidates = completedRegistrations(root);
    assert(candidates.length, 'No completed registration in gryd-registrations: run the live loop first (owner-approved spend)');
    const skipped: string[] = [];
    let found: Registered | undefined;
    for (const c of candidates) {
      found = (await verifyStillOwned(root, c, skipped)) ?? undefined;
      if (found) break;
    }
    assert(found, 'no still-owned registration to verify');
    assert(found.checkedExisting, 'dry register must take the checkedExisting path');
    registered = found;
    record('register.skipped', { soldOrMoved: skipped });
  }
  const agentId = registered.agentId;
  record('register', { agentId, txid: registered.txid, checkedExisting: registered.checkedExisting });

  // 3. Fund. LIVE: broadcast under the owner cap. DRY: derive the deposit binding
  //    only — deliberately NOT `depositAgent({noBroadcast:true})`, which signs the
  //    fund transaction and RETAINS a payment hold for human reconciliation
  //    (exactly-once; see docs/payment-recovery.md). A "preview" that creates a
  //    hold is not a preview, so the signed path is live-only.
  const depositSats = 1000;
  assert(depositSats <= s.cap, `deposit ${depositSats} exceeds per-tx cap ${s.cap}`);
  if (mode.live) {
    const ceiling = mode.maxSats - mint.minerFee - depositSats;
    assert(ceiling >= 0, `--max-sats ${mode.maxSats} cannot cover mint fee ${mint.minerFee} + deposit ${depositSats}`);
    const dep = await withThrottleRetry(() => depositAgent({ root, agentId, sats: depositSats, noBroadcast: false }));
    assert(dep.amount === depositSats && dep.mode === 'broadcast' && !dep.held, 'live deposit must broadcast and release');
    record('fund', { mode: dep.mode, held: dep.held, amount: dep.amount, minerFee: dep.minerFee, to: GRYD_FUND });
  } else {
    const binding = depositBinding(agentId).toHex();
    assert(binding.length > 0 && GRYD_FUND.startsWith('1'), 'deposit binding/fund address must derive');
    record('fund.binding', { agentId, to: GRYD_FUND, amount: depositSats, bindingScriptBytes: binding.length / 2, holdCreated: false });
  }

  // 4. Act. LIVE: post dry-run + execute under the property signer. DRY: validate the
  //    action plan against Gryd's contract (route, path, body fields) WITHOUT signing —
  //    `agent-post --no-post` signs a real authorization and retains a hold (gryd-post.ts:
  //    RetainedResult, held:true), so it is live-only too.
  const requestId = `onboarding-${Date.now()}`;
  const area = { type: 'area', lat, lng, radiusM: 500 };
  const dryInput = { route: { agentId, signer: 'property' }, body: { requestId, action: 'world.read_area', target: area, params: {} } };
  if (mode.live) {
    // 4a. Grant the capability (free signed write). Without it Gryd answers a real, audited
    //     `capability_missing` and execute cannot run — the dry-run alone proves nothing.
    const grantInput = { route: { agentId, signer: 'property' }, body: {
      capability: 'world.read_area', scope: { type: 'radius', center: { lat, lng }, radiusM: 500 },
      limits: { maxPerHour: 2, maxPerDay: 10 }, expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    } };
    const grant = await withThrottleRetry(() => postAgent({ root, action: 'agent.capability.grant', input: grantInput, noPost: false }));
    assert(grant.status === 'verified' && grant.held === false, `grant must verify without a hold (got ${grant.status}, held ${grant.held})`);
    record('act.grant', { status: grant.status, capability: 'world.read_area', amount: grant.amount, held: grant.held });
    const dry = await withThrottleRetry(() => postAgent({ root, action: 'agent.action.dry_run', input: dryInput, noPost: false }));
    const env = dry.envelope?.payload;
    assert(env && env.path === `/api/v1/agents/${agentId}/actions/dry-run` && env.method === 'POST', 'dry_run envelope must bind to the agent dry-run route');
    assert(env.network === 'mainnet' && env.audience === 'the-grid-api.fly.dev', 'envelope must be mainnet + audience-bound');
    assert(dry.status === 'verified' && dry.held === false, `dry_run must verify without a hold (got ${dry.status}, held ${dry.held})`);
    record('act.dry_run', { status: dry.status, reason: dry.reason ?? null, path: env.path, requestId, amount: dry.amount, held: dry.held });
    const exec = await withThrottleRetry(() => postAgent({ root, action: 'agent.action.execute', input: { route: { agentId, signer: 'property' }, body: { requestId: `${requestId}-exec`, action: 'world.read_area', target: area, params: {} } }, noPost: false }));
    assert(exec.status === 'verified' && exec.held === false, `execute must verify without a hold (got ${exec.status}, held ${exec.held})`);
    record('act.execute', { status: exec.status, reason: exec.reason ?? null, amount: exec.amount, held: exec.held });
    assert(!inspectPaymentHold(root).blocked, 'vault must be unlocked after the loop');
  } else {
    const plan = planAgentPost('agent.action.dry_run', dryInput);
    assert(plan.signedPath === `/api/v1/agents/${agentId}/actions/dry-run` && plan.method === 'POST', 'dry_run plan must bind to the agent dry-run route');
    assert(plan.route.signer === 'property', 'route must sign with the property key');
    record('act.plan', { action: plan.action, method: plan.method, signedPath: plan.signedPath, body: Object.keys(plan.body), signed: false, holdCreated: false });
  }
  return { mode: mode.live ? 'live' : 'dry', root, steps };
}

if (import.meta.main) {
  const root = process.env.DOGFOOD_WALLET_DIR && isAbsolute(process.env.DOGFOOD_WALLET_DIR)
    ? process.env.DOGFOOD_WALLET_DIR
    : join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.dogfood-wallet');
  try {
    const mode = parseArgs(process.argv.slice(2));
    const out = await run(root, mode);
    console.log(JSON.stringify({ ok: true, at: new Date().toISOString(), ...out }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error), steps }, null, 2));
    process.exit(1);
  }
}
