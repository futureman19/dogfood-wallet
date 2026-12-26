// The mint of a Quantum-Sealed Box, dry run only: deposit, then seal, then (if a price is given) list.
// Every transaction is built by the wallet core's own code (`planMove`, `quoteMove`, `executeGenesis`,
// `executeOwnerMove`, `KeyLedger`, `deriveBoxKey`), and in `build` every built transaction is run
// against the pinned compiled contract in the Script VM (`src/boxsv/core/vm.ts`).
//
// WHO SIGNS WHAT (G2.md section 4; design/issue42/derived-keys-spec.md 3.4-3.5)
//   deposit  the issuer's ordinary pay key pays (the fee input). No covenant input. The Box is born
//            PACKED, gen 0, owner = K(N,0): the receive key of the issuer wallet's line N.
//   seal     the OWNER signs: at mint the owner is the issuer's own wallet, so K(N,0) - derived from the
//            issuer wallet's boxSeed exactly as a buyer's key would be - signs the QPS2 message and
//            installs K(N,1). contentRef := SHA-256 of the Box's canonical content manifest. sealNo 1.
//   list     (only with a price) K(N,1) signs, installs K(N,2); price := the sale price, sellerHash := the
//            issuer's payout hash160. A buyer later claims (no owner signature) with their own key.
//
// NOTHING IS SENT. There is no broadcast code in this tool; the key that signed stays `signed` in the
// ledger (never released: the bytes were handed to nobody).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LockingScript, Transaction, UnlockingScript } from "@bsv/sdk";
import { executeGenesis, executeOwnerMove, quoteMove, MIN_CHANGE_SATS, type BoxReceipt, type Funding } from "../../../src/boxsv/core/build";
import { isHex20, toHex } from "../../../src/boxsv/core/bytes";
import { deriveBoxKey } from "../../../src/boxsv/core/derive";
import { KeyLedger } from "../../../src/boxsv/core/ledger";
import { TX_VERSION } from "../../../src/boxsv/core/message";
import { planMove, type BoxPlan, type FeeRate, type GenesisRequest, type MoveRequest, type WalletPolicy } from "../../../src/boxsv/core/plan";
import type { VmResult } from "../../../src/boxsv/core/vm";
import { contentRefOf, type ContentEntry, type LoadedContent } from "./content";
import { buildSplit, outputScriptHex, quoteSplit, syntheticRoot, type Coin, RICH_SATS, QUOTE_CAP_SATS } from "./coins";
import { NETWORK_NAME, type LoadedCollection } from "./descriptor";
import { PLAN_FORMAT, PLAN_VERSION, intentHashOf, planHashOf, short, totalsOf, type MintMode, type MintPlan, type MintPlanBody, type PlanBox, type PlanMove, type PlanSplit } from "./planfile";
import type { OpenedWallet } from "./wallet";
import { walletFingerprint } from "./wallet";

export type MintCode = "MINT_ARGUMENT" | "MINT_BOXES" | "MINT_CONTENT" | "MINT_POLICY" | "MINT_LEDGER" | "MINT_LINES" | "MINT_VM" | "MINT_QUOTE" | "MINT_WALLET";

/**
 * How many key lines beyond its counter the wallet app searches for a Box when it binds one
 * (desktop/src/main/line-bind.ts SEARCH_WINDOW; derived-keys-spec.md section 3.6, open item Q17). A Box
 * minted on a line outside the window is a Box the app will never find on import.
 */
export const SEARCH_WINDOW = 1_024;

export class MintRefused extends Error {
  readonly code: MintCode;
  constructor(code: MintCode, message: string) {
    super(message);
    this.name = "MintRefused";
    this.code = code;
  }
}

function refuse(code: MintCode, message: string): never {
  throw new MintRefused(code, message);
}

export interface MintParameters {
  mode: MintMode;
  /** Box numbers, any order; sorted here, each once. */
  boxes: readonly number[];
  /** The value of the Box output at deposit (sats). */
  boxValue: bigint;
  /** When set, a list move per Box at this price (sats), paid to `sellerHash160`. */
  listPrice: bigint | null;
  sellerHash160: string | null;
  feeRate: FeeRate;
  /** The issuer wallet's line index of the first Box: Box n sits on line firstLine + (n - 1). */
  firstLine: number;
  /**
   * The issuer wallet's key counter (the first line it has not issued; default 0). Every line the mint
   * uses must lie in [walletNextLine, walletNextLine + SEARCH_WINDOW): the window the wallet app searches
   * beyond its counter when it binds a Box.
   */
  walletNextLine?: number;
  /** Coin outputs per split transaction. */
  splitOutputs: number;
}

export interface MintIo {
  log(line: string): void;
  now(): Date;
  /** The Script VM check. The real one is `verifyInVm` of the wallet core. */
  vm(txHex: string, parentsHex: string[]): VmResult;
  /** The ledger root (the workdir): `build` records every one-time key it signs with. */
  workdir: string;
  descriptorFile: string;
  descriptorSha256: string;
  contentFile: string;
}

/** "1-3,7" -> [1,2,3,7]. Refuses anything else before a single key is touched. */
export function parseBoxes(spec: string): number[] {
  const out: number[] = [];
  for (const part of spec.split(",")) {
    const range = /^([1-9]\d{0,9})(?:-([1-9]\d{0,9}))?$/.exec(part.trim());
    if (!range) refuse("MINT_BOXES", `--boxes must be Box numbers and ranges like "1-3,7"; ${JSON.stringify(part)} is not`);
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (to < from) refuse("MINT_BOXES", `the range ${part.trim()} ends before it starts`);
    if (to - from > 10_000) refuse("MINT_BOXES", `the range ${part.trim()} is more than 10,001 Boxes`);
    for (let n = from; n <= to; n++) out.push(n);
  }
  if (out.length === 0) refuse("MINT_BOXES", "--boxes names no Box");
  return out;
}

interface Quoted { plan: BoxPlan; feeSats: bigint; budgetBytes: number }

/** A stand-in parent for a quote: output 0 carries the planned successor script, so the size is the real one. */
function standIn(scriptHex: string, satoshis: bigint): Transaction {
  const tx = new Transaction(TX_VERSION, [{ sourceTXID: "00".repeat(32), sourceOutputIndex: 0, unlockingScript: new UnlockingScript(), sequence: 0xffffffff }], [], 0);
  tx.addOutput({ satoshis: Number(satoshis), lockingScript: LockingScript.fromHex(scriptHex), change: false });
  return tx;
}

function decided<T>(decision: { ok: true; plan: T } | { ok: false; code: string; message: string }, what: string): T {
  if (!decision.ok) refuse("MINT_POLICY", `the wallet policy refused the ${what}: ${decision.message}. Nothing was built`);
  return decision.plan;
}

function coinRecord(coin: Coin): PlanMove["coin"] {
  return { txid: coin.txid, vout: coin.vout, satoshis: coin.satoshis.toString() };
}

/** The marker under `keys/` that names the wallet the ledger was opened with. */
export const LEDGER_WALLET_FILE = "wallet";

/**
 * Binds the one-time-key ledger to the wallet it is used with: the first build writes the wallet's
 * fingerprint (SHA-256 of the wallet file's header: magic, version, salt, IV) under `keys/`; a later open
 * with another wallet is refused. A one-time key is never signed with by two wallets.
 */
function bindLedgerToWallet(workdir: string, fingerprint: string | null): void {
  if (fingerprint === null) refuse("MINT_WALLET", "the issuer wallet's fingerprint could not be read: the key ledger cannot be bound to it");
  const file = join(workdir, "keys", LEDGER_WALLET_FILE);
  if (existsSync(file)) {
    let stored: unknown;
    try { stored = JSON.parse(readFileSync(file, "utf8")); } catch { stored = null; }
    const storedFingerprint = (stored as { fingerprint?: unknown } | null)?.fingerprint;
    if (storedFingerprint !== fingerprint) {
      refuse("MINT_LEDGER", `the key ledger in ${join(workdir, "keys")} was opened with another wallet (its marker names fingerprint ${String(storedFingerprint)}, this wallet's is ${fingerprint}): a one-time key is never signed with by two wallets. Use the wallet the ledger was opened with, or a new workdir with a new wallet. Nothing was built`);
    }
    return;
  }
  writeFileSync(file, `${JSON.stringify({ format: "boxsv-mint-ledger-wallet", version: 1, fingerprint }, null, 2)}\n`, { flag: "wx" });
}

/**
 * The mint: quotes every move (`plan`), or builds and checks every move (`build`), and returns the plan.
 */
export async function runMint(collection: LoadedCollection, content: LoadedContent, wallet: OpenedWallet, params: MintParameters, io: MintIo): Promise<MintPlan> {
  const template = collection.template;
  const policy: WalletPolicy = { network: collection.network };
  if (params.mode !== "plan" && params.mode !== "build") refuse("MINT_ARGUMENT", "the mode is plan or build");
  if (typeof params.boxValue !== "bigint" || params.boxValue < 1n) refuse("MINT_ARGUMENT", "--box-value must be a whole number of sats, at least 1");
  if (params.listPrice !== null && (typeof params.listPrice !== "bigint" || params.listPrice < 1n)) refuse("MINT_ARGUMENT", "--list-price must be a whole number of sats, at least 1");
  if (params.sellerHash160 !== null && (!isHex20(params.sellerHash160) || params.sellerHash160 === "00".repeat(20))) refuse("MINT_ARGUMENT", "--seller-hash160 must be 20 bytes of hex, not zero");
  if (params.feeRate.bytes < 1n || params.feeRate.sats < 0n) refuse("MINT_ARGUMENT", "the fee rate needs whole sats per whole bytes");
  if (!Number.isInteger(params.firstLine) || params.firstLine < 0 || params.firstLine > 0xffffffff) refuse("MINT_ARGUMENT", "--first-line must be a uint32");
  if (!Number.isInteger(params.splitOutputs) || params.splitOutputs < 1 || params.splitOutputs > 10_000) refuse("MINT_ARGUMENT", "--split-outputs must be 1..10,000");
  const sellerHash160 = params.listPrice === null ? null : params.sellerHash160 ?? wallet.hash160;

  // ---- the Boxes: each once, each a Box of the collection, each with a manifest ------------------------------
  const boxes = [...params.boxes].sort((a, b) => a - b);
  if (boxes.length === 0) refuse("MINT_BOXES", "no Box is named");
  for (let i = 1; i < boxes.length; i++) {
    if (boxes[i] === boxes[i - 1]) refuse("MINT_BOXES", `Box #${boxes[i]} is named twice: a Box is minted once. Nothing was built`);
  }
  // ---- the key lines: within the window the wallet app searches beyond the wallet's counter -----------------
  const walletNextLine = params.walletNextLine ?? 0;
  if (!Number.isInteger(walletNextLine) || walletNextLine < 0 || walletNextLine > 0x1_0000_0000) refuse("MINT_ARGUMENT", "--wallet-next-line must be the wallet's key counter: an integer from 0 to 2^32");
  const lastLine = params.firstLine + boxes.length - 1;
  if (params.firstLine < walletNextLine || lastLine >= walletNextLine + SEARCH_WINDOW) {
    refuse("MINT_LINES", `the Boxes would sit on key lines ${params.firstLine} to ${lastLine}, outside the wallet app's search window [${walletNextLine}, ${walletNextLine + SEARCH_WINDOW}) beyond the wallet's key counter: on import the wallet would never find them. Use --first-line inside the window, or --wallet-next-line for the wallet's real key counter. Nothing was built`);
  }
  if (content.document.collection.collectionId !== collection.collectionId) {
    refuse("MINT_CONTENT", `the content file was made for collection ${content.document.collection.collectionId}, the descriptor names ${collection.collectionId} (${collection.name})`);
  }
  interface BoxWork { n: number; line: number; boxId: string; entry: ContentEntry; contentRef: string; keyIds: [string, string, string] }
  const work: BoxWork[] = boxes.map((n) => {
    const boxId = collection.boxId(n);
    const entry = content.entryOf(n);
    const line = params.firstLine + (n - 1);
    if (line > 0xffffffff) refuse("MINT_ARGUMENT", `Box #${n} would sit on line ${line}: a line index is a uint32`);
    const keyIds: [string, string, string] = [wallet.keyId(line, 0), wallet.keyId(line, 1), wallet.keyId(line, 2)];
    return { n, line, boxId, entry, contentRef: contentRefOf(collection.collectionId, entry), keyIds };
  });
  const movesPerBox = params.listPrice === null ? 2 : 3;
  io.log(`collection "${collection.name}" (${collection.size} Boxes, network ${collection.network} ${NETWORK_NAME[collection.network]}), Boxes ${boxes.join(", ")}`);
  io.log(`issuer wallet: pay key hash160 ${wallet.hash160}, address ${wallet.address}; one key line per Box from line ${params.firstLine}`);
  io.log(`${params.mode}: ${movesPerBox} moves per Box, ${boxes.length * movesPerBox} in all. Nothing is sent.`);

  // ---- the quote of every move: sizes and fees, no signature ------------------------------------------------
  const rich = syntheticRoot(wallet.hash160, RICH_SATS, "quote");
  const richFunding: Funding = { quote: { rate: params.feeRate, maxFeeSats: QUOTE_CAP_SATS }, input: { source: rich.tx, outputIndex: 0 }, key: wallet.key, changeHash160: wallet.hash160 };
  const quote = (plan: BoxPlan, parent: Transaction | null): Quoted => {
    const settled = quoteMove(plan, template, parent, richFunding);
    return { plan, feeSats: settled.feeSats, budgetBytes: settled.budgetBytes };
  };
  interface Planned {
    box: BoxWork;
    deposit: Quoted;
    seal: Quoted;
    list: Quoted | null;
    /** the coin values: fee + 1,000 sats of change (+ the Box value for a deposit) */
    coinValues: bigint[];
  }
  const planned: Planned[] = work.map((box) => {
    const depositRequest: GenesisRequest = { action: "deposit", boxId: box.boxId, ownerKeyId: box.keyIds[0], satoshis: params.boxValue };
    const deposit = quote(decided(planMove(depositRequest, template, policy), "deposit"), null);
    const depositParent = standIn(deposit.plan.successorScriptHex, params.boxValue);
    const sealRequest: MoveRequest = { action: "seal", box: { txid: depositParent.id("hex"), vout: 0, satoshis: params.boxValue, scriptHex: deposit.plan.successorScriptHex }, targetKeyId: box.keyIds[1], manifestHash: box.contentRef };
    const seal = quote(decided(planMove(sealRequest, template, policy), "seal"), depositParent);
    let list: Quoted | null = null;
    if (params.listPrice !== null) {
      const sealParent = standIn(seal.plan.successorScriptHex, params.boxValue);
      const listRequest: MoveRequest = { action: "list", box: { txid: sealParent.id("hex"), vout: 0, satoshis: params.boxValue, scriptHex: seal.plan.successorScriptHex }, targetKeyId: box.keyIds[2], amount: params.listPrice, payHash160: sellerHash160! };
      list = quote(decided(planMove(listRequest, template, policy), "list"), sealParent);
    }
    const coinValues = [deposit.feeSats + params.boxValue + MIN_CHANGE_SATS, seal.feeSats + MIN_CHANGE_SATS, ...(list ? [list.feeSats + MIN_CHANGE_SATS] : [])];
    return { box, deposit, seal, list, coinValues };
  });
  const allCoinValues = planned.flatMap((p) => p.coinValues);

  // ---- the split: one coin per move, from one root ---------------------------------------------------------------
  const chunkCount = Math.ceil(allCoinValues.length / params.splitOutputs);
  const splitQuotes = Array.from({ length: chunkCount }, (_, i) => {
    const count = Math.min(params.splitOutputs, allCoinValues.length - i * params.splitOutputs);
    return { count, ...quoteSplit(count, params.feeRate) };
  });
  const rootValue = allCoinValues.reduce((a, b) => a + b, 0n) + splitQuotes.reduce((a, q) => a + q.feeSats, 0n) + MIN_CHANGE_SATS;
  const root = syntheticRoot(wallet.hash160, rootValue, "root");
  // every transaction the build makes goes through the Script VM against the pinned contract, splits included
  const vmOf = (what: string, txHex: string, parents: string[], oneTime = false): string => {
    const result = io.vm(txHex, parents);
    if (!result.success) {
      refuse("MINT_VM", `the pinned contract REJECTED the ${what} this wallet built (${result.error ?? "script failed"}${result.input === null ? "" : `, at input ${result.input}`}). Nothing was sent${oneTime ? "; the key that signed is used and stays archived in the key ledger, never signed again" : ""}`);
    }
    return "ACCEPTED";
  };
  const splits: PlanSplit[] = [];
  const coins: Coin[] = [];
  if (params.mode === "build") {
    let input: Coin = root;
    let offset = 0;
    for (const q of splitQuotes) {
      const built = await buildSplit({ input, key: wallet.key, values: allCoinValues.slice(offset, offset + q.count), feeRate: params.feeRate, feeSats: q.feeSats });
      const vm = vmOf(`split ${splits.length + 1} (an ordinary P2PKH transaction)`, built.hex, [input.hex]);
      splits.push({ txid: built.txid, bytes: built.bytes, feeSats: built.feeSats.toString(), changeSats: built.changeSats.toString(), input: coinRecord(input), coins: q.count, txHex: built.hex, vm });
      coins.push(...built.coins);
      io.log(`split ${splits.length}: ${built.txid}, ${built.bytes} bytes, fee ${built.feeSats} sats, ${q.count} coins, change ${built.changeSats} sats - Script VM ${vm}`);
      input = built.coin;
      offset += q.count;
    }
  } else {
    let satoshis = rootValue;
    for (const q of splitQuotes) {
      satoshis -= allCoinValues.slice(splits.length * params.splitOutputs, splits.length * params.splitOutputs + q.count).reduce((a, b) => a + b, 0n) + q.feeSats;
      splits.push({ txid: "00".repeat(32), bytes: q.bytes, feeSats: q.feeSats.toString(), changeSats: satoshis.toString(), input: { txid: "00".repeat(32), vout: 0, satoshis: "0" }, coins: q.count, txHex: null, vm: null });
    }
  }

  // ---- the moves -----------------------------------------------------------------------------------------------
  const ledger = params.mode === "build" ? KeyLedger.open(io.workdir) : null;
  if (ledger) bindLedgerToWallet(io.workdir, walletFingerprint(io.workdir));
  let coinIndex = 0;
  const takeCoin = (): Coin => {
    const coin = coins[coinIndex++];
    if (!coin) refuse("MINT_QUOTE", "the split made fewer coins than the moves need");
    return coin;
  };
  const fundingWith = (coin: Coin, cap: bigint): Funding => ({ quote: { rate: params.feeRate, maxFeeSats: cap }, input: { source: coin.tx, outputIndex: coin.vout }, key: wallet.key, changeHash160: wallet.hash160 });
  const checkVm = (what: string, receipt: BoxReceipt, parents: string[]): string => vmOf(what, receipt.txHex, parents, true);
  const recordOf = (box: BoxWork, action: PlanMove["action"], quoted: Quoted, plan: BoxPlan, coin: Coin | null, coinValue: bigint, receipt: BoxReceipt | null, vm: string | null): PlanMove => {
    const lamport = receipt?.lamport ?? null;
    return {
      n: box.n, action, line: box.line, boxId: box.boxId,
      targetKeyId: plan.successor.owner, signingKeyId: lamport?.keyId ?? null, messageDigest: lamport?.messageDigest ?? null,
      contentRef: action === "seal" ? box.contentRef : null,
      price: action === "list" ? params.listPrice!.toString() : null, sellerHash: action === "list" ? sellerHash160 : null,
      planDigest: plan.digest,
      coin: coin ? coinRecord(coin) : { txid: "00".repeat(32), vout: 0, satoshis: coinValue.toString() },
      bytes: receipt ? receipt.bytes : quoted.budgetBytes,
      quotedBytes: quoted.budgetBytes,
      feeSats: (receipt ? receipt.feeSats : quoted.feeSats).toString(),
      changeSats: MIN_CHANGE_SATS.toString(),
      txid: receipt?.txid ?? null, txHex: receipt?.txHex ?? null, vm,
    };
  };
  const built = async (box: BoxWork, what: string, quoted: Quoted, spentHex: string[], build: (coin: Coin, cap: bigint) => Promise<{ receipt: BoxReceipt; plan: BoxPlan }>): Promise<{ move: PlanMove; receipt: BoxReceipt; coin: Coin }> => {
    const coin = takeCoin();
    const { receipt, plan } = await build(coin, quoted.feeSats);
    if (receipt.feeSats !== quoted.feeSats) {
      refuse("MINT_QUOTE", `the ${what} of Box #${box.n} costs ${receipt.feeSats} sats, not the ${quoted.feeSats} the plan quoted: the coin was sized for the quote. Nothing was sent`);
    }
    const vm = checkVm(what, receipt, [...spentHex, coin.hex]);
    io.log(`Box #${box.n} ${what}: ${receipt.txid}, ${receipt.bytes} bytes, fee ${receipt.feeSats} sats, coin ${coin.satoshis} sats - Script VM ${vm}${receipt.lamport ? `, signed with key ${short(receipt.lamport.keyId)}` : ""}`);
    return { move: recordOf(box, receipt.action as PlanMove["action"], quoted, plan, coin, coin.satoshis, receipt, vm), receipt, coin };
  };

  const planBoxes: PlanBox[] = [];
  for (const p of planned) {
    const { box } = p;
    const depositRequest: GenesisRequest = { action: "deposit", boxId: box.boxId, ownerKeyId: box.keyIds[0], satoshis: params.boxValue };
    let deposit: PlanMove;
    let seal: PlanMove;
    let list: PlanMove | null = null;
    if (params.mode === "plan") {
      deposit = recordOf(box, "deposit", p.deposit, p.deposit.plan, null, p.coinValues[0]!, null, null);
      seal = recordOf(box, "seal", p.seal, p.seal.plan, null, p.coinValues[1]!, null, null);
      if (p.list) list = recordOf(box, "list", p.list, p.list.plan, null, p.coinValues[2]!, null, null);
      io.log(`Box #${box.n}: deposit at most ${p.deposit.budgetBytes} bytes, fee ${p.deposit.feeSats} sats; seal at most ${p.seal.budgetBytes} bytes, fee ${p.seal.feeSats} sats${p.list ? `; list at most ${p.list.budgetBytes} bytes, fee ${p.list.feeSats} sats` : ""}`);
    } else {
      const d = await built(box, "deposit", p.deposit, [], async (coin, cap) => {
        const plan = decided(planMove(depositRequest, template, policy), "deposit");
        return { receipt: await executeGenesis({ request: depositRequest, template, policy, parent: null, funding: fundingWith(coin, cap) }), plan };
      });
      deposit = d.move;
      const depositTx = Transaction.fromHex(d.receipt.txHex);
      const deposited = { txid: d.receipt.txid, vout: 0, satoshis: params.boxValue, scriptHex: outputScriptHex(depositTx, 0) };
      const sealRequest: MoveRequest = { action: "seal", box: deposited, targetKeyId: box.keyIds[1], manifestHash: box.contentRef };
      const s = await built(box, "seal", p.seal, [d.receipt.txHex], async (coin, cap) => {
        const plan = decided(planMove(sealRequest, template, policy), "seal");
        // A one-time key signs once: the device's ledger must hold nothing for the key the Box shows as owner.
        if (ledger!.retrieve(box.keyIds[0]) !== null || ledger!.isConsumed(box.keyIds[0])) {
          refuse("MINT_LEDGER", `this device's key ledger already holds a record for key ${box.keyIds[0]} (Box #${box.n}, seal): a one-time key is never signed with twice. Use a new workdir and a new disposable wallet. Nothing was signed`);
        }
        return { receipt: (await executeOwnerMove({
          request: sealRequest, template, policy, parent: depositTx, funding: fundingWith(coin, cap), ledger: ledger!, intentId: `boxsv-mint-${box.n}-seal`,
          // the deriver is called once, after the reservation (derived-keys-spec 3.3); the core destroys the key
          owner: () => deriveBoxKey(wallet.boxSeed, box.line, 0),
        })).receipt, plan };
      });
      seal = s.move;
      if (p.list) {
        const sealTx = Transaction.fromHex(s.receipt.txHex);
        const sealed = { txid: s.receipt.txid, vout: 0, satoshis: params.boxValue, scriptHex: outputScriptHex(sealTx, 0) };
        const listRequest: MoveRequest = { action: "list", box: sealed, targetKeyId: box.keyIds[2], amount: params.listPrice!, payHash160: sellerHash160! };
        const l = await built(box, "list", p.list, [s.receipt.txHex], async (coin, cap) => {
          const plan = decided(planMove(listRequest, template, policy), "list");
          if (ledger!.retrieve(box.keyIds[1]) !== null || ledger!.isConsumed(box.keyIds[1])) {
            refuse("MINT_LEDGER", `this device's key ledger already holds a record for key ${box.keyIds[1]} (Box #${box.n}, list): a one-time key is never signed with twice. Nothing was signed`);
          }
          return { receipt: (await executeOwnerMove({
            request: listRequest, template, policy, parent: sealTx, funding: fundingWith(coin, cap), ledger: ledger!, intentId: `boxsv-mint-${box.n}-list`,
            owner: () => deriveBoxKey(wallet.boxSeed, box.line, 1),
          })).receipt, plan };
        });
        list = l.move;
      }
    }
    planBoxes.push({
      n: box.n, label: box.entry.label, boxId: box.boxId, line: box.line, keyIds: box.keyIds, contentRef: box.contentRef,
      files: box.entry.files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes })), deposit, seal, list,
    });
  }
  if (params.mode === "build" && coinIndex !== coins.length) refuse("MINT_QUOTE", `the split made ${coins.length} coins and the moves used ${coinIndex}`);

  const body: Omit<MintPlanBody, "intentHash"> = {
    format: PLAN_FORMAT, version: PLAN_VERSION, mode: params.mode, createdAt: io.now().toISOString(),
    tool: { name: "boxsv-mint", repository: "futureman19/dogfood-wallet", contractArtifactMd5: collection.template.artifactMd5 },
    dryRun: { nothingSent: true, note: "Nothing is sent. A dry run: planned, built with disposable keys and checked in the Script VM; this tool has no broadcast code." },
    collection: {
      descriptorFile: io.descriptorFile, descriptorSha256: io.descriptorSha256, format: collection.descriptor.format, label: collection.label, name: collection.name,
      network: collection.descriptor.network, networkName: NETWORK_NAME[collection.network], issuerKind: collection.issuerKind, issuerId: collection.issuerId,
      collectionId: collection.collectionId, size: collection.size, maskedTemplateHash: collection.maskedTemplateHash, artifactMd5: collection.artifactMd5,
    },
    content: { file: io.contentFile, sha256: content.fileSha256, format: content.document.format, version: content.document.version, entries: content.entries.size },
    issuerWallet: { kind: "disposable-dry-run", payHash160: wallet.hash160, address: wallet.address, fingerprint: walletFingerprint(io.workdir) ?? "unknown" },
    parameters: {
      boxes, boxValue: params.boxValue.toString(), listPrice: params.listPrice === null ? null : params.listPrice.toString(), sellerHash160,
      feeRate: { sats: params.feeRate.sats.toString(), bytes: params.feeRate.bytes.toString() }, firstLine: params.firstLine, walletNextLine, splitOutputs: params.splitOutputs, movesPerBox,
    },
    root: { ...coinRecord(root), label: "root" },
    splits, boxes: planBoxes,
    totals: { boxes: 0, moves: 0, bytes: 0, feeSats: "0", splitFeeSats: "0", splitBytes: 0, coinsSats: "0", boxValueSats: "0", issuerNeedsSats: "0", changeReturnedSats: "0" },
  };
  const totals = totalsOf(body);
  const withTotals = { ...body, totals };
  const plan: MintPlan = { ...withTotals, intentHash: intentHashOf(withTotals), planHash: "" };
  plan.planHash = planHashOf(plan);
  return plan;
}
