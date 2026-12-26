import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createIdentity, loadIdentity, withIdentity } from "./identity";
import { prepareSigning, Refusal, signAndWrite } from "./sign-coa";

const help = `Run bun tools/issuer-key/issuer-key.ts followed by:
  create [--out FILE]  Make a new identity once. Enter the same long password twice.
                       Default: boxsv-issuer-identity.json in this folder. Never overwrites.
  show FILE            Read the public key and issuer ID without checking the password.
  check FILE           Enter your password to test the file. yes = opens; no = failed.
  sign-coa RECORD --identity FILE --out FILE [--allow-non-mainnet]
                       Sign the certificates of a collection from its public mint record. Enter your
                       password once. Writes one public certificate file; never overwrites. Mainnet
                       records only: --allow-non-mainnet is for a disposable test run.
Use a private terminal. Nothing appears while you type. Never share the file or password.`;

const SIGN_USAGE = "Usage: sign-coa RECORD --identity FILE --out FILE [--allow-non-mainnet]";

// The record is the one bare argument; the identity, the output and the test flag are options, in any order.
function signArgs(args: string[]): { record: string; identity: string; out: string; allowNonMainnet: boolean } {
  const options: Record<string, string | true> = {};
  const bare: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!;
    if (arg === "--allow-non-mainnet") {
      if (options[arg]) throw new Refusal(SIGN_USAGE);
      options[arg] = true;
    } else if (arg === "--identity" || arg === "--out") {
      const value = args[at + 1];
      if (options[arg] || !value || value.startsWith("--")) throw new Refusal(SIGN_USAGE);
      options[arg] = value;
      at++;
    } else if (arg.startsWith("--") || bare.length) throw new Refusal(SIGN_USAGE);
    else bare.push(arg);
  }
  const identity = options["--identity"];
  const out = options["--out"];
  if (bare.length !== 1 || typeof identity !== "string" || typeof out !== "string") throw new Refusal(SIGN_USAGE);
  return { record: bare[0]!, identity, out, allowNonMainnet: options["--allow-non-mainnet"] === true };
}

async function hidden(prompt: string): Promise<Buffer> {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY) throw Error("Private terminal required");
  const scratch = Buffer.alloc(4096);
  let length = 0;
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  try {
    return await new Promise<Buffer>((accept, reject) => {
      function finish(ok: boolean) {
        input.pause();
        input.off("data", receive);
        input.off("end", abort);
        input.off("error", abort);
        if (ok) accept(Buffer.from(scratch.subarray(0, length)));
        else reject(Error("Input cancelled"));
      }
      function abort() { finish(false); }
      function receive(chunk: Buffer) {
        try {
          for (const byte of chunk) {
            if (byte === 13 || byte === 10) return finish(true);
            if (byte === 8 || byte === 127) {
              if (length) {
                do { length--; } while (length && (scratch[length] & 0xc0) === 0x80);
              }
            } else if (byte < 32 || length === scratch.length) return abort();
            else scratch[length++] = byte;
          }
        } finally { chunk.fill(0); }
      }
      input.once("end", abort).once("error", abort).on("data", receive);
      input.resume();
      process.stderr.write(prompt);
    });
  } finally {
    scratch.fill(0);
    input.setRawMode(!!wasRaw);
    process.stderr.write("\n");
  }
}

export async function run(args: string[], ask = hidden, print: (line: string) => void = console.log) {
  const [command, file] = args;
  let password: Buffer | undefined;
  let confirmation: Buffer | undefined;
  try {
    if (command === "--help" && args.length === 1) print(help);
    else if (command === "show" && args.length === 2) {
      const { pubkey, issuerId } = loadIdentity(file);
      print(pubkey);
      print(issuerId);
    } else if (command === "check" && args.length === 2) {
      password = await ask("Password: ");
      withIdentity(file, password, () => {});
      print("yes");
    } else if (command === "create" && (args.length === 1 || (args.length === 3 && file === "--out" && args[2]))) {
      const path = resolve(args[2] ?? "boxsv-issuer-identity.json");
      if (existsSync(path)) throw Error("File exists");
      password = await ask("New password (12 or more characters): ");
      confirmation = await ask("Repeat password: ");
      const { pubkey, issuerId } = createIdentity(path, password, confirmation);
      print(pubkey);
      print(issuerId);
      print(path);
    } else if (command === "sign-coa") {
      // Everything public is checked first and shown to the owner; the password is asked only for a run that can succeed.
      const { record, identity, out, allowNonMainnet } = signArgs(args.slice(1));
      const prepared = prepareSigning(record, identity, out, allowNonMainnet);
      print(prepared.summary);
      password = await ask("Password: ");
      const signed = signAndWrite(prepared, password);
      print(`Signed ${signed.count} certificate${signed.count === 1 ? "" : "s"}`);
      print(`Issuer ID: ${signed.issuerId}`);
      print(`Collection ID: ${signed.collectionId}`);
      print(`Output: ${signed.path}`);
      print(`SHA-256: ${signed.sha256}`);
    } else throw Error("Usage");
    return 0;
  } catch (error) {
    if (command === "check") print("no");
    else if (error instanceof Refusal) print(error.message);
    else print("Failed. Check the file, terminal and instructions (--help). Existing files cannot be replaced.");
    return 1;
  } finally {
    password?.fill(0);
    confirmation?.fill(0);
  }
}

if (import.meta.main) process.exitCode = await run(process.argv.slice(2));
