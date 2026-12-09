# Safety copy audit
Design main lines checked against the captured Electron panel (case and whitespace normalized).

## safety

- SAFETY · EVERYDAY — fixture: SAFETY · TRAINING
- Spending rules — verbatim
- Agent spending is on — verbatim
- ONE PAYMENT — verbatim
- 500 — fixture: 400
- sats — verbatim
- Up to, each payment — verbatim
- TODAY — verbatim
- 250 — fixture: 210
- of 2,000 sats — fixture: of 1,800 sats
- ALL TIME — verbatim
- 750 — fixture: 630
- of 10,000 sats — fixture: of 9,000 sats
- ALLOWED RECIPIENTS — verbatim
- Archive only — fixture: Records Desk only
- Inspect approved recipients → — verbatim
- When the wallet cannot check a rule, it does not sign. — verbatim
- Stop spending — verbatim
- Review a limit change — verbatim
- Inspect uncertain payment — verbatim
- RECENT SAFETY EVENTS · EXAMPLE — deviation
- Mon — deviation
- Archive added to approved recipients — deviation
- Limits still apply to every payment — deviation
- IN EFFECT — deviation
- Mon — deviation
- Daily limit set to 2,000 sats — deviation
- Spending rule changed — deviation
- IN EFFECT — deviation
- Last week — deviation
- Permission withdrawn: Scout, 120 sats to Birch Print — deviation
- Nothing was paid — deviation
- WITHDRAWN — deviation

## stop

- SAFETY — verbatim
- Stop new spending? — verbatim
- New spending requests will be blocked. This cannot undo a payment that has already been signed. — verbatim
- Stop new spending now — verbatim
- Leave spending on — verbatim

## stopped

- SAFETY — verbatim
- Spending stopped — verbatim
- No new payments may be signed. Already signed payments may still reach the network. — verbatim
- Check outstanding payment — verbatim

## hold

- SAFETY / RECOVERY — verbatim
- Do not retry this payment — verbatim
- Scout · 80 sats. The wallet may already have signed. Keep the payment record and your vault folder. New attempts against the same funds are blocked until the outcome is checked. A missing receipt is not proof of failure. — fixture: Courier · 75 sats. The wallet may already have signed. Keep the payment record and your vault folder. New attempts against the same funds are blocked until the outcome is checked. A missing receipt is not proof of failure.

## raise

- AGENTS / EXAMPLE REQUEST — deviation
- Raise the daily limit? — verbatim
- Scout wants to raise Everyday’s daily spending limit from 2,000 to 3,000 sats for future orders. This affects every agent using this vault, not just Scout. The single-payment limit stays at 500 sats. — fixture: Courier wants to raise Training’s daily spending limit from 1,800 to 2,800 sats for future orders. This affects every agent using this vault, not just Courier. The single-payment limit stays at 400 sats.
- Set daily limit to 3,000 sats — fixture: Set daily limit to 2,800 sats
- Deny request — deviation

## raised

- AGENTS / DECISION — deviation
- Daily limit raised — verbatim
- Everyday’s daily limit is now 3,000 sats. No payment was made. — fixture: Training’s daily limit is now 2,800 sats. No payment was made.

## limit

- SAFETY / OWNER DECISION — verbatim
- Lower the daily limit? — verbatim
- Everyday · Daily spending: 2,000 → 1,000 sats. Already used today: 250 sats. — fixture: Training · Daily spending: 2,800 → 900 sats. Already used today: 210 sats.
- This changes future payments, not past ones. Other limits and recipients stay the same. — verbatim
- Set daily limit to 1,000 sats — fixture: Set daily limit to 900 sats
- Keep current limit — verbatim

## limited

- SAFETY — verbatim
- Daily limit changed — verbatim
- Everyday now allows up to 1,000 sats per day. The single-payment and all-time limits have not changed. — fixture: Training now allows up to 900 sats per day. The single-payment and all-time limits have not changed.

## allowlist

- SAFETY / EVERYDAY — fixture: SAFETY / TRAINING
- Approved recipients — verbatim
- Archive is the only approved recipient. Removing Archive blocks future ordinary payments to it. No past payment changes. — fixture: Records Desk is the only approved recipient. Removing Records Desk blocks future ordinary payments to it. No past payment changes.
- Remove Archive — fixture: Remove Records Desk
- Keep Archive — fixture: Keep Records Desk

## recipient

- AGENTS / EXAMPLE REQUEST — deviation
- Let Scout pay Birch Print again? — fixture: Let Courier pay Juniper Press again?
- Scout wants Birch Print added to Everyday’s approved recipients for future payments. This is not a one-time permission. Current limits still apply. — fixture: Courier wants Juniper Press added to Training’s approved recipients for future payments. This is not a one-time permission. Current limits still apply.
- Add Birch Print to recipients — fixture: Add Juniper Press to recipients
- Deny request — deviation

## added

- AGENTS / DECISION — deviation
- Recipient added — verbatim
- Birch Print is now an approved recipient for Everyday. No payment was made. — fixture: Juniper Press is now an approved recipient for Training. No payment was made.

## removed

- SAFETY / EVERYDAY — fixture: SAFETY / TRAINING
- Recipient removed — verbatim
- No recipients remain approved for ordinary agent payments. An empty list is not permission to pay anyone. — verbatim
