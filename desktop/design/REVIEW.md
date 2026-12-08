# Keep the safety; change the order

Baseline: desktop PR #3 on main (`1a1bbbc`). Pictures below are from the existing Electron fixture drive, not reconstructions. This is a design inspection, not a usability study.

| Current screen | What works | What falls down | Proposed change |
|---|---|---|---|
| [First run](images/01-first-run.png) | Explicit acknowledgement and uncompromising loss warning. | Navigation appears before setup; the acknowledgement gets you into a wallet, not to a usable backup. Someone replacing a device has no obvious entrance. | Put make/restore choices here. Keep the warning in the reading path before first backup too. |
| [Empty collection](images/02-boxes-empty.png) | Import and receive are distinct. | A new buyer has to decide whether “import” or “create a receive key” means getting their first Box. | Explain the two situations in a sentence each. Make receiving lead directly into backup and proof. |
| [Populated collection](images/07-boxes-list.png) | Compact and honest about fixture data. | Labels, abbreviated identifiers and badges compete; the UI reads like a registry rather than objects with intact or broken seals. | Title, object mark, seal state, next safe action. Filter to records needing attention. Keep full identifiers in details. |
| [Ledger](images/15-ledger.png) | Records are visible and it correctly offers no re-sign button. | “Released” sounds like a completed move to someone who just exported a file. The state glossary is separated from the decision. | Explain the key and the move separately: archived/exported vs confirmed/applied. Put the reason beside a quarantined key. |

**Detail and action forms:** `BoxDetail.tsx` places script-derived fields, local labels and key controls alongside actions. `ActionFlow.tsx` starts with key selection, miner rate, funding file, output index and funding key. Keep that information available, but lead with the consequence: what changes, who receives it, what stays inside. Show fee and cap together before signing. Never offer to reprice after signing.

**Visual decision:** retain the site's own bowl mark, not its marketing layout. Warm paper and a dark pine masthead distinguish an object record from a trading terminal. Use editorial titles for the Box; use ordinary text for state and instructions. Keep the existing fixture label, local-key promise and never-broadcast distinction, not a celebratory success screen after export.
