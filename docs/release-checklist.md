# First registry release checklist — @dogfood/wallet

Status: **local candidate gates pass — documentation reconciled for re-review;
NOT release-authorized.** The named local gates below pass at the exact
candidate `2086f0ca62285fa2139e680d8c1f3dd02589a31f`. Hosted CI and native
Linux launcher evidence remain unverified. Nothing here establishes registry
availability, publication, provenance issuance, native-Linux acceptance, or
final release authorization. A fresh independent re-review is required before
push or any human npm phase.

This document is operational, not product docs — it stays out of the package
(the `files` allowlist controls what ships; this file is not in it).

## Phase 0 — preflight (refreshed 2026-11-25 at exact candidate `2086f0ca`)

Candidate: `2086f0ca62285fa2139e680d8c1f3dd02589a31f` (`main` == `origin/main`
and working tree clean when dispatched). The evidence below is for that exact
SHA and supersedes the earlier `ad6b878`-era preflight.

- [x] Independent S9 repair review: focused inbox-tip exclusion tests
      **28/28**; full `bun test` **1526 passed / 0 failed** (9,586 expect
      calls across 84 files); typecheck passed. The original marked-inbox-tip
      production cases (production `payX402`, Gryd `mintAgent`) now exclude
      the tip.
- [x] Offline S9 release preflight (`t_90be38ef`): **PASS** at the same exact
      candidate — disposable-vault repro, negotiation-offer behavior, sweep
      exception, release-package `message_decrypt` MCP pinning; no product
      source changed.
- [x] Controller packed-package verification: `bun run verify:package`
      exit 0 — real `npm pack` + isolated consumer install; installed
      explicit-Bun CLI (init/address/status, receive-only address derivation),
      MCP discovery, `message_decrypt` pin, address/status and ALLOWLIST
      denial, optional module imports, merchant missing-payee rejection.
      Network forbidden at smoke time.
- [x] Pack inventory: **@dogfood/wallet@0.1.0 — 78 files, 243,389 B packed /
      831,973 B unpacked** — exactly the `files` allowlist + package.json; no
      tests/site/scripts/internal docs.
- [x] Version decision: ship **0.1.0** as-is (never published; no bump needed
      for the manual bootstrap).
- [x] Tag namespace clean (0 tags); local npm CLI 11.6.2 (≥11.5.1 ✓);
      `main` == `origin/main` at the candidate.
- Evidence report:
      `C:/Users/futur/.hermes/profiles/telegram3/cache/scratch/dogfood-s9-preflight/package-verification.md`;
      package log SHA-256
      `14f9c06f4b6451f510cec1897c2938df887af69860aebc179fbfcfc3360d7491`.
      Credential/secret screening validated the retained log and packed-file
      inventory. The verifier deleted its tarball during cleanup, so this is
      retained-log/inventory validation, **not** a fresh tarball-byte secret
      scan.
- Operational note: one earlier run at the old candidate showed 8 transient
      test failures during a WoC rate-limit window; immediate re-run was
      clean. If `prepublishOnly` aborts at publish time, wait ~2 min and
      re-run `npm publish --access public`.
- [ ] **Scope prerequisite (human):** registry search shows **0 packages
      under `@dogfood`**. Before publishing, confirm you own (or create,
      free for public packages) the npm org `dogfood` at
      npmjs.com/org/create — a scoped first publish requires membership in
      the scope's org (or a username match).

## Phase 1 — human at the keyboard (one-time, ~15 min)

Why manual: npm trusted publishing (OIDC) cannot create a brand-new package —
the registry entry must exist before a trusted publisher can be configured
(npm/cli#8544). So v0.1.0 publishes by hand; every release after goes through
the tag-triggered OIDC workflow (Phase 2, with a separately reviewed version
bump).

1. `npm login` — browser flow with your 2FA.
2. From the repo root: `npm publish --access public`
   - `prepublishOnly` runs `bun run verify && bun run verify:package`
     automatically; the publish aborts if either fails.
   - `--access public` is required for the first publish of a scoped package.
   - Expect an OTP prompt if your 2FA covers writes.
   - Local publishes cannot attach provenance (OIDC-only) — fine for 0.1.0;
     every CI release after this one carries it.
3. Verify it landed:
   - `npm view @dogfood/wallet` shows 0.1.0
   - In a scratch dir: `npm i -g @dogfood/wallet` then `dogfood-wallet --help`
4. Only after the registry package exists and is verified, configure the
   trusted publisher (npmjs.com → package → Settings → Trusted Publisher →
   GitHub Actions):
   - Organization/user: `futureman19`
   - Repository: `dogfood-wallet`
   - Workflow filename: `publish.yml` (exact, case-sensitive)
   - Environment: leave empty (the workflow has none)
   - Allowed actions: `npm publish`
   - ⚠️ npm expires a new trusted-publisher config if its first successful
     publish doesn't happen within 2 days — plan the Phase 2 reviewed bump
     and tag promptly after configuring trust.
5. Recommended hardening on the same settings page: disallow token-based
   publishing (OIDC becomes the only way to publish).
6. `npm logout` to clear the local credential.

## Phase 2 — prove the OIDC path (a later, separately reviewed release)

Never push `v0.1.0` for a first CI publication, and never reuse a version
consumed by the manual bootstrap.

1. Land a separately reviewed version bump, e.g.
   `npm version patch --no-git-tag-version` (0.1.1). Commit the bump.
2. `git tag v<version> && git push origin v<version>` — pushing the tag IS the
   release act; `.github/workflows/publish.yml` verifies the tag matches
   package.json, runs both verify gates, then `npm publish --provenance`.
3. Confirm the run in GitHub Actions and the provenance badge on npmjs.com.

## Phase 3 — after the first registry release

- [ ] README: replace "Registry installation becomes available after the
      human-gated first release" with the live install command.
- [ ] docs/package-install.md: same flip (both files are in the package
      allowlist — the docs list in `scripts/package.test.ts` must not change;
      editing content is fine, adding NEW doc files to `files` is a tripwire).
- [ ] Site: flip the `$ npm i -g @dogfood/wallet` CTA from the GitHub link to
      the real registry package; `cd site && vercel deploy --prod --yes`.
- [ ] Update the dogfood-wallet skill note (registry live, tag-release flow).
