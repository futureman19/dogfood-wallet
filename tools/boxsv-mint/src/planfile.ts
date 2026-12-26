// The public plan file, format `boxsv-mint-plan/v1`: everything the owner reads before any funded run,
// and everything an independent verifier needs to replay the dry run. PUBLIC FACTS ONLY: ids, key IDs,
// sizes, fees, transaction hex. Never a key, a seed, a WIF or a password.
//
// `planHash` = SHA-256 of the canonical JSON of the plan without the `planHash` field (bytes.ts
// canonicalJson: sorted keys, no whitespace, integers only). One byte changed anywhere and the hash
// differs: the funded run shows this hash and the owner confirms it before anything is sent.
import { canonicalSha256 } from "../../../src/boxsv/core/bytes";

export const PLAN_FORMAT = "boxsv-mint-plan";
export const PLAN_VERSION = 1;

export type MintMode = "plan" | "build";
export type MintAction = "deposit" | "seal" | "list";

export interface PlanCoin {
  txid: string;
  vout: number;
  satoshis: string;
}

export interface PlanMove {
  n: number;
  action: MintAction;
  /** The issuer wallet's line index of this Box. */
  line: number;
  boxId: string;
  /** The key ID the move installs as the owner: deposit K(N,0), seal K(N,1), list K(N,2). */
  targetKeyId: string;
  /** The one-time key that signed (seal, list); null for a deposit, which the ordinary pay key pays. */
  signingKeyId: string | null;
  /** SHA-256 of the QPS2 message the one-time key signed. */
  messageDigest: string | null;
  /** seal only: SHA-256 of the Box's canonical content manifest. */
  contentRef: string | null;
  /** list only. */
  price: string | null;
  sellerHash: string | null;
  /** The wallet core's plan digest (plan.ts): the move re-derives to it or nothing is built. */
  planDigest: string;
  /** The one fee coin of this move: a P2PKH output of the issuer's pay key. */
  coin: PlanCoin;
  /** plan: the quoted upper bound. build: the signed size. */
  bytes: number;
  /** The quote's budget: the transaction at its widest. The fee is exactly this at the stated rate. */
  quotedBytes: number;
  feeSats: string;
  changeSats: string;
  /** null in a plan: `plan` quotes an owner move, it never signs one. */
  txid: string | null;
  txHex: string | null;
  /** build: "ACCEPTED" or the Script VM's error. plan: null. */
  vm: string | null;
}

export interface PlanBox {
  n: number;
  label: string;
  boxId: string;
  line: number;
  /** K(N,0), K(N,1), K(N,2) of the issuer wallet's seed: the receive key and the two keys that follow. */
  keyIds: [string, string, string];
  contentRef: string;
  files: { path: string; sha256: string; bytes: number }[];
  deposit: PlanMove;
  seal: PlanMove;
  list: PlanMove | null;
}

export interface PlanSplit {
  txid: string;
  bytes: number;
  feeSats: string;
  changeSats: string;
  input: PlanCoin;
  coins: number;
  txHex: string | null;
  /** build: ACCEPTED by the pinned contract in the Script VM. plan: null (nothing built). */
  vm: string | null;
}

export interface PlanTotals {
  boxes: number;
  moves: number;
  /** Sum of the moves' bytes (the quoted upper bounds in a plan). */
  bytes: number;
  /** The fee bill: sum of the moves' fees at the given rate. */
  feeSats: string;
  /** The split transactions' own fees. */
  splitFeeSats: string;
  splitBytes: number;
  /** Sum of the coin values the split creates (fees + 1,000 sats change per move + the Box values). */
  coinsSats: string;
  /** The Box values locked inside the Boxes at deposit: not a fee, they stay in the Boxes. */
  boxValueSats: string;
  /** The one confirmed coin the issuer wallet must hold before the run: coins + split fees + 1,000 sats. */
  issuerNeedsSats: string;
  /** What comes back to the issuer as change: 1,000 per move + 1,000 on the last split. */
  changeReturnedSats: string;
}

/** What the tool compares its own measurement with: the estimate of dogfood-wallet#4 comment 8025322365. */
export const ISSUE_4_ESTIMATE = {
  boxes: 201,
  depositFee: 37_296n,
  sealFee: 100_061n,
  source: "dogfood-wallet#4 comment 8025322365 (2026-12-24): 201 x (37,296 + 100,061) sats, rehearsal steps 1-2 at 1 sat/byte, an estimate",
} as const;

export interface MintPlan {
  format: typeof PLAN_FORMAT;
  version: typeof PLAN_VERSION;
  mode: MintMode;
  createdAt: string;
  tool: { name: "boxsv-mint"; repository: "futureman19/dogfood-wallet"; contractArtifactMd5: string };
  dryRun: {
    nothingSent: true;
    note: string;
  };
  collection: {
    descriptorFile: string;
    descriptorSha256: string;
    format: string;
    label: string;
    name: string;
    network: string;
    networkName: string;
    issuerKind: string;
    issuerId: string;
    collectionId: string;
    size: number;
    maskedTemplateHash: string;
    artifactMd5: string;
  };
  content: { file: string; sha256: string; format: string; version: number; entries: number };
  issuerWallet: { kind: "disposable-dry-run"; payHash160: string; address: string; fingerprint: string };
  parameters: {
    boxes: number[];
    boxValue: string;
    listPrice: string | null;
    sellerHash160: string | null;
    feeRate: { sats: string; bytes: string };
    firstLine: number;
    /** The issuer wallet's key counter the lines were checked against (not part of the intent). */
    walletNextLine: number;
    splitOutputs: number;
    movesPerBox: number;
  };
  /** The never-funded root of the dry run: in a funded run, the one confirmed coin the issuer wallet needs. */
  root: PlanCoin & { label: string };
  splits: PlanSplit[];
  boxes: PlanBox[];
  totals: PlanTotals;
  /**
   * SHA-256 of the INTENT (see `MintIntent`): everything a dry run and a funded run of the same mint must
   * agree on, and nothing that depends on the wallet or the moment. A dry run approves the intent; the
   * funded run's plan carries the same intent hash when it is the same mint.
   */
  intentHash: string;
  /** SHA-256 of this plan file, byte for byte (canonical JSON without this field). What a funded run's owner approves: the exact bytes. */
  planHash: string;
}

/**
 * The intent of a mint: the collection (its ids and the compiled contract), the content file, the
 * parameters, and per Box the line, the boxId and the contentRef. Wallet-independent by construction: no
 * key ID, no address, no timestamp, no path, no signed byte. `seller: "issuer-wallet"` means the list
 * pays the issuer wallet's own address (whatever that wallet is).
 */
export interface MintIntent {
  format: "boxsv-mint-intent";
  version: 1;
  collection: { issuerId: string; collectionId: string; network: string; artifactMd5: string; maskedTemplateHash: string };
  contentSha256: string;
  parameters: {
    boxes: number[];
    boxValue: string;
    listPrice: string | null;
    seller: string;
    feeRate: { sats: string; bytes: string };
    firstLine: number;
    splitOutputs: number;
  };
  boxes: { n: number; boxId: string; line: number; contentRef: string }[];
}

export type MintPlanBody = Omit<MintPlan, "planHash">;

export function intentOf(plan: Pick<MintPlan, "collection" | "content" | "parameters" | "boxes">): MintIntent {
  const p = plan.parameters;
  return {
    format: "boxsv-mint-intent", version: 1,
    collection: {
      issuerId: plan.collection.issuerId, collectionId: plan.collection.collectionId, network: plan.collection.network,
      artifactMd5: plan.collection.artifactMd5, maskedTemplateHash: plan.collection.maskedTemplateHash,
    },
    contentSha256: plan.content.sha256,
    parameters: {
      boxes: p.boxes, boxValue: p.boxValue, listPrice: p.listPrice, seller: p.sellerHash160 ?? "issuer-wallet",
      feeRate: { sats: p.feeRate.sats, bytes: p.feeRate.bytes }, firstLine: p.firstLine, splitOutputs: p.splitOutputs,
    },
    boxes: plan.boxes.map((box) => ({ n: box.n, boxId: box.boxId, line: box.line, contentRef: box.contentRef })),
  };
}

export function intentHashOf(plan: Pick<MintPlan, "collection" | "content" | "parameters" | "boxes">): string {
  return canonicalSha256(intentOf(plan));
}

export function planHashOf(body: MintPlanBody): string {
  const { planHash: _ignored, ...rest } = body as MintPlan;
  return canonicalSha256(rest);
}

export function totalsOf(body: Omit<MintPlanBody, "totals" | "intentHash">): PlanTotals {
  let moves = 0;
  let bytes = 0;
  let fee = 0n;
  let coins = 0n;
  let boxValue = 0n;
  let change = 0n;
  let splitFee = 0n;
  let splitBytes = 0;
  for (const box of body.boxes) {
    boxValue += BigInt(body.parameters.boxValue);
    for (const move of [box.deposit, box.seal, box.list]) {
      if (!move) continue;
      moves++;
      bytes += move.bytes;
      fee += BigInt(move.feeSats);
      coins += BigInt(move.coin.satoshis);
      change += BigInt(move.changeSats);
    }
  }
  for (const split of body.splits) {
    splitFee += BigInt(split.feeSats);
    splitBytes += split.bytes;
    change += BigInt(split.changeSats);
  }
  return {
    boxes: body.boxes.length, moves, bytes, feeSats: fee.toString(), splitFeeSats: splitFee.toString(), splitBytes,
    coinsSats: coins.toString(), boxValueSats: boxValue.toString(), issuerNeedsSats: BigInt(body.root.satoshis).toString(), changeReturnedSats: change.toString(),
  };
}

/** Sums the per-move numbers again from the moves themselves: what the tests compare the totals with. */
export function moveSums(boxes: readonly PlanBox[]): { bytes: number; feeSats: bigint; coinsSats: bigint; moves: number } {
  let bytes = 0; let fee = 0n; let coins = 0n; let moves = 0;
  for (const box of boxes) for (const move of [box.deposit, box.seal, box.list]) {
    if (!move) continue;
    moves++; bytes += move.bytes; fee += BigInt(move.feeSats); coins += BigInt(move.coin.satoshis);
  }
  return { bytes, feeSats: fee, coinsSats: coins, moves };
}

export function short(hex: string, head = 8, tail = 4): string {
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

const sats = (value: string | bigint | number): string => value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The plan as a plain-English markdown page for the owner. */
export function renderMarkdown(plan: MintPlan): string {
  const c = plan.collection;
  const t = plan.totals;
  const p = plan.parameters;
  const lines: string[] = [];
  lines.push(`# BoxSV mint ${plan.mode} - ${c.name}`);
  lines.push("");
  lines.push(`**Nothing is sent.** This is a dry run: every transaction below was built and checked, and none was broadcast. This tool has no broadcast code.`);
  lines.push("");
  lines.push(`| | |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Mode | ${plan.mode}${plan.mode === "plan" ? " (quoted sizes and fees; nothing signed)" : " (built, signed with disposable keys, accepted by the pinned contract in the Script VM)"} |`);
  lines.push(`| Collection | "${c.name}", ${c.size} Boxes, network ${c.network} (${c.networkName}), issuer ${c.issuerKind}, label ${c.label} |`);
  lines.push(`| issuerId / collectionId | ${c.issuerId} / ${c.collectionId} |`);
  lines.push(`| Contract | artifact md5 ${c.artifactMd5}, masked template hash ${c.maskedTemplateHash} |`);
  lines.push(`| Content file | ${plan.content.file} (sha256 ${plan.content.sha256}) |`);
  lines.push(`| Boxes | ${p.boxes.join(", ")} (${t.boxes} Box${t.boxes === 1 ? "" : "es"}) |`);
  lines.push(`| Box value at deposit | ${sats(p.boxValue)} sats each (${sats(t.boxValueSats)} sats in all, locked inside the Boxes) |`);
  lines.push(`| Sale offer | ${p.listPrice === null ? "none: no list move" : `a list move at ${sats(p.listPrice)} sats per Box, paid to the issuer's own address ${p.sellerHash160}`} |`);
  lines.push(`| Fee rate | ${p.feeRate.sats} sat${p.feeRate.bytes === "1" ? " per byte" : `s per ${p.feeRate.bytes} bytes`} |`);
  lines.push(`| Issuer wallet | a disposable dry-run wallet, pay key hash160 ${plan.issuerWallet.payHash160}, address ${plan.issuerWallet.address} |`);
  lines.push(`| Line index of Box n | N = ${p.firstLine} + (n - 1): the issuer wallet issues one key line per Box, in Box order |`);
  lines.push(`| Plan hash | ${plan.planHash} |`);
  lines.push(`| Intent hash | ${plan.intentHash} (wallet-independent: what a dry run and a funded run of the same mint share; the plan hash covers the exact bytes of this file) |`);
  lines.push("");
  lines.push(`## The bill`);
  lines.push("");
  lines.push(`| | Bytes | Sats |`);
  lines.push(`| --- | ---: | ---: |`);
  lines.push(`| ${t.moves} moves (deposit + seal${p.listPrice === null ? "" : " + list"} per Box) | ${sats(t.bytes)} | ${sats(t.feeSats)} |`);
  lines.push(`| ${plan.splits.length} split transaction${plan.splits.length === 1 ? "" : "s"} (the coins) | ${sats(t.splitBytes)} | ${sats(t.splitFeeSats)} |`);
  lines.push(`| **The issuer wallet needs one confirmed coin of at least** | | **${sats(t.issuerNeedsSats)}** |`);
  lines.push(`| of which fees (gone) | | ${sats(BigInt(t.feeSats) + BigInt(t.splitFeeSats))} |`);
  lines.push(`| of which Box values (inside the Boxes) | | ${sats(t.boxValueSats)} |`);
  lines.push(`| of which change (back to the issuer) | | ${sats(t.changeReturnedSats)} |`);
  lines.push("");
  if (p.boxes.length === ISSUE_4_ESTIMATE.boxes && p.listPrice === null) {
    const estimate = BigInt(ISSUE_4_ESTIMATE.boxes) * (ISSUE_4_ESTIMATE.depositFee + ISSUE_4_ESTIMATE.sealFee);
    lines.push(`Compared with the estimate of dogfood-wallet#4 (${sats(estimate)} sats for 201 deposit + seal fees at 1 sat/byte, from the rehearsal's steps 1-2): this ${plan.mode} measures ${sats(t.feeSats)} sats for the moves, a difference of ${sats(BigInt(t.feeSats) - estimate)} sats.`);
    lines.push("");
  }
  lines.push(`## Every move`);
  lines.push("");
  lines.push(`| Box | Label | Move | Signs with | Installs | Bytes | Fee (sats) | Coin (sats) | Script VM | Transaction |`);
  lines.push(`| ---: | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |`);
  for (const box of plan.boxes) {
    for (const move of [box.deposit, box.seal, box.list]) {
      if (!move) continue;
      const who = move.signingKeyId === null ? "pay key" : `key ${short(move.signingKeyId)} (${move.line},${move.action === "seal" ? "0" : "1"})`;
      lines.push(`| ${box.n} | ${box.label.replace(/\|/g, "/")} | ${move.action} | ${who} | ${short(move.targetKeyId)} | ${sats(move.bytes)} | ${sats(move.feeSats)} | ${sats(move.coin.satoshis)} | ${move.vm ?? "not run"} | ${move.txid ?? "not built (quoted)"} |`);
    }
  }
  lines.push("");
  lines.push(`## Box IDs and content`);
  lines.push("");
  lines.push(`| Box | Label | boxId | contentRef (SHA-256 of the manifest) | Files |`);
  lines.push(`| ---: | --- | --- | --- | ---: |`);
  for (const box of plan.boxes) lines.push(`| ${box.n} | ${box.label.replace(/\|/g, "/")} | ${box.boxId} | ${box.contentRef} | ${box.files.length} |`);
  lines.push("");
  lines.push(`Full transaction bytes, key IDs and coin outpoints are in this file's JSON twin.`);
  lines.push("");
  return lines.join("\n");
}
