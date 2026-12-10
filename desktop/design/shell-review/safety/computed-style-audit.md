# Safety home: computed text audit at 1104 × 741

App: built Electron renderer, fresh disposable smoke directory. Design: local `whole-app/safety.html` in Chromium. Both sampled after `document.fonts.ready`. Each row is one visible element containing direct text; repeated labels are retained. The fixture is deliberately not populated with the design’s example event history.

## Field differences (app → design)

Widths and heights are element border boxes in CSS pixels; lines count distinct text-range line positions. The three numeric spans each occupy one line. Geometry may differ with fixture copy and shell width. All paired typography and margin fields match except the shared mast status (“Signs only” versus “Test network”): width: `59.02` → `65.34`, height: `20.14` → `17.44`, fontSize: `13px` → `11.25px`, lineHeight: `20.15px` → `17.4375px`, color: `rgb(236, 233, 223)` → `rgb(156, 171, 159)`. It describes the real switch state, not a sample network. The fixture substitutions follow Ruling 19. The offline training disclosure and empty event message have no design equivalent; the mock vault name, fixed agent badge and example event records have no equivalent in the fresh fixture. The footer describes the actual offline environment.

## Raw computed values

### App

|Text|lines|width|height|fontFamily|fontSize|fontWeight|lineHeight|color|letterSpacing|margin|fontVariationSettings|
|---|---|---|---|---|---|---|---|---|---|---|---|
|Skip to content|1|121.36|35.25|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(26, 19, 5)|normal|0px|normal|
|Wallet|1|55.25|13.5|"Chakra Petch", "IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|700|13.5px|rgb(255, 255, 255)|0.675px|0px|normal|
|Signs only|1|59.02|20.14|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(236, 233, 223)|normal|0px|normal|
|Wallet|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Agents|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|BoxSV|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Safety|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(236, 233, 223)|normal|0px|normal|
|Settings|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Coming soon|1|180|12.59|"IBM Plex Mono", ui-monospace, Consolas, monospace|10.5px|500|12.6px|rgb(120, 136, 127)|1.47px|22px 14px 8px|normal|
|Gryd|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|1|37.09|17.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 74.1406px|normal|
|Access & payments|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|1|37.09|17.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px|normal|
|Makers|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|1|37.09|17.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 58.375px|normal|
|Offline training policy · No real funds or permissions|1|747.63|19.38|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|12.5px|400|19.375px|rgb(156, 171, 159)|normal|0px 0px 16px|normal|
|Safety · Training|1|747.63|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Spending rules|1|747.63|45.75|Fraunces, Georgia, serif|44px|560|45.76px|rgb(236, 233, 223)|-0.66px|8px 0px 22px|"SOFT" 50, "WONK" 1, "opsz" 144|
|Agent spending is on|1|168.22|32|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(236, 233, 223)|normal|0px|normal|
|One payment|1|128.91|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|400|1|52.2|30|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|sats|1|25.11|20.92|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Up to, each payment|2|128.91|46.5|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(156, 171, 159)|normal|0px|normal|
|Today|1|128.91|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|210|1|52.2|30|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 1,800 sats|2|66.7|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Lower the daily limit →|2|128.91|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|All time|1|128.91|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|630|1|52.2|30|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 9,000 sats|2|66.7|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Allowed recipients|2|128.91|27.59|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Records Desk only|2|128.91|52.78|Fraunces, Georgia, serif|24px|560|26.4px|rgb(236, 233, 223)|normal|10px 0px 0px|normal|
|Inspect approved recipients →|2|128.91|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|When the wallet cannot check a rule, it does not sign.|4|134.02|88.38|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|17px|600|22.1px|rgb(236, 233, 223)|-0.085px|0px 0px 8px|normal|
|Stop spending|1|128.89|40|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(31, 12, 6)|normal|0px|normal|
|Review a limit change|1|178.08|40|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Inspect uncertain payment|1|213.45|40|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Recent safety events|1|697.63|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|No changes recorded.|1|697.63|23.25|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|6px 0px|normal|
|Fixture collection (network 0): these are not real, saleable Boxes. Keys stay on this device.|1|858|54.38|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|12.5px|400|19.375px|rgb(120, 136, 127)|normal|0px|normal|

### Design

|Text|lines|width|height|fontFamily|fontSize|fontWeight|lineHeight|color|letterSpacing|margin|fontVariationSettings|
|---|---|---|---|---|---|---|---|---|---|---|---|
|Skip to content|1|121.36|35.25|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(26, 19, 5)|normal|0px|normal|
|Wallet|1|55.25|13.5|"Chakra Petch", "IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|700|13.5px|rgb(255, 255, 255)|0.675px|0px|normal|
|Everyday|1|205.05|34|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(236, 233, 223)|normal|0px|normal|
|Test network|1|65.34|17.44|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|11.25px|400|17.4375px|rgb(156, 171, 159)|normal|0px|normal|
|Wallet|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Agents|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|1|1|20.61|19|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(26, 19, 5)|normal|0px 0px 0px 76.7812px|normal|
|BoxSV|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Safety|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(236, 233, 223)|normal|0px|normal|
|Settings|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Coming soon|1|180|12.59|"IBM Plex Mono", ui-monospace, Consolas, monospace|10.5px|500|12.6px|rgb(120, 136, 127)|1.47px|22px 14px 8px|normal|
|Gryd|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|1|37.09|17.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 74.1406px|normal|
|Access & payments|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|1|37.09|17.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px|normal|
|Makers|1|208|42|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|1|37.09|17.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 58.375px|normal|
|Safety · Everyday|1|740|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Spending rules|1|740|45.75|Fraunces, Georgia, serif|44px|560|45.76px|rgb(236, 233, 223)|-0.66px|8px 0px 22px|"SOFT" 50, "WONK" 1, "opsz" 144|
|Agent spending is on|1|168.22|32|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(236, 233, 223)|normal|0px|normal|
|One payment|1|127|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|500|1|52.2|30|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|sats|1|25.11|20.92|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Up to, each payment|2|127|46.5|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(156, 171, 159)|normal|0px|normal|
|Today|1|127|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|250|1|52.2|30|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 2,000 sats|2|64.8|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Lower the daily limit →|2|127|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|All time|1|127|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|750|1|52.2|30|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 10,000 sats|2|64.8|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Allowed recipients|2|127|27.59|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Archive only|2|127|52.78|Fraunces, Georgia, serif|24px|560|26.4px|rgb(236, 233, 223)|normal|10px 0px 0px|normal|
|Inspect approved recipients →|2|127|41.84|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|When the wallet cannot check a rule, it does not sign.|4|125.58|88.38|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|17px|600|22.1px|rgb(236, 233, 223)|-0.085px|0px 0px 8px|normal|
|Stop spending|1|128.89|40|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(31, 12, 6)|normal|0px|normal|
|Review a limit change|1|178.08|40|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Inspect uncertain payment|1|213.45|40|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Recent safety events · Example|1|690|13.8|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Mon|1|74|12.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|12.5px|400|12.5px|rgb(120, 136, 127)|normal|0px|normal|
|Archive added to approved recipients|1|490.69|23.25|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|0px|normal|
|Limits still apply to every payment|1|490.69|20.14|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(156, 171, 159)|normal|0px|normal|
|In effect|1|89.31|23|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(156, 171, 159)|1.1px|0px|normal|
|Mon|1|74|12.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|12.5px|400|12.5px|rgb(120, 136, 127)|normal|0px|normal|
|Daily limit set to 2,000 sats|1|490.69|23.25|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|0px|normal|
|Spending rule changed|1|490.69|20.14|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(156, 171, 159)|normal|0px|normal|
|In effect|1|89.31|23|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(156, 171, 159)|1.1px|0px|normal|
|Last week|1|74|12.5|"IBM Plex Mono", ui-monospace, Consolas, monospace|12.5px|400|12.5px|rgb(120, 136, 127)|normal|0px|normal|
|Permission withdrawn: Scout, 120 sats to Birch Print|1|490.69|23.25|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|0px|normal|
|Nothing was paid|1|490.69|20.14|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(156, 171, 159)|normal|0px|normal|
|Withdrawn|1|89.31|23|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(240, 116, 79)|1.1px|0px|normal|
|Design preview · No real funds, approvals or payments.|1|868|54.38|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|12.5px|400|19.375px|rgb(120, 136, 127)|normal|0px|normal|
