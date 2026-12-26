// boxsv-mint: the dry-run mint path of Quantum-Sealed Boxes. Plan, build, check in the Script VM, write a
// public plan. NOTHING IS SENT: this file has no broadcast code, imports no network module, and no
// command sends anything anywhere. The funded path is a later slice, after the owner has seen the plan
// and the fee bill.
//
//   bun run tools/boxsv-mint/src/cli.ts wallet create --workdir <dir>
//   bun run tools/boxsv-mint/src/cli.ts plan  --workdir <dir> --descriptor <file> --content <file> --boxes 1-3 --box-value 1000 --fee-rate 1 [--list-price 150000000]
//   bun run tools/boxsv-mint/src/cli.ts build --workdir <dir> ...the same flags...
//   bun run tools/boxsv-mint/src/cli.ts verify --plan <workdir>/build.json
//
// Exit codes: 0 did what it says; 1 stopped, and said where and why; 2 the arguments were not understood.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isHex20, sha256, toHex, utf8 } from "../../../src/boxsv/core/bytes";
import { verifyInVm } from "../../../src/boxsv/core/vm";
import { loadContentFile } from "./content";
import { LAUNCH_COLLECTION, NETWORK_NAME, NO_DESCRIPTOR_MESSAGE, loadDescriptorFile } from "./descriptor";
import { MintRefused, parseBoxes, runMint } from "./mint";
import { renderMarkdown } from "./planfile";
import { createWallet, openWallet, readPasswordFile, walletPath, PASSWORD_FILE } from "./wallet";
import { VerifyRefused, verifyPlan } from "./verify";

const USAGE = `boxsv-mint - the dry-run mint path of Quantum-Sealed Boxes. Nothing is sent.

  wallet create --workdir <dir> [--password-file <file>]
      A DISPOSABLE issuer wallet in a temporary folder: one ordinary pay key and one boxSeed, sealed
      under a password. Never funded, never a .boxw wallet backup. Run once per workdir.

  plan  --workdir <dir> --descriptor <file> --content <file> (--boxes <list> | --from <n> --to <n>)
        --box-value <sats> --fee-rate <sats>/<bytes> [--list-price <sats>] [--seller-hash160 <hex>]
        [--first-line <n>] [--split-outputs <k>] [--password-file <file>]
      Quotes every move with the wallet core's own code: sizes, fees, coins, key IDs, Box IDs. Signs
      nothing. Writes <dir>/plan.json and <dir>/plan.md.

  build ...the same flags as plan...
      Builds every transaction with disposable keys and checks each against the pinned compiled
      contract in the Script VM. Writes <dir>/build.json and <dir>/build.md. Run once per workdir:
      a one-time key never signs twice.

  verify --plan <file> [--descriptor <file>]
      Re-checks a built plan with no key and no wallet: the plan hash, every transaction in the Script
      VM, every Box state, the totals.

The collection descriptor is the file bsv-vault-box vault/qps2/collection.js writes (format
boxsv-qps2-collection v1). The content file is boxsv-mint-content v1 (README). A mainnet descriptor for
the launch collection "${LAUNCH_COLLECTION.name}" (${LAUNCH_COLLECTION.size} Boxes) does not exist yet: it
needs the owner's BoxSV issuer identity key. This tool does not guess one.

Exit codes: 0 did what it says; 1 stopped, and said where and why; 2 the arguments were not understood.`;

class Usage extends Error {}

const FLAGSWithValue = new Set(["--workdir", "--password-file", "--descriptor", "--content", "--boxes", "--from", "--to", "--box-value", "--fee-rate", "--list-price", "--seller-hash160", "--first-line", "--wallet-next-line", "--split-outputs", "--plan"]);

interface Args {
  command: string;
  flags: Map<string, string>;
}

function parseArgs(argv: readonly string[]): Args {
  if (argv.length === 0) throw new Usage("no command. --help lists them");
  let command = argv[0]!;
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  let rest = argv.slice(1);
  if (command === "wallet") {
    // the only wallet command is `wallet create`
    if (rest[0] === "create") rest = rest.slice(1);
    else if (rest[0] !== undefined && !String(rest[0]).startsWith("--")) throw new Usage(`unknown wallet command ${JSON.stringify(rest[0])}: it is \`wallet create\``);
    command = "wallet create";
  } else if (rest[0] !== undefined && !String(rest[0]).startsWith("--")) {
    throw new Usage(`${JSON.stringify(rest[0])} is not a flag. Flags start with --`);
  }
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) throw new Usage(`${JSON.stringify(token)} is not a flag. Flags start with --`);
    if (!FLAGSWithValue.has(token)) throw new Usage(`unknown flag ${token}${/^(--send|--broadcast|--fund|--mint|--submit|--publish)$/.test(token) ? ": this tool has no such command. Nothing is sent, funded or minted" : ""}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Usage(`${token} needs a value`);
    i++;
    if (flags.has(token)) throw new Usage(`${token} is given twice`);
    flags.set(token, value);
  }
  return { command, flags };
}

function need(args: Args, flag: string): string {
  const value = args.flags.get(flag);
  if (value === undefined) throw new Usage(`${flag} is required`);
  return value;
}

function wholeSats(args: Args, flag: string): bigint {
  const text = need(args, flag);
  if (!/^\d{1,16}$/.test(text)) throw new Usage(`${flag} must be a whole number of sats, not ${JSON.stringify(text)}`);
  return BigInt(text);
}

function feeRateOf(args: Args): { sats: bigint; bytes: bigint } {
  const text = need(args, "--fee-rate");
  const match = /^(\d{1,9})(?:\/(\d{1,9}))?$/.exec(text);
  if (!match) throw new Usage(`--fee-rate must be sats per byte like "1" or "1/2", not ${JSON.stringify(text)}`);
  const sats = BigInt(match[1]!);
  const bytes = BigInt(match[2] ?? "1");
  if (bytes < 1n) throw new Usage("--fee-rate: the byte count must be at least 1");
  return { sats, bytes };
}

/** `--boxes` is an argument: a malformed list is "not understood" (exit 2), never a mint refusal. */
function boxesOf(spec: string): number[] {
  try {
    return parseBoxes(spec);
  } catch (error) {
    throw new Usage((error as Error).message);
  }
}

function descriptorAndContent(args: Args): { descriptor: string; content: string } {
  if (!args.flags.has("--descriptor")) throw new Usage(NO_DESCRIPTOR_MESSAGE);
  const descriptor = need(args, "--descriptor");
  const content = need(args, "--content");
  if (!existsSync(descriptor)) throw new MintRefused("MINT_ARGUMENT", `there is no descriptor file at ${descriptor}`);
  if (!existsSync(content)) throw new MintRefused("MINT_ARGUMENT", `there is no content file at ${content}`);
  return { descriptor, content };
}

async function run(args: Args, log: (line: string) => void): Promise<{ exit: number; files?: string[] }> {
  const command = args.command;
  if (command === "wallet create") {
    const workdir = resolve(need(args, "--workdir"));
    const passwordFile = resolve(args.flags.get("--password-file") ?? join(workdir, PASSWORD_FILE));
    if ([...args.flags.keys()].some((key) => key !== "--workdir" && key !== "--password-file")) throw new Usage("wallet create takes --workdir and --password-file only");
    const created = createWallet(workdir, readPasswordFile(passwordFile, true));
    log(`disposable issuer wallet created: ${created.file} (pay key hash160 ${created.payHash160}); password file ${passwordFile}`);
    log("This wallet is never funded. Delete the workdir when the dry run is over.");
    return { exit: 0, files: [created.file, passwordFile] };
  }
  if (command === "plan" || command === "build") {
    const workdir = resolve(need(args, "--workdir"));
    const passwordFile = resolve(args.flags.get("--password-file") ?? join(workdir, PASSWORD_FILE));
    const { descriptor, content } = descriptorAndContent(args);
    const known = new Set(["--workdir", "--password-file", "--descriptor", "--content", "--boxes", "--from", "--to", "--box-value", "--fee-rate", "--list-price", "--seller-hash160", "--first-line", "--wallet-next-line", "--split-outputs"]);
    for (const flag of args.flags.keys()) if (!known.has(flag)) throw new Usage(`unknown flag ${flag}`);
    const boxesFlag = args.flags.get("--boxes");
    const from = args.flags.get("--from");
    const to = args.flags.get("--to");
    if ((boxesFlag === undefined) === (from === undefined && to === undefined)) throw new Usage("name the Boxes with --boxes 1-3,7 OR with --from <n> --to <n>, not both, not neither");
    let boxes: number[];
    if (boxesFlag !== undefined) boxes = boxesOf(boxesFlag);
    else {
      if (from === undefined || to === undefined) throw new Usage("--from and --to go together");
      if (!/^[1-9]\d{0,9}$/.test(from) || !/^[1-9]\d{0,9}$/.test(to)) throw new Usage("--from and --to must be Box numbers");
      boxes = boxesOf(`${from}-${to}`);
    }
    const listPrice = args.flags.has("--list-price") ? wholeSats(args, "--list-price") : null;
    const sellerHash160 = args.flags.get("--seller-hash160") ?? null;
    if (sellerHash160 !== null && (!isHex20(sellerHash160) || sellerHash160 === "00".repeat(20))) throw new Usage("--seller-hash160 must be 20 bytes of lowercase hex, not zero");
    if (sellerHash160 !== null && listPrice === null) throw new Usage("--seller-hash160 goes with --list-price");
    if (listPrice !== null && listPrice < 1n) throw new Usage("--list-price must be a whole number of sats, at least 1");
    const firstLineText = args.flags.get("--first-line");
    const firstLine = firstLineText === undefined ? 0 : Number(firstLineText);
    if (firstLineText !== undefined && !/^\d{1,10}$/.test(firstLineText)) throw new Usage("--first-line must be a whole number");
    const nextLineText = args.flags.get("--wallet-next-line");
    const walletNextLine = nextLineText === undefined ? 0 : Number(nextLineText);
    if (nextLineText !== undefined && !/^\d{1,10}$/.test(nextLineText)) throw new Usage("--wallet-next-line must be a whole number (the issuer wallet's key counter)");
    const splitText = args.flags.get("--split-outputs");
    const splitOutputs = splitText === undefined ? 10_000 : Number(splitText);
    if (splitText !== undefined && !/^[1-9]\d{0,4}$/.test(splitText)) throw new Usage("--split-outputs must be 1..10,000");
    if (!existsSync(walletPath(workdir))) throw new MintRefused("MINT_WALLET", `there is no disposable issuer wallet in ${workdir}: run \`wallet create --workdir ${workdir}\` first (a temporary folder)`);
    const collection = loadDescriptorFile(descriptor);
    const loadedContent = loadContentFile(content);
    const stem = command === "plan" ? "plan" : "build";
    const jsonPath = join(workdir, `${stem}.json`);
    const mdPath = join(workdir, `${stem}.md`);
    for (const file of [jsonPath, mdPath]) {
      if (existsSync(file)) throw new MintRefused("MINT_ARGUMENT", `${file} already exists: a ${stem} is never overwritten (its hash was shown). Use a new workdir with a new disposable wallet`);
    }
    const wallet = openWallet(workdir, readPasswordFile(passwordFile, false), collection.network === 1 ? "testnet" : "mainnet");
    try {
      if (collection.network === 2) {
        log(`network 02 is MAINNET. This is a DRY RUN with a disposable, never-funded wallet: nothing is funded, sent or minted, and this tool has no broadcast code.`);
      }
      const plan = await runMint(collection, loadedContent, wallet, {
        mode: command, boxes, boxValue: wholeSats(args, "--box-value"), listPrice, sellerHash160, feeRate: feeRateOf(args), firstLine, walletNextLine, splitOutputs,
      }, {
        log, now: () => new Date(), vm: verifyInVm, workdir, descriptorFile: descriptor, descriptorSha256: toHex(sha256(utf8(readFileSync(descriptor, "utf8")))), contentFile: content,
      });
      const json = `${JSON.stringify(plan, null, 2)}\n`;
      mkdirSync(workdir, { recursive: true });
      writeFileSync(jsonPath, json, { flag: "wx" });
      writeFileSync(mdPath, `${renderMarkdown(plan)}\n`, { flag: "wx" });
      log(`${stem}: ${jsonPath} and ${mdPath}`);
      log(`${plan.totals.moves} moves, ${plan.totals.bytes} bytes, fee ${plan.totals.feeSats} sats; the issuer wallet needs one confirmed coin of ${plan.totals.issuerNeedsSats} sats (splits: ${plan.splits.length}, ${plan.totals.splitFeeSats} sats)`);
      if (command === "build") {
        // the hash of the file as written: what a funded run's owner approves (the dry run prints it to show the rule)
        const fileHash = toHex(sha256(Uint8Array.from(Buffer.from(json, "utf8"))));
        log(`plan hash ${plan.planHash} (of the plan's canonical fields)`);
        log(`file sha256 ${fileHash} (of ${jsonPath} as written; a funded run's owner approves this exact value, and nothing is rebuilt or re-signed after it)`);
      } else {
        log(`plan hash ${plan.planHash}`);
      }
      log(`intent hash ${plan.intentHash} (wallet-independent: a dry run and a funded run of the same mint share it)`);
      log("Nothing is sent.");
      return { exit: 0, files: [jsonPath, mdPath] };
    } finally {
      wallet.destroy();
    }
  }
  if (command === "verify") {
    const planFile = resolve(need(args, "--plan"));
    const known = new Set(["--plan", "--descriptor", "--content"]);
    for (const flag of args.flags.keys()) if (!known.has(flag)) throw new Usage(`unknown flag ${flag}`);
    if (!existsSync(planFile)) throw new Usage(`there is no plan file at ${planFile}`);
    const descriptorPath = args.flags.get("--descriptor");
    const descriptor = descriptorPath === undefined ? null : loadDescriptorFile(descriptorPath);
    const contentPath = args.flags.get("--content");
    const content = contentPath === undefined ? undefined : loadContentFile(contentPath);
    const result = verifyPlan(readFileSync(planFile, "utf8"), descriptor, {
      ...(descriptorPath === undefined ? {} : { descriptorSha256: toHex(sha256(utf8(readFileSync(descriptorPath, "utf8")))) }),
      ...(content === undefined ? {} : { content }),
    });
    for (const line of result.lines) log(line);
    log(`checked against:${descriptorPath === undefined ? " no descriptor (the plan's own ids and the pinned contract)" : ` descriptor ${descriptorPath} (SHA-256 compared)`}${content === undefined ? "" : ` and content file ${contentPath} (SHA-256 and every manifest compared)`}`);
    log(`VERIFIED: ${result.boxes} Boxes, ${result.moves} moves and ${result.splits} split transactions; plan hash ${result.planHash}; intent hash ${result.intentHash}`);
    log("Nothing is sent.");
    return { exit: 0 };
  }
  throw new Usage(`unknown command ${JSON.stringify(command)}${command === "send" || command === "broadcast" || command === "fund" ? ": this tool has no such command. Nothing is sent, funded or minted" : ""}`);
}

/** Runs the command line. Returns the exit code; every line it prints goes through `log`. */
export async function main(argv: readonly string[], log: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Promise<number> {
  try {
    return (await run(parseArgs(argv), log)).exit;
  } catch (error) {
    if (error instanceof Usage) {
      log(`arguments not understood: ${error.message}`);
      log("Run with --help for the commands.");
      return 2;
    }
    const refusal = error as { name?: string; code?: string; message?: string };
    if (/Refused$/.test(refusal.name ?? "") || error instanceof MintRefused || error instanceof VerifyRefused) {
      log(`STOPPED (${refusal.code ?? refusal.name}): ${refusal.message}`);
      log("Nothing was sent.");
      return 1;
    }
    log(`STOPPED: ${(error as Error).stack ?? String(error)}`);
    log("Nothing was sent.");
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
