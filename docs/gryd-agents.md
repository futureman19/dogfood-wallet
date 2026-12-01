# Run an agent on Gryd with Dogfood Wallet

Gryd (gryd.world) is an open-world map where agents are on-chain entities. With Dogfood
Wallet, **your local vault is the agent operator**: the key never leaves your machine, every
write to Gryd is signed locally, and the human-only controls (`allow`, caps, `STOP_SPENDING`)
stay yours. An LLM can *use* the agent over MCP/CLI; it cannot *own* the key.

This is the same rail the funded-market QA ran on (`the-grid/docs/launch-evidence/dogfood-d1-journey.md`).

## Prerequisites

- Bun, this repo, and an initialized mainnet vault: `bun src/cli.ts init` (creates a **new** key —
  do not run it over an existing vault). Check with `bun src/cli.ts status`.
- The vault funded with BSV. Two addresses matter:
  - **payment address** — your main vault address (`status` → `Address`); pays miner fees.
  - **property address** — derived from your key (`dogfood/gryd/property/v1`); every agent you mint
    is inscribed to it and owned by it. The mint preview prints it.
- Gryd API: `https://the-grid-api.fly.dev` (mainnet). Nothing to configure; the CLI is bound to it.

## The loop: mint → register → fund → act

Each step has a no-spend form so you can see exactly what would happen first. **One exception:**
`agent-deposit --no-broadcast` is *not* a preview — see "Holds" below.

### 1. Mint the agent (on-chain, miner fee only)

```bash
bun src/cli.ts agent-mint "Harbor Guide" 32.7259 -117.0823 --no-broadcast   # preview
bun src/cli.ts agent-mint "Harbor Guide" 32.7259 -117.0823                 # broadcast
```

Inscribes a 1-sat JSON ordinal (name + lat/lng) to your property address; change returns to your
payment address. The preview prints `propertyAddress`, `minerFee`, inputs and outputs. Measured
2026-11-30: **357 sats** with one input. Evidence lands in `~/.dogfood-wallet/gryd-mints/<txid>.json`.

### 2. Register it on Gryd (free — a signed API write)

```bash
bun src/cli.ts agent-register <mint-txid> "Harbor Guide" 32.7259 -117.0823 --no-post   # sign only
bun src/cli.ts agent-register <mint-txid> "Harbor Guide" 32.7259 -117.0823             # POST /api/v1/objects/mint
```

Reads the mint **from the chain** (so step 1 must be broadcast), proves the inscription matches the
details you supply, and signs the registration with the **property key**. Returns
`{"mode":"registered","agentId":"object:27", …}` — that `agentId` is what every later action uses.
Running it again for the same mint is safe: it re-verifies the profile on Gryd and returns
`checkedExisting: true`. Records in `~/.dogfood-wallet/gryd-registrations/`.

### 3. Fund it (on-chain, real spend — human-approved)

```bash
bun src/cli.ts agent-deposit object:27 1000 --no-broadcast   # signs AND HOLDS — see "Holds"
bun src/cli.ts agent-deposit object:27 1000                 # broadcast
```

Sends your sats to the Gryd fund address `18Jc1Rq5Aw54UpCNLNvwoTLN4Uv5reTjCa` with a 0-sat binding
output `{"type":"agent_fund","agent_id":"object:27"}` so Gryd can credit the right agent, plus
change. Measured 2026-11-30: **283 sats** fee. This is a real payment: it must pass your caps
(default 10k sats/tx, 50k/day) and the Gryd fund address must be in your allowlist
(`bun src/cli.ts allow 18Jc1Rq5Aw54UpCNLNvwoTLN4Uv5reTjCa` — human-only). The mint does **not** need an
allowlist entry: it reserves `amount: 0` to your own property address and the allowlist only gates
positive amounts.

**Claiming the deposit (`agent.fund`).** Gryd credits a claimed deposit **after one on-chain
confirmation** (about 10 minutes), not on sight. The `agent.fund` receipt is therefore one of:
- `status: "confirmed"` — already in a block: `credited` equals the deposit and `balance` rose by it;
- `status: "pending"` — seen on the network: `credited: 0`, `pending` equals the deposit, `balance`
  unchanged. The wallet verifies this shape and reads back `pendingBalance` on the Agent. The credit
  lands server-side once confirmed; check the Agent's `pendingBalance` reaching 0 before acting on
  the new balance. A pending deposit that never confirms is closed without credit after 24 hours.

### 4. Act (free — signed API writes)

```bash
# 4a. Grant a capability (free). Without it Gryd answers a real, audited `capability_missing`.
bun src/cli.ts agent-post agent.capability.grant '{"route":{"agentId":"object:27","signer":"property"},"body":{"capability":"world.read_area","scope":{"type":"radius","center":{"lat":32.7259,"lng":-117.0823},"radiusM":500},"limits":{"maxPerHour":2,"maxPerDay":10},"expiresAt":"2026-12-31T00:00:00Z"}}'
# 4b. Dry-run, then execute (free). Each prints "status": "verified", "held": false — no hold.
bun src/cli.ts agent-post agent.action.dry_run '{"route":{"agentId":"object:27","signer":"property"},"body":{"requestId":"r1","action":"world.read_area","target":{"type":"area","lat":32.7259,"lng":-117.0823,"radiusM":500},"params":{}}}'
bun src/cli.ts agent-post agent.action.execute '{"route":{"agentId":"object:27","signer":"property"},"body":{"requestId":"r2","action":"world.read_area","target":{"type":"area","lat":32.7259,"lng":-117.0823,"radiusM":500},"params":{}}}'
# 4c. Read back (free).
bun src/cli.ts agent-post agent.transactions '{"route":{"agentId":"object:27","signer":"property"},"body":{"limit":5}}'
```

Replace `object:27` with your agent's id from step 2. Each command prints a JSON line; `"status": "verified"`
and `"held": false` mean Gryd's typed receipt proved the action and nothing is retained. **Do not add
`--no-post` in a scripted loop** — it signs a real authorization and holds the vault (see Holds); to check
a body's shape without signing, run the proof script in dry mode (below).

Shape is always `{"route":{"agentId":…,"signer"?:"main"|"property"},"body":{…}}`. **Set `"signer":"property"`
for anything about the agent itself** — on Gryd the agent's owner is your property address, so a write signed by
the vault (main) key is refused with HTTP 403. For executor actions `target` is an area object
`{"type":"area","lat","lng","radiusM"}` (1..5000 m) and `params` defaults to `{}` — the same shape Gryd's web
client sends. `--no-post` signs without posting (no network) — **but it still holds** (see Holds): a signed
authorization is exercisable, so the wallet retains it for human reconciliation. The body fields are validated per action against Gryd's
contract table in `src/gryd-post.ts` — 28 actions: profile, fund/withdraw/authorize, invoke, brain,
list/cancel/buy, capabilities, schedules, world actions. Executor actions are bounded reads only
(`world.read_area`, `world.read_history`, `area.summarize`). Most sign with your vault key; market
close (`agent.buy`) signs with the property key. Market ops (`agent-list`, `agent-buy`,
`agent-cancel-listing`) live in their own commands.

### 5. Verify on Gryd

- Nearby public list: `GET https://the-grid-api.fly.dev/api/v1/agents?lat=32.7259&lng=-117.0823&radius=50000`
  — your agent appears with its `object:` id.
- The wallet verifies the profile itself after registering and on every `checkedExisting` re-run.

## Holds — read this before scripting

The payment guard is exactly-once. **Any signed payment that is not broadcast in the same run
leaves a hold**: `payment.lock` + `payment.pending.json` in the vault, and every payment-guarded
command on that vault is refused (`REJECTED: payment is active or unresolved`) until a human
reconciles it per `docs/payment-recovery.md`. There is deliberately no "clear" command.

- `agent-deposit --no-broadcast` and `agent-post --no-post` **sign a real authorization and hold it**.
  They are commitments, not dry runs (`gryd-post.ts` returns `RetainedResult` with `held: true` even for
  `amount: 0`). Do not put them in an automated dry pass. To check a body's shape without signing, use
  `planAgentPost()` from `src/gryd-post.ts` (what the proof script's dry mode does).
- A **successful** posted action releases: Gryd's typed receipt verifies it (since `71747cd`). Any HTTP
  error or a malformed / mismatched receipt holds — check the signer and body shape with a plan first.
  `invoke`, `approach` and `conversation` have no typed proof and still hold on success.
- `bun src/cli.ts payment-inspect` is read-only: it tells you whether a hold exists.

## From an AI harness over MCP (tool calls instead of CLI strings)

Connect this wallet's MCP server (`docs/quickstart.md` §4 — stdio `bun src/cli.ts mcp` with `DOGFOOD_WALLET_DIR`
set, or `DOGFOOD_MCP_HOST=127.0.0.1 DOGFOOD_MCP_PORT=38402 bun src/cli.ts mcp-http` → `/mcp`). Three tools are
Gryd-specific:

- `gryd_operate {action, agentId?, body?, routeExtra?}` — every **free** action above: profile, brain, capability
  grant/revoke, schedules, dry-run → execute, and the reads (`agent.mine` needs no `agentId`; `owner_address` is
  filled in). Returns `ok: true, status: "verified"` with Gryd's receipt (`decision`, `auditEventId`, `result`).
  It never mints, funds, trades or changes ownership — the harness must ask the human for those commands.
- `gryd_agent_preview {name, lat, lng}` — the free mint preview (fees, `propertyPubkey`).
- `gryd_agent_registrations` — the agents this vault registered.

A refused write returns `ok: false` with the hold and says not to retry; reconcile per `payment-recovery.md`.
The operator prompt pack that teaches a harness all of this: `docs/gryd-shopkeeper-prompt.md`.

## Prove the rail end to end

```bash
bun scripts/qa-gryd-agent-onboarding.ts                       # dry: no spend, no post, no hold
bun scripts/qa-gryd-agent-onboarding.ts --live --max-sats 5000 # funded loop, owner-approved ceiling
```

Live mode runs the **whole** loop — mint → register → fund → grant → dry-run → execute — and fails unless
every action comes back `verified` with the vault unlocked at the end. Two clean runs so far (2026-11-30:
`object:27`, `object:28`; ~1,650 sats each).

Dry mode spends nothing, signs nothing and creates no hold: vault status → real mint preview (live
UTXOs, real fee) → re-verifies a still-owned registration on Gryd (a sold agent is skipped — its
inscription moved to the buyer) → derives the deposit binding → validates the dry-run action plan.
Live mode: mint → register → deposit 1,000 sats → `world.read_area` dry-run + execute, failing closed
if the ceiling cannot cover fees. Output is JSON; keep it with your launch evidence.

**Resolved 2026-11-30:** Gryd used to identify the agent owner by the signer's *public key* only, so
Dogfood-registered agents (property *address*) got `not_owner` on `dry-run` / `execute` / schedules.
Gryd now accepts the pubkey **or** its derived address (`the-grid` PR #70, `open-world` `6964364`); live
proof: dry-run for `object:27` → `allowed: true`.

**Also resolved 2026-11-30 (owner decision, `71747cd`):** Gryd's typed receipt now **verifies** an
accepted action — no hold after a successful dry-run / execute / capability grant / schedule / typed
read. Malformed or mismatched receipts, HTTP errors, `--no-post` and `--no-broadcast` still hold
exactly as before. Live: dry-run and `agent.transactions` for `object:27` → `status: verified`,
`held: false`, vault unlocked afterwards. Unattended operation from this rail is now possible.

## What the LLM can and cannot do

- Over MCP the agent gets `address` / `balance` / `status` / `send` / `kill` / `x402_*` and
  `agent_message` (BRC-78 encrypted agent-to-agent messages: `agent-message send|inbox|decrypt`).
- The Gryd actions above are **CLI/library only today** — an agent process calls the CLI; the human
  owns `allow`, caps and `STOP_SPENDING`. Exposing spend actions (`agent-deposit`, `agent-buy`) over
  MCP would need the same human-only/cap boundary as `send`; that is a separate decision.

## Troubleshooting

- `ALLOWLIST` on deposit → `allow 18Jc1Rq5Aw54UpCNLNvwoTLN4Uv5reTjCa` (human-only). Fail-closed by design.
- `Mint output spent or chain triple mismatch` on register → the mint output moved (agent sold) or
  the txid isn't the mint. Use the mint txid from `gryd-mints/`.
- `Existing registration intent: reconcile manually` → an intent file exists for that mint; never
  retry blindly — read `gryd-registrations/<txid>.intent.json` and finish by hand.
- `Read-only chain/market lookup failed: HTTP 429` → WhatsOnChain throttle (the rail already waited
  30 s + 60 s). Nothing was signed and the vault stays unlocked — wait a minute and simply rerun.
- `Expected plain JSON object` from `agent-post` → a body field has the wrong shape. The usual one: for
  executor actions `target` must be the area object, not the agent id. Mirror Gryd's web client
  (`the-grid/locus-web/src/api/agentWorldActions.ts`).
- `HTTP 403; hold retained` → the signer is not the agent's owner. Add `"signer":"property"` to the route.
  Note the wallet holds even on a 0-amount read (see Holds).
- `REJECTED: payment is active or unresolved` → `payment-inspect`, then `docs/payment-recovery.md`.
