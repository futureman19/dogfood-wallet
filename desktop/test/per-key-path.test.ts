import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// The per-key path has ended in the app (owner decision D20: one backup for everything; RULING 25 on
// dogfood-wallet#4 ended by this slice). Before wallet mode a Box key was a key of its own with a
// backup of its own (variant, password, files, 2-of-3 shares), and a Box move's fee was an input the
// owner pasted (a funding transaction, an output index, a WIF, a rate and a cap). In the app none of
// that is reachable any more: the BoxSV service is opened in WALLET MODE (main/index.ts), Box keys are
// derived from the wallet's seed, and a move's fee is paid from the wallet's own confirmed BSV.
//
// This gate names the per-key path's symbols and fails if production code under desktop/src names
// one, with the exceptions written below. The service keeps its no-wallet mode for the tests (and
// for nothing else: no tool opens BoxsvService) — test/service.test.ts and test/chain.test.ts run it.

const src = resolve(import.meta.dir, "../src");
const fwd = (path: string): string => path.split("\\").join("/");
const production = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: src })].map(fwd).filter((file) => !file.endsWith(".test.ts")).sort();
const text = (file: string): string => readFileSync(join(src, file), "utf8");

/** The per-key path lives on in exactly these production files: the service (its no-wallet mode, for the tests) and nothing else. */
const KEEPS_THE_NO_WALLET_MODE = new Set(["main/service.ts"]);
/** The wallet's own files and words that share a name with the per-key path: the wallet's backup (`backupPath`), the wallet's own BSV key (`wif`), the quote the wallet got (`rateSats`). */
const NOT_THE_PER_KEY_PATH = new Set(["main/wallet-store.ts", "shared/types.ts"]);

test("the per-key path is named by no production file under desktop/src outside the service's no-wallet mode", () => {
  expect(production.length).toBeGreaterThan(10);
  // the method, and the request shapes it takes
  const symbols = ["backupBox", "FeeInputRequest", "ReceiveRequest", "BackupBoxRequest", "BackupSource", "BackupTargets", "BackupFlow", "pickFunding", "fundingTxHex", "sharePaths"];
  const offenders: string[] = [];
  for (const file of production) {
    if (KEEPS_THE_NO_WALLET_MODE.has(file)) continue;
    const body = text(file);
    for (const symbol of symbols) if (new RegExp(`\\b${symbol}\\b`).test(body)) offenders.push(`${file}: ${symbol}`);
  }
  expect(offenders).toEqual([]);
});

test("the renderer has no field, button or sentence of the per-key path: no pasted fee, no key backup, no backup warning", () => {
  const renderer = production.filter((file) => file.startsWith("renderer/"));
  expect(renderer.length).toBeGreaterThan(5);
  // what the per-key screens said. (Each was on a screen before this slice; none is on one now.)
  const sentences = [
    "Funding transaction", "Output index", "Private key (WIF)", "Fee rate", "Max fee", "fee input", "separate payment input",
    "2-of-3", "plain shares", "sealed shares", "password-sealed", "Manage backups", "Verify current key backup",
    "Prepare to receive", "Inspect backup warning", "Backup needed", "Key held on this device", "backup warning",
    "Box keys are not in it yet", "This device has no verified backup", 'name: "backup"', "variant", "sharePaths", "fundingTxHex", "wif",
    // the outcome of a transfer to the owner's own receive ID said the receive key had a backup of its own
    "unused local receiving key with a verified backup",
  ];
  const offenders: string[] = [];
  for (const file of renderer) {
    const body = text(file);
    for (const sentence of sentences) if (body.includes(sentence)) offenders.push(`${file}: ${sentence}`);
  }
  expect(offenders).toEqual([]);
  // the per-key backup screen itself is gone
  expect(existsSync(join(src, "renderer/src/screens/BackupFlow.tsx"))).toBe(false);
  expect(existsSync(join(src, "renderer/src/screens/Receive.tsx"))).toBe(true);
  // a receive ID is asked for by name only; a move is signed by its plan ID only
  const api = text("shared/api.ts");
  expect(api).toMatch(/prepareReceive: \{ req: \{ label\?: string \}; res: KeyDto \}/);
  expect(api).toMatch(/signAction: \{ req: SignRequest; res: SignedDto \}/);
  expect(api).toMatch(/planAction: \{ req: PlanRequest; res: PlanDto \}/);
  const types = text("shared/types.ts");
  expect(types).toMatch(/export interface SignRequest \{\s*planId: string;\s*\}/);
  const plan = /export interface PlanRequest \{([\s\S]*?)\n\}/.exec(types)![1]!;
  expect(plan).not.toMatch(/\bfee\b/);
  for (const gone of ["FeeInputRequest", "ReceiveRequest", "BackupBoxRequest", "BackupSource", "BackupTargets", "backupBox"]) expect(`${api}\n${types}`).not.toContain(gone);
});

test("the app's own chain reads are the wallet's: the one fee input the main process knows is the offline fixture of the smoke run", () => {
  const main = production.filter((file) => file.startsWith("main/") && !KEEPS_THE_NO_WALLET_MODE.has(file) && !NOT_THE_PER_KEY_PATH.has(file));
  const offenders: string[] = [];
  for (const file of main) {
    const body = text(file);
    for (const symbol of ["fundingTxHex", "sharePaths", "backupBox", "FeeInputRequest"]) if (new RegExp(`\\b${symbol}\\b`).test(body)) offenders.push(`${file}: ${symbol}`);
  }
  expect(offenders).toEqual([]);
  // main/index.ts is the one production file that opens the service, and it opens it in wallet mode at both call sites (test/wallet-files.test.ts reads the same two lines)
  const openers = production.filter((file) => /BoxsvService\.open\(/.test(text(file)));
  expect(openers).toEqual(["main/index.ts"]);
});

test("the gate reports a wrong placement, and where it is", () => {
  const offenders: string[] = [];
  const body = "const fee: FeeInputRequest = { fundingTxHex: '', outputIndex: 0, wif: '', rateSats: '1', rateBytes: '200', maxFeeSats: '2000' };";
  for (const symbol of ["FeeInputRequest", "fundingTxHex", "sharePaths"]) if (new RegExp(`\\b${symbol}\\b`).test(body)) offenders.push(`renderer/src/screens/X.tsx: ${symbol}`);
  expect(offenders).toEqual(["renderer/src/screens/X.tsx: FeeInputRequest", "renderer/src/screens/X.tsx: fundingTxHex"]);
});

test("what still uses the service's no-wallet mode: the tests, and nothing under desktop/src but the service itself", () => {
  const tests = [...new Bun.Glob("**/*.ts").scanSync({ cwd: resolve(import.meta.dir) })].map(fwd).sort();
  const body = (file: string): string => readFileSync(join(import.meta.dir, file), "utf8");
  // files that open the service and never name the wallet option (every open of the drive's fixtures carries it, through `options`)
  const users = tests.filter((file) => /BoxsvService\.open\(/.test(body(file)) && !/wallet: \{ openStore/.test(body(file)));
  // these run the per-key path on purpose: the service's own behaviour without a wallet
  expect(users).toEqual(["chain.test.ts", "service.test.ts"]);
  const walletMode = tests.filter((file) => /wallet: \{ openStore/.test(body(file)));
  expect(walletMode).toEqual(["drive-journey.ts", "offline-chain.test.ts", "service-wallet.test.ts", "wallet-files.test.ts", "wallet-mode-app.test.ts"]);
});
