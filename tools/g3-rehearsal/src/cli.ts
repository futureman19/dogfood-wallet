// The command line of the G3 testnet rehearsal harness: one process per command.
//
//   bun run tools/g3-rehearsal/src/cli.ts init          --workdir <dir> --password-file <file>
//   bun run tools/g3-rehearsal/src/cli.ts addresses    --workdir <dir> --password-file <file>
//   bun run tools/g3-rehearsal/src/cli.ts fund-split   --workdir <dir> --password-file <file> --amy <sats> --ben <sats>
//   bun run tools/g3-rehearsal/src/cli.ts step         --workdir <dir> --password-file <file> --wallet <issuer|amy|ben>
//                                     --action <deposit|seal|transfer|open|withdraw|reseal|addValue|list|delist|claim>
//                                     [--amount N] [--to-hash160 H] [--genesis <txid>] [--min-confirmations N] [--watch-timeout S]
//   bun run tools/g3-rehearsal/src/cli.ts status       --workdir <dir> --password-file <file> [--genesis <txid>]
//
// Exit code 0: the command did what it says (a step: applied). 1: it stopped, and said where and why.
// 2: the arguments were not understood. Nothing is kept in memory across commands.
import { parseArgs } from "node:util";
import { WALLET_NAMES } from "./backup";
import { addressesCommand, fundSplitCommand, initCommand } from "./commands";
import { DEFAULT_MIN_CONFIRMATIONS, DEFAULT_WATCH_TIMEOUT_MS } from "./collection";
import { HarnessRefused, describeError } from "./node";
import type { CommonArgs, Io, Result } from "./session";
import { stepCommand, statusCommand } from "./step";
import { STEP_ACTIONS } from "./store";

export const USAGE = `G3 testnet rehearsal harness (BoxSV wallet core, BSV test network)

  init         --workdir <dir> --password-file <file>
                 Creates the three sealed test wallets and the state file. Prints the testnet
                 addresses and amy's and ben's first key IDs; never a secret.
  addresses    --workdir <dir> --password-file <file>
                 The three testnet addresses, for the faucet request.
  fund-split   --workdir <dir> --password-file <file> --amy <sats> --ben <sats>
                 The issuer pays amy and ben with plain P2PKH outputs (sent exactly once).
  step         --workdir <dir> --password-file <file> --wallet <issuer|amy|ben>
               --action <${STEP_ACTIONS.join("|")}> [--amount N] [--to-hash160 H]
               [--genesis <deposit txid>] [--min-confirmations ${DEFAULT_MIN_CONFIRMATIONS}] [--watch-timeout seconds]
                 One transition of Box 1, in the order: backup -> outpoint -> read -> chain gate ->
                 fee input -> build -> Script VM -> broadcast once -> watch -> evidence.
  status       --workdir <dir> --password-file <file> [--genesis <deposit txid>]
                 Every recorded transaction with its standing, and the Box as the chain shows it.
                 --genesis rebuilds the state file from the chain (the lost-device drill).`;

class UsageError extends Error {}

const OPTIONS = {
  workdir: { type: "string" }, "password-file": { type: "string" },
  wallet: { type: "string" }, action: { type: "string" }, amount: { type: "string" }, "to-hash160": { type: "string" },
  genesis: { type: "string" }, "min-confirmations": { type: "string" }, "watch-timeout": { type: "string" },
  amy: { type: "string" }, ben: { type: "string" }, help: { type: "boolean" },
} as const;
type OptionName = keyof typeof OPTIONS;

const COMMON: OptionName[] = ["workdir", "password-file", "help"];
const ALLOWED: Record<string, readonly OptionName[]> = {
  init: COMMON,
  addresses: COMMON,
  "fund-split": [...COMMON, "amy", "ben"],
  step: [...COMMON, "wallet", "action", "amount", "to-hash160", "genesis", "min-confirmations", "watch-timeout"],
  status: [...COMMON, "genesis"],
};

function whole(text: string | undefined, name: string, min: bigint): bigint {
  if (text === undefined || !/^[0-9]{1,20}$/.test(text) || BigInt(text) < min) throw new UsageError(`${name} must be a whole number of at least ${min}`);
  return BigInt(text);
}

/** parseArgs for this harness. A command line it refuses (an unknown option, a positional argument, a missing value) is a usage error. */
function parseOptions(args: string[]) {
  try {
    return parseArgs({ args, strict: true, allowPositionals: false, options: OPTIONS });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function oneOf<T extends string>(text: string | undefined, name: string, allowed: readonly T[]): T {
  if (text === undefined || !(allowed as readonly string[]).includes(text)) throw new UsageError(`${name} must be one of: ${allowed.join(", ")}`);
  return text as T;
}

/** The outside world of a real run: the real `fetch`, real time, the real standard streams. */
export function realIo(): Io {
  return {
    deps: {
      fetchFn: globalThis.fetch.bind(globalThis),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    },
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  };
}

/** Runs one command. Returns the exit code; prints a usage error itself. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    const [command, ...rest] = argv;
    if (command === undefined) {
      io.err(USAGE);
      return 2;
    }
    if (command === "help" || command === "--help") {
      io.out(USAGE);
      return 0;
    }
    const allowed = ALLOWED[command];
    if (allowed === undefined) throw new UsageError(`unknown command "${command}"`);
    const { values } = parseOptions(rest as string[]);
    for (const name of Object.keys(values) as OptionName[]) {
      if (values[name] !== undefined && !allowed.includes(name)) throw new UsageError(`--${name} is not an argument of ${command}`);
    }
    if (values.help === true) {
      io.out(USAGE);
      return 0;
    }
    const required = (name: OptionName): string => {
      const value = values[name];
      if (typeof value !== "string" || value.length === 0) throw new UsageError(`--${name} is required`);
      return value;
    };
    const common: CommonArgs = { workdir: required("workdir"), passwordFile: required("password-file") };
    let result: Result;
    switch (command) {
      case "init":
        result = await initCommand(common, io);
        break;
      case "addresses":
        result = await addressesCommand(common, io);
        break;
      case "fund-split":
        result = await fundSplitCommand({ ...common, amy: whole(values.amy, "--amy", 1_000n), ben: whole(values.ben, "--ben", 1_000n) }, io);
        break;
      case "step":
        result = await stepCommand({
          ...common,
          wallet: oneOf(values.wallet, "--wallet", WALLET_NAMES),
          action: oneOf(values.action, "--action", STEP_ACTIONS),
          amount: values.amount === undefined ? undefined : whole(values.amount, "--amount", 1n),
          toHash160: values["to-hash160"],
          genesis: values.genesis === undefined ? undefined : oneOfHex(values.genesis),
          minConfirmations: values["min-confirmations"] === undefined ? DEFAULT_MIN_CONFIRMATIONS : Number(whole(values["min-confirmations"], "--min-confirmations", 1n)),
          watchTimeoutMs: values["watch-timeout"] === undefined ? DEFAULT_WATCH_TIMEOUT_MS : Number(whole(values["watch-timeout"], "--watch-timeout", 1n)) * 1000,
        }, io);
        break;
      case "status":
        result = await statusCommand({ ...common, genesis: values.genesis === undefined ? undefined : oneOfHex(values.genesis) }, io);
        break;
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
    return result.exit;
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`usage error: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    // A refusal that no command caught (a missing workdir, a damaged state file, a failed read).
    io.err(`error: ${error instanceof HarnessRefused ? `${error.code}: ${error.message}` : describeError(error)}`);
    return 1;
  }
}

function oneOfHex(text: string): string {
  if (!/^[0-9a-f]{64}$/.test(text)) throw new UsageError("--genesis must be a transaction id: 64 lowercase hex characters");
  return text;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), realIo()));
}
