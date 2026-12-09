# Phase 2 proposal — not approved for implementation

> **D20 (owner, 2026-12-08): one backup for everything.** Box keys are made from the wallet’s own seed and covered by one wallet backup; per-Box key backups no longer exist in this design. Lines below that describe a per-key backup, a backup lock or a backup proof are history. Now: `detail` says “Unlock your wallet to move this Box” when the wallet is locked; `ready` says “Keys come from your wallet backup”; the receive ID comes straight from the wallet ([whole-app/MAP.md](whole-app/MAP.md)).

Review [the owner picture sheet](ONE-PAGER.md) and [the current screens](REVIEW.md) first. To click the proposal, open `mockups/index.html` from a local checkout; no installation or server. Use Boxes, Receive, Ledger and the settings/boundaries tab to switch journeys. Links labelled “preview” select illustrative outcomes; they are not production controls. No real inputs, file picker, clipboard, ledger, chain, signatures or funds.

## Screen map and deltas

| Start | Click through | Work in the installed desktop app after approval |
|---|---|---|
| `index`, `new`, `restorefile`, `restoreshares` | Local creation or replacement device; password and file errors | Split FirstRun into custody acknowledgement, new and restore routes. Reuse clean-context verification; a successful restore alone must never clear a consumed or unknown key. |
| `receive`, `rb`, `id`, `shareqr`, `receivecheck` | Password / plain shares / sealed shares → save → independent restore check → public ID and incoming Box | Reuse prepareReceive. Only verified result supplies copy/QR payload. Incoming Box is reviewed before addition. |
| `empty`, `boxes`, `attention`, `chainid`, `import` | Collection, attention filter, chain ID lookup or local file fallback | Replace card list; add strict chain-ID validation and authoritative chain source only in a separately gated reader slice. File import must not claim confirmation. |
| `detail`, `ready`, `sealed`, `opened`, `classic`, `listed` | Phase, seal number, type, contents and value, ownership, certificate, available moves | Read state from the script; distinguish script recognition, certificate verification and confirmed history. Show no invented contents. Classic is a proposed presentation and requires a verified Classic adapter. |
| `params`, `transfer`, `open`, `reseal`, `withdraw`, `add`, `list`, `delist`, `buy`, `upgrade` | Action-specific consequence → fee and cap → approval → signed file | Share the shell, not the signing logic. Owner moves consume the current key; purchase pays the exact seller price without a seller signature; Classic upgrade is a different transaction path. Preserve fresh target checks, fee caps and intent binding. |
| `manage`, `backup` | Add shares, replace a copy, verify again, wrong proof | Keep old files usable until proof passes. Never suggest replacement revokes copies already held elsewhere. |
| `handover`, `saved`, `status`, `ledger`, `quarantine`, `race` | Export, waiting, applied, conflict and terminal quarantine | Re-export only archived bytes. Track local key consumption independently of submission and confirmation. Missing archive, uncertain record or race must not open a signing route. |
| `settings`, `testnet`, `enabled`, `submit` | About, data folder, default off, explicit testnet opt-in and separate submit confirmation | Read-only settings first. Proposed broadcast requires separate approval, network-identity gate and testnet-only service. No mainnet broadcast control. Never reinterpret exported as submitted. |

## Reusable pieces and tokens

Source of truth: `mockups/style.css`. Ink `#202923`, muted `#536057`, paper `#f5f4ed`, surface `#fffef8`, pine `#254c3c`, warning surface `#fff1cc`. Segoe UI/system body 16px, Georgia display 32–54px, 12px tracked section label; long technical values wrap in disclosure. Eight-pixel spacing base, 12px panels, 8px controls, narrow prose. Header + navigation, collection tile, state/consequence panel, labelled field, fee definition list, warning strip, primary and secondary actions, details disclosure. State always includes text, not just colour. Keyboard focus outline, native links and disclosure; 120ms hover feedback only, removed with reduced motion. No animated ceremony around irreversible steps.

## Delivery order and gates

1. **Renderer shell and copy only:** replace first run, gallery and detail. Snapshot empty/packed/sealed/opened/attention; check keyboard order, zoom and small windows.
2. **Backup and receive:** reuse the existing service and file dialogs. Drive all three backup kinds, cancelled saves, mismatching proof and replacement. Assert absent ID before proof and absent signing without a verified current key. Never log secrets.
3. **Actions, export and history:** exercise plan refusal, price, cap and recipient changes, then archive/export/readback. Crash after reservation must lead to locked quarantine, never a retry. Confirm export does not apply a move.
4. **Future capabilities separately gated:** chain lookup/confirmation, restored-device reconciliation, Classic upgrade and testnet-only opt-in. Keep unsupported controls out of the shipping build. No protocol changes in the UI PR. Require authoritative data for readiness; never trust a UI flag.
5. **Independent review:** run desktop typecheck, service tests and real Electron fixture drive; review actual screenshots and screen-reader announcements. Ask a first-time buyer to receive, distinguish a saved file from a confirmed move, and explain the two shared-recovery choices without coaching. If they cannot, revise copy before release.

Design evidence: G1 custody/loss boundary; merged G2 §§1–7 and §12 supersede the early two-role proposal for this one-output Box; desktop and core READMEs and existing renderer/screens. All quantities shown in the proposal are illustrative, not live miner quotes. No deployment or phase-2 authorization follows from this review.
