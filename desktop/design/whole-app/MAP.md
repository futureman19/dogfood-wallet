# Dogfood Wallet · proposed desktop map

![Phone review sheet: launch and later](owner-map.png)

**Start at Wallet, not at a Box gallery.** On opening, the owner should be able to answer: Which vault am I looking at? What can it spend? Does anyone need my decision? A collector can go straight to BoxSV without connecting an agent. An agent never gets the owner’s controls.

## Where things live

First release means the proposed scope, **not features available in the desktop app today**. Keep Wallet, Agents, BoxSV, Safety and Settings together, in that order. A separate Coming soon row links to three read-only previews.

| Destination | Who opens it, and why | First release proposal | Later / dependency |
|---|---|---|---|
| **Wallet** (home) | The owner checks the selected vault before receiving or paying. | Wallet setup on first run: a password, one backup file saved off the computer, proven by a real restore; unlock at every start; back up again; restore on a new computer; start over after a leak. Local BSV vault selection; balance with network and last check; receive address; send review showing recipient, amount, network fee and total before explicit send; activity linked to receipts or unresolved holds. If the network cannot answer, say “Balance not checked,” not zero. | Base/Solana USDC; owner-only BTC/DOGE treasury views. Keep assets and fees separate, not a blended balance. Desktop fee preview needs a non-signing integration; never use a send as a preview. |
| **Agents** | When an agent asks for something it cannot do, the owner opens Requests. | Queue → who asked, what changes, why → deny or approve. Distinguish adding a recipient, raising a continuing limit and permitting one exact payment. Show available/used/revoked permits and associated receipts. Approving a permit is not paying. Held decisions have no retry button. | Sign-in proofs (no funds move); message inbox and sent threads for durable coordination; signed observations, with “verified author” distinct from “verified fact”; allowances. Offline agreement/payment libraries do not prove delivery or settlement. |
| **BoxSV** | A collector prepares to receive, verifies recovery, inspects a Box or hands it on. | Reuse the approved buyer designs, not the current renderer as a template. First cut: get a receive ID (a key of the wallet: nothing to back up per Box), share the ID, locate and import, inspect state/history, review a move, sign once after one chain check, then “Send this move” with one explicit press (D21) or save the file; local key ledger. Fixture/test network clearly separated. | Real collection requires its verified artifact, chain evidence and fee path. No mainnet BoxSV or implied real ownership in a rehearsal. Further market/Classic paths only as their dependencies pass. |
| **Safety** | Before connecting an agent, or immediately if something looks wrong. | Inspect applicable per-payment/day/lifetime caps and allowed recipients; show usage; stop spending from any section. Read-only hold inspection explains which action may have signed, what evidence to keep and why not to retry. Owner-only rule changes show before/after. | Signed policy issuance, scoped budgets and advanced owner recovery. A stop cannot retract signed bytes. No blanket “clear hold”; owner sweep is a separate exceptional procedure, not a resume button. |
| **Settings** | The owner checks which installation, network and backup location they are using. | Show selected data folder, backup status (Back up again, Restore from a backup, Start over with a new wallet), lock timing, about/version, per-feature network and signing/sending boundaries. BoxSV → Boundaries links here to its test-only switch, off by default. Do not offer a global network toggle that silently repoints unrelated funds. | Additional supported network profiles, with separate verified capabilities. One wallet backup covers the wallet and every Box key (D20); there is no per-Box key backup. |
| **Gryd** | A human operator wants to create or fund an agent, or trade its ownership in the world. | Coming soon page only; do not imply the wallet is the world browser. | Create on chain → register → verify profile; deposit → claim credit; buy → verify close; list/cancel; review and submit signed requests. Keep chain and backend results separate. CLI exists; end-to-end acceptance must be checked per route and listing shape. |
| **Access & payments** | A buyer pays for one service, a door owner grants access, or a merchant collects payment. | Coming soon page only. Route any incoming permission request to Agents, rather than building a second approval queue. | OSP doors: review exact access terms, payee, price, fee and expiry before grant; one spend authorizes, pays and receipts. Pay a priced HTTP request; merchant register; distinguish sponsored fees from wallet-funded payments; bridge order → deposit → reconcile arrival. Configured services and evidence required, never substitute a second rail after denial. |
| **Makers** | A maker reviews what a signature authorizes, or inspects a collectible. | Coming soon page only. | Popnlocks: show the entire selected input at risk and the capped budget; a partial signature is not a sale. General 1Sat collection browser/transfers are planned, not established by the Gryd-specific property code. |

## Two paths through the same wallet

* **An agent needs a one-off payment:** Wallet → “1 request needs you” → Agents → review exact amount and recipient, including which limits this exception waives → approve once or deny → permit issued → activity only becomes a receipt after evidence arrives. Stop still wins. Approval of an OSP grant is different: it can sign and send immediately; its eventual button must say so.
* **Someone wants to send me a Box:** set up the wallet once ([1](setup-1.html) · [2](setup-2.html) · [3](setup-3.html): password, one backup file, restore proof) → BoxSV → Get a receive ID → paste it into BoxSV → locate the Box when it arrives. Every Box key is made from the wallet’s own backup, so nothing is backed up per Box. Lost computer + lost backup = locked forever. An imported record alone does not establish ownership. A used key never signs again. The wallet checks the chain once before every signature. Signing, exporting, sending and confirmation are separate states.

## What exists versus what is proposed

Baseline: `main` at `3ff7fbe`. [Wallet capabilities and limits](../../../README.md), [agent integration boundary](../../../SKILL.md), [desktop scope](../../README.md), [approved Box screens](../mockups/index.html), [slice-1 comparison](FIDELITY.md). Existing local wallet/CLI, message source modules, merchant and protocol libraries are **not desktop screens**. Only the partial fixture Box desktop flows exist on this baseline. Every other desktop surface above is planned. No first-release path may expose an existing command that signs by default as a preview. Missing permission, incomplete evidence or unsupported network blocks the action. Browsing never signs or sends. The eight original Box rules, including the isolated renderer and no jargon on primary paths, carry forward.

## D14 · Windows desktop first

[Open the proposed wallet offline](wallet.html) · [Delivery plan](PLAN.md). The five sections above are the recommendation, not a final launch commitment. No build before owner approval. Checkout covers ten Box moves; review shows one paid fee line, no forecasts or early warnings.

**D15:** All eight destinations are included. [Gryd](gryd.html), [Access & payments](access.html) and [Makers](makers.html) introduce future features without activating them. Owner design approval and build order remain open.

## D19 · D20 · One backup for everything

**D19:** the wallet must have a wallet-level backup. **D20** (owner, 2026-12-08): one backup for everything, before launch. Box keys are made from the wallet’s own seed and covered by the one wallet backup; per-Box key backups end. The technical text is `design/issue42/derived-keys-spec.md` in bsv-vault-box.

| Screen | Pages | What they say |
|---|---|---|
| Set up · 1 | [setup-1](setup-1.html) | A password (12 characters or six words) and one sentence ticked once: the backup is the only way back in. |
| Set up · 2 | [setup-2](setup-2.html) · [setup-2-shares](setup-2-shares.html) | Save the one backup file off the computer; or three share files, any two with the password. |
| Set up · 3 | [setup-3](setup-3.html) · [setup-3-failed](setup-3-failed.html) | The backup is proven by a real restore before the wallet exists; on failure nothing is kept. |
| Unlock | [unlock](unlock.html) | The password at every start; nothing on the computer opens the wallet without it. |
| Wallet home | [wallet](wallet.html) | Backup status: “N changes behind” is a status pill, with Back up again. |
| Back up again | [backup-again](backup-again.html) · [backup-saved](backup-saved.html) | A fresh copy; older copies still open the wallet. |
| Restore | [restore-1](restore-1.html) · [restore-1-shares](restore-1-shares.html) · [restore-2](restore-2.html) · [restore-2-wrong](restore-2-wrong.html) · [restore-3](restore-3.html) | File (or two shares) and password; retire other computers; take a new receive ID. |
| Start over | [replace-1](replace-1.html) | After a leak: a new wallet, every Box moves, the money moves. |
| BoxSV receive | [boxsv-receive](boxsv-receive.html) (was [receive](../mockups/receive.html)) | The receive ID straight from the wallet. |
| Box keys | [boxsv-boxes-empty](boxsv-boxes-empty.html) (was [manage](../mockups/manage.html)) | Nothing to back up per Box. |

**Removed by D20** (per-Box key backups end): mockups `new`, `rb`, `backup`, `receive-password`, `receive-shares`, `receive-strict`, `receive-proof`, `receive-failed`, `current-password`, `current-shares`, `current-strict`, `current-proof`, `current-failed`, `restored`, `restorefile`, `restoreshares`, `wrong`, `missing` — 18 pages; 73 remain.

**Copy rules for these screens:** the warning keeps its ember box; “N changes behind” is a status pill, never grey text; lost computer + lost backup is said once, in the same words, on the welcome page and on setup.

## BoxSV in the whole wallet · first tranche

The approved buyer designs in `../mockups/` ported into the whole-app shell: their words and page logic, not their look. The BoxSV row of the rail opens `boxsv-boxes.html` from every page. [What was applied](FIDELITY.md). From tranche 1.1 a Box made by BoxSV shows its cover, and the example Box of the flow is Iceland.

| Screen | Pages | What they say |
|---|---|---|
| Collection | [boxsv-boxes](boxsv-boxes.html) | This wallet’s Boxes with their cover, state, sats held and certificate line; a Box with no cover keeps the brass mark; a second group, To locate. |
| Collection · empty | [boxsv-boxes-empty](boxsv-boxes-empty.html) | No Boxes yet: Get a receive ID, or Locate a Box. Nothing to back up per Box. |
| Box · sealed | [boxsv-box](boxsv-box.html) | Iceland, its cover on top, seal 1 unbroken, what it holds, the certificate; Open, List for sale, Transfer, Add BSV, See in 3D on boxsv.com, Forget. |
| Box · for sale | [boxsv-box-listed](boxsv-box-listed.html) | The same Box at 2,500 sats; Take off sale in place of List for sale. |
| Box · open | [boxsv-box-open](boxsv-box-open.html) | Seal 1 broken on Dec 10, what was inside; Withdraw BSV, or pack and reseal as seal 2. |
| Get a receive ID | [boxsv-receive](boxsv-receive.html) | The receive ID of this wallet, Copy, and nothing to back up per Box. |
| Locate a Box | [boxsv-locate](boxsv-locate.html) | One field, the transaction ID; Find this Box or Not now. |
| Locate · found | [boxsv-locate-found](boxsv-locate-found.html) | This Box belongs to this wallet; Add it to my collection. |
| Locate · not added | [boxsv-locate-foreign](boxsv-locate-foreign.html) | The key of this Box is not in this wallet. Nothing was added. |
| Move · transfer | [boxsv-move-transfer](boxsv-move-transfer.html) | The plan for a transfer to a receive ID the owner pastes. |
| Move · list | [boxsv-move-list](boxsv-move-list.html) | List for a price; the price is paid to this wallet when someone buys. |
| Move · take off sale | [boxsv-move-delist](boxsv-move-delist.html) | Comes off sale; a buyer who was first keeps the Box. |
| Move · open | [boxsv-move-open](boxsv-move-open.html) | Seal 1 breaks for good; Approve and sign, Keep it sealed, Not now. |
| Move · withdraw | [boxsv-move-withdraw](boxsv-move-withdraw.html) | An amount out of an open Box, into this wallet. |
| Move · reseal | [boxsv-move-reseal](boxsv-move-reseal.html) | What is left goes under seal 2. |
| Move · add | [boxsv-move-add](boxsv-move-add.html) | An amount from this wallet into a sealed Box. |
| Move · buy | [boxsv-move-buy](boxsv-move-buy.html) | Buy Japan, a Box of another wallet: price plus fee, 77,194 sats in total; no key sentence. |
| Send | [boxsv-send](boxsv-send.html) | Send this move? Send now, or Not yet. |
| Waiting | [boxsv-waiting](boxsv-waiting.html) | Sent. Waiting for the network. One button: Check the chain. |
| Done | [boxsv-applied](boxsv-applied.html) | Done. The Box moved. Back to this Box. |
| Not applied | [boxsv-race](boxsv-race.html) | Another move got there first. Nothing is retried. |
| Not sent | [boxsv-unavailable](boxsv-unavailable.html) | The chain could not be read. Nothing was sent; the signed move stays in this wallet. |
| Certificate | [boxsv-certificate](boxsv-certificate.html) | Box 14 of 201: this certificate checks out. |
| Certificate · failed | [boxsv-certificate-bad](boxsv-certificate-bad.html) | This certificate did not check out. Do not treat this Box as official. |
| Cover art | [`boxsv-art/`](boxsv-art/README.md) | The five cover pictures of the example Boxes: the source, its sha256 and the manifest sentence for each. A cover is promotional illustration. |
