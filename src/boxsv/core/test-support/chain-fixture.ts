import { LockingScript, Transaction, UnlockingScript } from "@bsv/sdk";
import { fromHex, toHex, ZERO20 } from "../bytes";
import { executeGenesis, type Funding } from "../build";
import { startWatch, watchSpend, type ChainReader, type WatchConfig, type WatchState, type WatchStart, type WatchStep } from "../chain";
import { genesisScript, PHASE, successorScript, type BoxState, type BoxTemplate } from "../state";
import { feeUtxo } from "./chain";
import { fixtureHash, loadPinnedTemplate, testKey } from "./fixtures";
import { ABSENT, inBlock, ScriptedReader, spentBy, UNSPENT } from "./scripted-reader";

// A small chain, built by the core itself, for the offline tests of the watch: one genesis Box owned
// by A, a transaction `move` that spends it and carries the sealed successor owned by B (generation
// 1), and a transaction `other` that spends the same outpoint some other way (a race). Every key is
// a disposable deterministic fixture key (NEVER FUND). Nothing here is broadcast or ever will be.

export interface Tx { txHex: string; txid: string }
export interface Output { satoshis: number; script: Uint8Array }
type TestKey = ReturnType<typeof testKey>;

export interface ChainFixture {
  readonly template: BoxTemplate;
  readonly BOX: string;
  readonly OTHER_BOX: string;
  readonly MANIFEST: string;
  readonly ownerA: TestKey;
  readonly ownerB: TestKey;
  readonly ownerC: TestKey;
  readonly V: bigint;
  readonly CONFIG: WatchConfig;
  readonly T0: number;
  readonly genesis: Tx & { scriptHex: string };
  readonly move: Tx;
  readonly other: Tx;
  readonly OUTPOINT: string;
  readonly successorScriptHex: string;
  /** A sealed state at `gen`, owned by `owner`: the successor the watch expects at generation 1, owner B. */
  state(gen: bigint, owner: string): BoxState;
  /** The successor of the Box (the spent script's own code region) or a genesis output of another Box of the collection. */
  boxScript(boxId: string, next: BoxState): Uint8Array;
  /** A transaction spending `spent` with exactly these outputs. It carries no signature: the watch reads, it never validates a spend. */
  spending(spent: { txid: string; vout: number }, outputs: Output[]): Tx;
  boxOutput(satoshis: number, script: Uint8Array): Output;
  /** A plain P2PKH output of `satoshis`. */
  plain(satoshis: number): Output;
  /** The Box's successor output as planned (generation `gen`, owner `owner`). */
  successorOutput(gen: bigint, owner: string, satoshis?: number): Output;
  funding(n: number): Funding;
  /** A fresh watch of `move` (or of `txid` when given), broadcast at T0 with CONFIG. */
  watch(over?: Partial<WatchStart>): WatchState;
  step(reader: ChainReader, state: WatchState, at?: number): Promise<WatchStep>;
  /** The chain showing `tx` in a block with `confirmations`, spending the Box outpoint. */
  mined(reader: ScriptedReader, confirmations: number, tx?: Tx): void;
  /** The chain knowing nothing: the outpoint unspent, `tx` absent. */
  nothing(reader: ScriptedReader, tx?: Tx): void;
  /** The chain showing ANOTHER transaction spending the Box outpoint. */
  race(reader: ScriptedReader): void;
  destroy(): void;
}

export async function chainFixture(): Promise<ChainFixture> {
  const template = loadPinnedTemplate();
  const BOX = fixtureHash("boxsv42-g3-chain-box");
  const OTHER_BOX = fixtureHash("boxsv42-g3-chain-other-box");
  const MANIFEST = fixtureHash("boxsv42-g3-chain-manifest");
  const ownerA = testKey("chain-owner-a");
  const ownerB = testKey("chain-owner-b");
  const ownerC = testKey("chain-owner-c");
  const V = 1000n;
  const CONFIG = { minConfirmations: 3, evictionWindowMs: 60_000 };
  const T0 = 1_700_000_000_000;
  const P2PKH = "76a914" + "11".repeat(20) + "88ac";

  const state = (gen: bigint, owner: string): BoxState => ({ owner, phase: PHASE.SEALED, sealNo: 1n, gen, contentRef: MANIFEST, price: 0n, sellerHash: ZERO20 });
  let genesisScriptHex = "";
  const boxScript = (boxId: string, next: BoxState): Uint8Array =>
    boxId === BOX ? successorScript(genesisScriptHex, template, next) : genesisScript(template, boxId, next);
  const spending = (spent: { txid: string; vout: number }, outputs: Output[]): Tx => {
    const tx = new Transaction(0x02000000, [], [], 0);
    tx.addInput({ sourceTXID: spent.txid, sourceOutputIndex: spent.vout, unlockingScript: new UnlockingScript(), sequence: 0xffffffff });
    for (const output of outputs) tx.addOutput({ satoshis: output.satoshis, lockingScript: LockingScript.fromBinary(Array.from(output.script)), change: false });
    return { txHex: tx.toHex(), txid: tx.id("hex") };
  };
  const boxOutput = (satoshis: number, script: Uint8Array): Output => ({ satoshis, script });
  const plain = (satoshis: number): Output => ({ satoshis, script: fromHex(P2PKH) });
  const successorOutput = (gen: bigint, owner: string, satoshis = Number(V)): Output => boxOutput(satoshis, boxScript(BOX, state(gen, owner)));
  const funding = (n: number): Funding => {
    const utxo = feeUtxo(20_000, n);
    return { quote: { rate: { sats: 1n, bytes: 200n }, maxFeeSats: 2_000n }, input: utxo.input, key: utxo.key };
  };

  const receipt = await executeGenesis({
    request: { action: "deposit", boxId: BOX, ownerKeyId: ownerA.keyId, satoshis: V }, template, policy: { network: 0 }, parent: null, funding: funding(1),
  });
  const parent = Transaction.fromHex(receipt.txHex);
  genesisScriptHex = toHex(Uint8Array.from(parent.outputs[0]!.lockingScript.toBinary()));
  const genesis = { txHex: receipt.txHex, txid: receipt.txid, scriptHex: genesisScriptHex };
  const OUTPOINT = `${genesis.txid}:0`;
  const move = spending({ txid: genesis.txid, vout: 0 }, [successorOutput(1n, ownerB.keyId)]);
  const other = spending({ txid: genesis.txid, vout: 0 }, [plain(Number(V))]);
  const successorScriptHex = toHex(boxScript(BOX, state(1n, ownerB.keyId)));

  const watch = (over: Partial<WatchStart> = {}): WatchState => startWatch({
    boxId: BOX, spent: { txid: genesis.txid, vout: 0 }, txid: move.txid, successor: { gen: "1", owner: ownerB.keyId }, broadcastAt: T0, config: CONFIG, ...over,
  });
  const step = (reader: ChainReader, state: WatchState, at = T0 + 1_000): Promise<WatchStep> => watchSpend(reader, state, { now: at, template });

  return {
    template, BOX, OTHER_BOX, MANIFEST, ownerA, ownerB, ownerC, V, CONFIG, T0, genesis, move, other, OUTPOINT, successorScriptHex,
    state, boxScript, spending, boxOutput, plain, successorOutput, funding, watch, step,
    mined: (reader, confirmations, tx = move) => {
      reader.hex.set(tx.txid, tx.txHex);
      reader.status.set(tx.txid, inBlock(confirmations));
      reader.spent.set(OUTPOINT, spentBy(tx.txid));
    },
    nothing: (reader, tx = move) => {
      reader.spent.set(OUTPOINT, UNSPENT);
      reader.status.set(tx.txid, ABSENT);
    },
    race: (reader) => {
      reader.spent.set(OUTPOINT, spentBy(other.txid));
      reader.hex.set(other.txid, other.txHex);
    },
    destroy: () => {
      ownerA.destroy();
      ownerB.destroy();
      ownerC.destroy();
    },
  };
}
