# Safety home: computed text audit at 1104 × 741

App: built Electron renderer, fresh disposable smoke directory. Design: local `whole-app/safety.html` in Chromium. Both sampled after `document.fonts.ready`. Each row is one visible element containing direct text; repeated labels are retained. The fixture is deliberately not populated with the design’s example event history.

## Field differences (app → design)

All paired fields match except the shared mast status (“Signs only” versus “Test network”): fontSize: `13px` → `11.25px`, lineHeight: `20.15px` → `17.4375px`, color: `rgb(236, 233, 223)` → `rgb(156, 171, 159)`. It describes the real switch state, not a sample network. The fixture substitutions follow Ruling 19. The offline training disclosure and empty event message have no design equivalent; the mock vault name, fixed agent badge and example event records have no equivalent in the fresh fixture. The footer describes the actual offline environment.

## Raw computed values

### App

|Text|fontFamily|fontSize|fontWeight|lineHeight|color|letterSpacing|margin|fontVariationSettings|
|---|---|---|---|---|---|---|---|---|
|Skip to content|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(26, 19, 5)|normal|0px|normal|
|Wallet|"Chakra Petch", "IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|700|13.5px|rgb(255, 255, 255)|0.675px|0px|normal|
|Signs only|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(236, 233, 223)|normal|0px|normal|
|Wallet|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Agents|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|BoxSV|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Safety|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(236, 233, 223)|normal|0px|normal|
|Settings|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Coming soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|10.5px|500|12.6px|rgb(120, 136, 127)|1.47px|22px 14px 8px|normal|
|Gryd|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 74.1406px|normal|
|Access & payments|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px|normal|
|Makers|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 58.375px|normal|
|Offline training policy · No real funds or permissions|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|12.5px|400|19.375px|rgb(156, 171, 159)|normal|0px 0px 16px|normal|
|Safety · Training|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Spending rules|Fraunces, Georgia, serif|44px|560|45.76px|rgb(236, 233, 223)|-0.66px|8px 0px 22px|"SOFT" 50, "WONK" 1, "opsz" 144|
|Agent spending is on|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(236, 233, 223)|normal|0px|normal|
|One payment|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|400|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Up to, each payment|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(156, 171, 159)|normal|0px|normal|
|Today|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|210|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 1,800 sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Lower the daily limit →|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|All time|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|630|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 9,000 sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Allowed recipients|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Records Desk only|Fraunces, Georgia, serif|24px|560|26.4px|rgb(236, 233, 223)|normal|10px 0px 0px|normal|
|Inspect approved recipients →|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|When the wallet cannot check a rule, it does not sign.|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|17px|600|22.1px|rgb(236, 233, 223)|-0.085px|0px 0px 8px|normal|
|Stop spending|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(31, 12, 6)|normal|0px|normal|
|Review a limit change|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Inspect uncertain payment|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Recent safety events|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|No changes recorded.|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|6px 0px|normal|
|Fixture collection (network 0): these are not real, saleable Boxes. Keys stay on this device.|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|12.5px|400|19.375px|rgb(120, 136, 127)|normal|0px|normal|

### Design

|Text|fontFamily|fontSize|fontWeight|lineHeight|color|letterSpacing|margin|fontVariationSettings|
|---|---|---|---|---|---|---|---|---|
|Skip to content|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(26, 19, 5)|normal|0px|normal|
|Wallet|"Chakra Petch", "IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|700|13.5px|rgb(255, 255, 255)|0.675px|0px|normal|
|Everyday|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(236, 233, 223)|normal|0px|normal|
|Test network|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|11.25px|400|17.4375px|rgb(156, 171, 159)|normal|0px|normal|
|Wallet|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Agents|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|1|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(26, 19, 5)|normal|0px 0px 0px 76.7812px|normal|
|BoxSV|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Safety|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(236, 233, 223)|normal|0px|normal|
|Settings|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(156, 171, 159)|normal|0px|normal|
|Coming soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|10.5px|500|12.6px|rgb(120, 136, 127)|1.47px|22px 14px 8px|normal|
|Gryd|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 74.1406px|normal|
|Access & payments|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px|normal|
|Makers|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14px|500|21.7px|rgb(120, 136, 127)|normal|0px|normal|
|Soon|"IBM Plex Mono", ui-monospace, Consolas, monospace|9.5px|500|9.5px|rgb(120, 136, 127)|0.57px|0px 0px 0px 58.375px|normal|
|Safety · Everyday|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Spending rules|Fraunces, Georgia, serif|44px|560|45.76px|rgb(236, 233, 223)|-0.66px|8px 0px 22px|"SOFT" 50, "WONK" 1, "opsz" 144|
|Agent spending is on|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(236, 233, 223)|normal|0px|normal|
|One payment|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|500|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Up to, each payment|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(156, 171, 159)|normal|0px|normal|
|Today|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|250|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 2,000 sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Lower the daily limit →|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|All time|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|750|"IBM Plex Mono", ui-monospace, Consolas, monospace|30px|500|30px|rgb(236, 233, 223)|-0.6px|0px|normal|
|of 10,000 sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|400|20.925px|rgb(156, 171, 159)|normal|0px|normal|
|Allowed recipients|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Archive only|Fraunces, Georgia, serif|24px|560|26.4px|rgb(236, 233, 223)|normal|10px 0px 0px|normal|
|Inspect approved recipients →|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13.5px|500|20.925px|rgb(63, 227, 137)|normal|12px 0px 0px|normal|
|When the wallet cannot check a rule, it does not sign.|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|17px|600|22.1px|rgb(236, 233, 223)|-0.085px|0px 0px 8px|normal|
|Stop spending|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(31, 12, 6)|normal|0px|normal|
|Review a limit change|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Inspect uncertain payment|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|14.5px|500|14.5px|rgb(236, 233, 223)|normal|0px|normal|
|Recent safety events · Example|"IBM Plex Mono", ui-monospace, Consolas, monospace|11.5px|500|13.8px|rgb(221, 181, 100)|1.61px|0px|normal|
|Mon|"IBM Plex Mono", ui-monospace, Consolas, monospace|12.5px|400|12.5px|rgb(120, 136, 127)|normal|0px|normal|
|Archive added to approved recipients|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|0px|normal|
|Limits still apply to every payment|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(156, 171, 159)|normal|0px|normal|
|In effect|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(156, 171, 159)|1.1px|0px|normal|
|Mon|"IBM Plex Mono", ui-monospace, Consolas, monospace|12.5px|400|12.5px|rgb(120, 136, 127)|normal|0px|normal|
|Daily limit set to 2,000 sats|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|0px|normal|
|Spending rule changed|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(156, 171, 159)|normal|0px|normal|
|In effect|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(156, 171, 159)|1.1px|0px|normal|
|Last week|"IBM Plex Mono", ui-monospace, Consolas, monospace|12.5px|400|12.5px|rgb(120, 136, 127)|normal|0px|normal|
|Permission withdrawn: Scout, 120 sats to Birch Print|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|15px|400|23.25px|rgb(236, 233, 223)|normal|0px|normal|
|Nothing was paid|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|13px|400|20.15px|rgb(156, 171, 159)|normal|0px|normal|
|Withdrawn|"IBM Plex Mono", ui-monospace, Consolas, monospace|11px|500|11px|rgb(240, 116, 79)|1.1px|0px|normal|
|Design preview · No real funds, approvals or payments.|"IBM Plex Sans", system-ui, "Segoe UI", sans-serif|12.5px|400|19.375px|rgb(120, 136, 127)|normal|0px|normal|
