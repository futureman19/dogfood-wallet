import { ChainError, type ChainReader, type SpentStatus, type TxStatus } from "../chain";

// A chain reader whose every answer is scripted, for the offline tests. Nothing here opens a
// socket: an answer is written before the step runs, and a question nobody scripted is a 404.

export type Answer<T> = T | Error | Unreadable;

/** Something a reader throws that is not an Error (a string, a rejected promise's reason). */
export class Unreadable {
  constructor(readonly thrown: unknown) {}
}

export class ScriptedReader implements ChainReader {
  readonly hex = new Map<string, Answer<string>>();
  readonly status = new Map<string, Answer<TxStatus>>();
  readonly spent = new Map<string, Answer<SpentStatus>>();
  /** Every question in the order it was asked: `hex <txid>`, `status <txid>`, `spent <txid>:<vout>`, `broadcast`. */
  readonly calls: string[] = [];
  readonly broadcasts: string[] = [];
  broadcastAnswer: { txid: string } | Error = new Error("no broadcast was scripted");

  private async take<T>(what: string, key: string, answers: Map<string, Answer<T>>): Promise<T> {
    this.calls.push(`${what} ${key}`);
    const answer = answers.get(key);
    if (answer instanceof Error) throw answer;
    if (answer instanceof Unreadable) throw answer.thrown;
    if (answer === undefined) throw new ChainError("READ", `HTTP 404: ${key} is not known to the chain`);
    return structuredClone(answer) as T;
  }
  fetchTxHex(txid: string): Promise<string> { return this.take("hex", txid, this.hex); }
  txStatus(txid: string): Promise<TxStatus> { return this.take("status", txid, this.status); }
  outpointSpent(txid: string, vout: number): Promise<SpentStatus> { return this.take("spent", `${txid}:${vout}`, this.spent); }
  async broadcast(txHex: string): Promise<{ txid: string }> {
    this.calls.push("broadcast");
    this.broadcasts.push(txHex);
    if (this.broadcastAnswer instanceof Error) throw this.broadcastAnswer;
    return this.broadcastAnswer;
  }
}

export const ABSENT: TxStatus = { exists: false, confirmed: false };
export const MEMPOOL: TxStatus = { exists: true, confirmed: false };
export const inBlock = (confirmations: number, height = 800_000): TxStatus => ({ exists: true, confirmed: true, height, confirmations });
export const UNSPENT: SpentStatus = { spent: false, spendingTxid: null };
export const spentBy = (txid: string): SpentStatus => ({ spent: true, spendingTxid: txid });
/** Spent, by a transaction the chain does not name. */
export const SPENT_UNNAMED: SpentStatus = { spent: true, spendingTxid: null };
