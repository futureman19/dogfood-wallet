# Package installation

The public package identity is **@dogfood/wallet@0.1.0** and its bin is
**dogfood-wallet**, pointing at `src/cli.ts` (`#!/usr/bin/env bun`). It ships
TypeScript source, not compiled Node JavaScript. **Bun >=1.3.9** must be installed
and available on PATH for generated launchers; 1.3.9 is the tested baseline.
Node alone is not a supported runtime. npm installs the package; Bun runs the CLI.

The package includes `src/chain-evidence.ts` and `src/chain-evidence-store.ts` as internal modules for [offline chain evidence](sovereignty-evidence.md). They add no package export, CLI command or MCP tool.

The internal `src/bsv-header-consensus.ts` module supplies [mainnet header consensus primitives](sovereignty-header-consensus.md). It is not connected to the wallet or an active chain. The source-only historical fixtures are excluded from the 94-entry package inventory.

## Registry install (primary path)

After the human-gated first registry release:

```sh
npm i -g @dogfood/wallet
dogfood-wallet --help
DOGFOOD_WALLET_DIR=/absolute/disposable/vault dogfood-wallet doctor
```

Follow [quickstart](quickstart.md) to select an explicit vault before `init`.
Do not fund disposable rehearsal vaults. Registry availability and global native
launcher acceptance are not established by local package checks. The quickstart
uses source commands; with the package installed, replace `bun src/cli.ts` with
`dogfood-wallet`.

## Source development

Clone the repository, run `bun install --frozen-lockfile`, then use
`bun --no-install /absolute/repo/src/cli.ts doctor`. Follow
[quickstart](quickstart.md) to explicitly select `DOGFOOD_WALLET_DIR` before init.
Source development and tests require the repository, including its lockfile and
fixtures; these are intentionally not bundled in the runtime package.

## Offline tarball fallback (no global writes)

Transfer a previously built tarball when registry package installation is unavailable.
A fully offline install also needs dependencies already cached or transferred; the
tarball does not vendor them.

From the source repository, with Bun and npm available:

```sh
npm pack --ignore-scripts --pack-destination /absolute/artifacts
mkdir /absolute/consumer
cd /absolute/consumer
bun init -y
bun add --ignore-scripts /absolute/artifacts/dogfood-wallet-0.1.0.tgz
```

For a selected **disposable, never-funded** vault, run the installed entrypoint:

```sh
DOGFOOD_WALLET_DIR=/absolute/disposable/vault bun --no-install /absolute/consumer/node_modules/@dogfood/wallet/src/cli.ts doctor
```

The package manager also creates a `node_modules/.bin/dogfood-wallet` launcher;
its platform-specific shim needs Bun on PATH. For MCP use the absolute Bun
executable, args `--no-install`, the absolute installed `src/cli.ts`, and `mcp`,
plus explicit `DOGFOOD_WALLET_DIR`. For global npm installs, locate the package
under `npm root -g` plus `/@dogfood/wallet/src/cli.ts`. No client cwd support is assumed. Global
installation and native launchers outside Linux remain separate release gates.
The package verifier's Ubuntu/Linux path directly executes the local installed
launcher for help/doctor; it does not replace it with `bun <bin-path>` on Linux.
This path passed locally under Ubuntu/WSL2 at `f320d007` (details below);
that run does not establish GitHub-hosted CI acceptance.

## Reproducible acceptance

```sh
bun install --frozen-lockfile
bun run verify
bun run verify:package
```

The last command needs npm and, by default, registry access for a fresh local Bun
consumer install. To rehearse without registry access, set `DOGFOOD_PACKAGE_BUN_CACHE`
to the absolute path of a Bun cache containing the repository's locked dependency
versions (normally the directory printed by `bun pm cache`). This mode uses those
versions and blocks remote downloads; it does not test fresh semver resolution.
The verifier creates a real tarball and checks npm's JSON inventory against an
exact public allowlist, then installs into scratch with lifecycle scripts disabled.
Runtime processes use `--no-install`, scrubbed environment and an explicitly
selected unfunded vault, from unrelated cwd. For the native Linux launcher check,
a scratch-only `bunfig.toml` sets `install.auto = "disable"` and loads the fetch-denying
preload; a fresh marker verifies that preload ran for each help/doctor invocation.
Other platforms report explicit-Bun bin checks, not native-launcher acceptance.
It checks installed help/doctor,
local addresses, MCP discovery/address/status and deny-by-default. It checks the six
BMP operations (verify, status, recover, advertise, request, offer) appear in CLI
help and stdio MCP discovery, then verifies the same synthetic OFFER through
`bmp-verify` and `bmp_verify` without a BMP vault. It imports optional
runtime modules with fetch forbidden. It never calls balance, providers or chain
endpoints, funds anything, publishes, or uses global installs. All generated
vault material, tarballs and consumer files are deleted on success or failure.
Set TEMP/TMP/TMPDIR to private scratch on Windows before running.

### Offline BMP operations

Use `dogfood-wallet bmp-<operation> --stdin` or `--file <path>` with one UTF-8 JSON object. In MCP, call `bmp_<operation>` with exactly `{"input":"<JSON document>"}`. The installed library exposes the same dispatcher and parser at `@dogfood/wallet/bmp`. The input limit is 1 MiB; history is an ordered array of at most 64 `{envelopeHex,receivedAt}` rows. Times are integer Unix seconds; envelope hex is lowercase.

| Operation | Required input | Result |
| --- | --- | --- |
| `verify` | `now`, `envelopeHex`; optional `history` | Action, SHA-256, creation/expiry and whether context was checked. Omitting history does not verify agreement. |
| `status` | `now`, `history` | Count, final authenticated action and digest (null for empty history). Receipt times come from the caller; this is not chain status. |
| `recover` | `recordKey` | `present` or `absent` for one readable local record, its type and `readOnly:true`. No record contents, retry decision or settlement claim. |
| `advertise`, `request`, `offer` | `now`, `created`, `expires`, `payload`, `history` | Signed action, envelope hex and SHA-256. Repeating the same valid fixture reproduces the same bytes; nothing is sent or persisted. |

`verify` and `status` need no vault. For the other four, the **operator**, not the caller, must set `DOGFOOD_BMP_DISPOSABLE_DIR` to an absolute path to a separate disposable directory. For signing, provision an isolated, unfunded test vault there; never use an ordinary wallet or real keys. Do not share that directory with an untrusted writer. Signing honors `STOP_SPENDING` and refuses an existing payment hold. Recovery reads only `bmp/<recordKey>.json` (maximum 512 KiB); keys are `requester`, `provider`, `selection`, `intent`, `coin`, `signed` or `payment`, a hyphen and 64 lowercase hex digits. No operation broadcasts, reads a chain, clears a hold or grants spending authority.

Only production modules and reviewed public operating docs/license are shipped.
The BMP service (`src/bmp-e1a.ts`) and bounded input parser (`src/bmp-e1a-input.ts`)
are shipped; the package does not need its source-tree test vectors at runtime.
The owner-only deposit module `src/gryd-deposit.ts` and its operating contract
`docs/gryd-deposit.md` are included; the synthetic deposit fixture and tests are
source-development-only and are not runtime dependencies.
No production module needs repository test vectors or other bundled data; those
vectors are development fixtures. Tests, test-support, site, deployment files,
internal verification records, lockfile and dev scripts are excluded. The installed
runtime dependency graph resolves from the consumer, not repository node_modules.
The consumer resolves declared ranges anew; repository frozen install reproducibility
does not freeze a downstream consumer's transitive tree. Keep its generated lockfile.

## Human-gated release and provenance

`.github/workflows/publish.yml` runs only for pushed `v*` tags, checks the tag
against the package version, installs with the frozen Bun lockfile, runs both
verification gates and publishes with provenance and public access. Releases are
serialized without cancelling an in-flight publish. npm also runs the same gates
through `prepublishOnly` on ordinary manual publication; do not bypass lifecycle
scripts for publishing. The workflow uses GitHub-hosted Ubuntu, Bun 1.3.9 and an
OIDC-capable Node/npm toolchain. No npm token secret is used.

The reviewed release candidate is `f320d007ee2d5dd6abd11b9ef843b395bef4d4c6`;
`main` == `origin/main` was verified there before this documentation-only
evidence update. That candidate's reviewed docs-only reconciliation was already
pushed. Full-suite/typecheck evidence (**1,526 tests passed**) belongs to product
predecessor `2086f0ca62285fa2139e680d8c1f3dd02589a31f`, not a rerun at
`f320d007`; the docs-only change's package tests were reviewed separately.

**Native Linux launcher acceptance: PASS at `f320d007`.** Card `t_95444d59`
passed unchanged `bun run verify:package` on Ubuntu 24.04.3 / WSL2, Linux x86_64,
with official Bun 1.3.9. Installed `node_modules/.bin/dogfood-wallet` help/doctor
ran directly via shebang/PATH, not `bun <bin-path>`. Both fetch-denying preload
and auto-install-disable markers passed, using an explicit disposable never-funded
vault and unrelated cwd. Installed CLI/address/status, MCP discovery/address/status
and ALLOWLIST denial, 63 runtime-module imports and merchant missing-payee
rejection passed. The controller reviewed the full 90-line package log and
commands, verified a clean worktree/diff and confirmed tool/home/tmp cleanup.

The `f320d007` package was **@dogfood/wallet@0.1.0 — 78 files, 243,841 packed
bytes / 833,120 unpacked bytes**. These are that candidate's measured sizes,
not sizes for a later tarball containing this documentation update. Retained WSL
evidence is `/home/futureman19/.cache/t_95444d59/` (`commands.sh`, `install.log`,
`verify-package.log`):

- `verify-package.log` SHA-256:
  `7b6fdf924280766fbd7bbff2b92629b85629bdea37de69d1694adcb7f935e3bc`.
- `commands.sh` SHA-256:
  `35a06d5b1ec1a9661b1bf45ccc6f6349663d1a6e16a8cf822923fe9e4177cdda`.

Hosted CI, npm registry installation/publication, provenance issuance and
trusted-publisher configuration remain unverified. Funded acceptance and explicit
owner release authorization remain gated. Native Linux local-launcher acceptance
does not prove global registry installation or acceptance on other platforms.

Only after explicit release authorization, the human release owner must follow
this manual-first sequence:

1. Create and own the free `dogfood` organization on npmjs.com (free for
   public packages), and enable two-factor authentication on the npm account.
2. Run `npm login` (browser flow with 2FA), then from the repository root
   manually publish the never-published `0.1.0`:
   `npm publish --access public`. `prepublishOnly` runs
   `bun run verify && bun run verify:package`; either gate failing aborts
   publication. `--access public` is required for the first publish of a
   scoped package; expect an OTP prompt if 2FA covers writes.
3. Verify the registry package: `npm view @dogfood/wallet` shows 0.1.0, and
   in a scratch dir `npm i -g @dogfood/wallet` runs `dogfood-wallet --help`.
4. Only after the registry package exists and is verified, configure the
   Trusted Publisher for `@dogfood/wallet`: GitHub repository
   `futureman19/dogfood-wallet`, workflow filename `publish.yml` (exact,
   case-sensitive), allowed action `npm publish`. The `v*` tag restriction is
   enforced by the GitHub workflow; do not assume npm offers a tag-pattern
   field.
5. A later CI release requires a separately reviewed version bump and a
   matching new tag. Never push `v0.1.0` for a first CI publication, and
   never reuse a version consumed by the manual bootstrap.

**Why manual first:** npm's [trust documentation](https://docs.npmjs.com/cli/v11/commands/npm-trust/)
requires the package to exist before configuring a trusted publisher — OIDC
trusted publishing cannot create a brand-new package (npm/cli#8544). That is
why `0.1.0` publishes by hand and every later release goes through the
tag-triggered OIDC workflow. Local manual publishes cannot attach provenance
(OIDC-only); CI releases carry it. Newly configured trust may expire if its
first successful publish does not happen promptly (npm expires a new config
after 2 days) — see the current
[Trusted Publishing requirements](https://docs.npmjs.com/trusted-publishers/)
before release. Nothing in the repository creates the organization,
configures registry trust, publishes, or creates tags automatically.

Dependency/license and security review, OS/ACL/durability and recovery acceptance,
and explicit release authorization remain human gates. Local green checks do not
prove registry authentication, provenance issuance, registry availability,
global registry-installed launcher acceptance, or funded acceptance.
