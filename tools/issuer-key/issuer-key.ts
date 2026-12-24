import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createIdentity, loadIdentity, withIdentity } from "./identity";

const help = `Run bun tools/issuer-key/issuer-key.ts followed by:
  create [--out FILE]  Make a new identity once. Enter the same long password twice.
                       Default: boxsv-issuer-identity.json in this folder. Never overwrites.
  show FILE            Read the public key and issuer ID without checking the password.
  check FILE           Enter your password to test the file. yes = opens; no = failed.
Use a private terminal. Nothing appears while you type. Never share the file or password.`;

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
    } else throw Error("Usage");
    return 0;
  } catch {
    print(command === "check" ? "no" : "Failed. Check the file, terminal and instructions (--help). Existing files cannot be replaced.");
    return 1;
  } finally {
    password?.fill(0);
    confirmation?.fill(0);
  }
}

if (import.meta.main) process.exitCode = await run(process.argv.slice(2));
