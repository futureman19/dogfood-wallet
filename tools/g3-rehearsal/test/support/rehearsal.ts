// TEST SUPPORT ONLY. One rehearsal in a temp dir, driven through the real command line (`main`) with a
// scripted node, a fake clock and captured output. The temp dir is removed when the test ends.
//
// Disposable, never funded test keys only. Nothing here opens a socket: the only `fetch` is the
// scripted node's. No secret is printed by a command, and tests assert that rather than trust it.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Transaction } from "@bsv/sdk";
import { openWallet, type OpenedWallet, type WalletName } from "../../src/backup";
import { main } from "../../src/cli";
import { readPasswordFile, type EvidenceRow, type StateFile } from "../../src/store";
import type { Io, VmChecker } from "../../src/session";
import { WocReader, wocBase } from "../../../../src/boxsv/woc";
import { BASE, FakeNode } from "./fake-node";

export interface Run {
  argv: string[];
  code: number;
  out: string[];
  err: string[];
}

/** What `init` printed: public facts only. */
export interface InitFacts {
  addresses: Record<WalletName, string>;
  firstKeyIds: { amy: string; ben: string };
}

export class Rehearsal {
  readonly node = new FakeNode();
  readonly dir: string;
  readonly passwordFile: string;
  readonly runs: Run[] = [];
  /** The Script VM check of step (g). Undefined: the pinned contract in the real Script VM. */
  vm: VmChecker | undefined;
  /** The chain network asked for. Undefined: the BSV test network. */
  network: string | undefined;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "g3-rehearsal-"));
    this.passwordFile = join(this.dir, "password.txt");
  }

  common(): string[] {
    return ["--workdir", this.dir, "--password-file", this.passwordFile];
  }

  async run(...argv: string[]): Promise<number> {
    const run: Run = { argv, code: -1, out: [], err: [] };
    this.runs.push(run);
    const io: Io = {
      deps: {
        fetchFn: this.node.fetchLike(), sleep: this.node.clock.sleep, now: this.node.clock.now,
        // Exercise the actual mainnet-only sender, routing only its exact POST to the paced
        // in-memory fixture. The historical evidence and all fake-node assertions stay testnet.
        simulateBroadcast: (fake, hex) => new WocReader({ network: "main", fetchFn: (async (url, init) => {
          if (url !== `${wocBase("main")}/tx/raw` || init?.method !== "POST") throw new Error("unexpected rehearsal request");
          return fake(`${BASE}/tx/raw`, init);
        }) as typeof fetch }).broadcast(hex),
      },
      out: (line) => run.out.push(line),
      err: (line) => run.err.push(line),
      vm: this.vm,
      network: this.network,
    };
    run.code = await main(argv, io);
    return run.code;
  }

  last(): Run {
    const run = this.runs.at(-1);
    if (!run) throw new Error("no command was run");
    return run;
  }

  lastOut(): string {
    return this.last().out.join("\n");
  }

  lastErr(): string {
    return this.last().err.join("\n");
  }

  allOutput(): string {
    return this.runs.map((run) => `${run.out.join("\n")}\n${run.err.join("\n")}`).join("\n");
  }

  step(wallet: WalletName, action: string, ...extra: string[]): Promise<number> {
    return this.run("step", ...this.common(), "--wallet", wallet, "--action", action, ...extra);
  }

  status(...extra: string[]): Promise<number> {
    return this.run("status", ...this.common(), ...extra);
  }

  /** `init`, with its public facts. */
  async init(): Promise<InitFacts> {
    const code = await this.run("init", ...this.common());
    if (code !== 0) throw new Error(`init failed: ${this.lastErr()}`);
    const facts: InitFacts = { addresses: { issuer: "", amy: "", ben: "" }, firstKeyIds: { amy: "", ben: "" } };
    for (const line of this.last().out) {
      const match = /^(issuer|amy|ben): (\S+)(?:\s+first key id ([0-9a-f]{64}))?$/.exec(line);
      if (match) {
        facts.addresses[match[1] as WalletName] = match[2]!;
        if (match[3]) facts.firstKeyIds[match[1] as "amy" | "ben"] = match[3];
      }
    }
    return facts;
  }

  /**
   * The rehearsal's starting point: init, the issuer funded, the fund-split payment made and (unless
   * `minePayment` is false) mined.
   */
  async start(amySats: number, benSats: number, options: { minePayment?: boolean } = {}): Promise<InitFacts> {
    const facts = await this.init();
    this.node.fund(facts.addresses.issuer, 3_000_000);
    const code = await this.run("fund-split", ...this.common(), "--amy", String(amySats), "--ben", String(benSats));
    if (code !== 0) throw new Error(`fund-split failed: ${this.lastErr()}`);
    if (options.minePayment !== false) this.node.mine();
    return facts;
  }

  /** The transaction a step POSTed: the n-th last broadcast, parsed. */
  posted(n = 1): Transaction {
    const body = this.node.broadcasts.at(-n);
    if (body === undefined) throw new Error("nothing was broadcast");
    return Transaction.fromHex((JSON.parse(body) as { txhex: string }).txhex);
  }

  password(): string {
    return readPasswordFile(this.passwordFile, false).password;
  }

  /** Opens a wallet the way a command does (the real backup, the real password). The caller destroys it. */
  open(wallet: WalletName): Promise<OpenedWallet> {
    return openWallet(this.dir, wallet, this.password());
  }

  file(name: string): string {
    return readFileSync(join(this.dir, name), "utf8");
  }

  files(): string[] {
    return readdirSync(this.dir).sort();
  }

  has(name: string): boolean {
    return this.files().includes(name);
  }

  state(): StateFile {
    return JSON.parse(this.file("state.json")) as StateFile;
  }

  rows(): EvidenceRow[] {
    return JSON.parse(this.file("evidence.json")) as EvidenceRow[];
  }

  /** The key ledger's record of a key, or null when the ledger holds none. */
  ledgerRecord(keyId: string): { state: string; intentId: string } | null {
    try {
      const record = JSON.parse(readFileSync(join(this.dir, "keys", `${keyId}.json`), "utf8")) as { state: string; intentId: string };
      return { state: record.state, intentId: record.intentId };
    } catch {
      return null;
    }
  }

  /** The lost device: everything but the three backups and the password file is gone. */
  loseDevice(): void {
    const keep = new Set(["issuer.g3bak", "amy.g3bak", "ben.g3bak", basename(this.passwordFile)]);
    for (const name of readdirSync(this.dir)) {
      if (!keep.has(name)) rmSync(join(this.dir, name), { recursive: true, force: true });
    }
  }

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
