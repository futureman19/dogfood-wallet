# Windows first · proposed delivery slices

Estimates are focused engineering days for one developer, not dates. Order is provisional; start only after the owner approves the design and chooses BoxSV-first or the sequence below. Each slice includes keyboard checks, an offline error case, a driven Windows journey and a picture comparison against each touched mockup. Record and approve differences before merge. No live funds in acceptance tests.

| Order | Deliverable | Gate and evidence | Days |
|---|---|---|---:|
| 1 | Eight-destination navigation including three copy-only Coming soon pages (Gryd, Access & payments, Makers); Wallet home, Settings, read-only vault selection | Open each preview by keyboard and return to Wallet; no action or capture controls. Isolated renderer reads only approved fields. Switch vaults without showing stale balances; disconnect and show unknown rather than zero. First reviewable read-only cut. | 2–3 |
| 2 | Safety and activity inspection | Reconcile actual limits, recipient rules and outstanding payments. Two competing requests cannot spend the same funds; a stop survives restart. Never release uncertain holds from the UI. | 3–5 |
| 3 | Receive, send and fee review | Requires non-signing fee preview bound to exact reviewed payment. Cancel, change fee, deny and interrupt after signing; prove no duplicate and no silent repricing. Unknown state blocks retry. | 4–6 |
| 4 | Agent requests, one-use permissions and receipts | Requires owner-only review and durable request/receipt matching. Deny, withdraw, consume once, attempt reuse; prove permission alone never pays and stop still wins. | 3–5 |
| 5 | BoxSV gallery, receive, import and history | Compare every existing partial screen against FIDELITY.md. Exercise wrong file and cancel. Per-key backup screens are replaced by the D20 order below: the receive ID is a key of the wallet. | 3–5 |
| 6 | Box moves, one-time signing, export and chain checks | Requires verified collection artifact, buyer-owned checkout fee funding and checked chain integration. Test unpaid fee, race, interrupted export, and test-network-only opt-in. Used keys never retry. If external evidence is late, retain fixture label; do not ship a simulated ownership flow. | 4–7 |
| 7 | Windows packaging and owner acceptance | Clean profile, restart, backup/restore and end-to-end fixtures. Compare every launch screen, log discrepancies, verify isolated renderer, sandbox, CSP and blocked navigation. No release without separate approval. | 2–3 |

## D20 · one backup for everything (owner, 2026-12-08) · added build order

| Order | Deliverable | Gate and evidence | Days |
|---|---|---|---:|
| a | Wallet core: key derivation, the backup container, one chain check before every signature, restore with the wallet's records | Every worked example in the protocol spec reproduced from the text alone; no file under the data folder ever contains the seed; a tampered or wrong-password backup restores nothing | 4 |
| b | Wallet setup, unlock, back up again, restore, start over ([pages in MAP](MAP.md)) | After (a). Lost-computer drill on the test network; a failed restore proof keeps no wallet; lock after idle | 4 |
| c | BoxSV without per-key backups: receive ID, keys and backup; the per-key backup screens are retired | Drive covers receive → locate → move with the chain check scripted; no screen offers a per-key backup | 2 |
| d | Rehearsal and independent security review | Re-mint the test-network collection under the new scheme; full restore drill; review by someone who took no part in the design | 3 |
| e | Sending on the real network (D21, owner 2026-12-09): “Send this move” → “Send now” → “Sent. Waiting for confirmation”; one more look at the Box before the bytes leave | Drive covers sign → confirm → send → waiting with the sender scripted; nothing real is sent in tests; test-network rehearsal before the first real send, and that send waits for the owner | 2 |

The wallet screens stay on hold until (a) and (b) land; Safety, Agents, Settings and the three Coming soon pages continue meanwhile.

External backend/chain lead time, owner review and any later sections are not estimated here. If fee preview or recovery is unproven, withhold sending rather than using the live send path to estimate. No issuer payment service, main-network Box broadcast, or remote signer is proposed.
