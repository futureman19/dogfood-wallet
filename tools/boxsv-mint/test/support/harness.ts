// Test support of tools/boxsv-mint: a disposable wallet in a temporary folder per test, the fixed
// fixtures, and a driver for the command line that captures every line it prints.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli";
import { contentRefOf, loadContentFile, type ContentEntry } from "../../src/content";
import { PLAN_VERSION, planHashOf, type MintPlan } from "../../src/planfile";

export const FIXTURES = join(import.meta.dir, "..", "fixtures");
export const G3_DESCRIPTOR = join(FIXTURES, "g3-testnet.json");
export const FIXTURE_DESCRIPTOR = join(FIXTURES, "fixture.json");
export const CONTENT = join(FIXTURES, "content-g3.json");
export const G3_COLLECTION_ID = "47981964fd629511d9bec0b66dcaf6b80ae57119455e75526e778c8007c0f64b";
/** The password every test wallet is sealed under. Not a secret: the keys are disposable and never funded. */
export const TEST_PASSWORD = "boxsv-mint test password, disposable keys only";

export interface Run {
  exit: number;
  lines: string[];
  text: string;
}

export async function runCli(args: readonly string[]): Promise<Run> {
  const lines: string[] = [];
  const exit = await main(args, (line) => lines.push(line));
  return { exit, lines, text: lines.join("\n") };
}

/** A temporary workdir with a disposable wallet sealed under TEST_PASSWORD. Removed by the returned `cleanup`. */
export async function workdir(): Promise<{ dir: string; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), "boxsv-mint-"));
  writeFileSync(join(dir, "password.txt"), `${TEST_PASSWORD}\n`);
  const run = await runCli(["wallet", "create", "--workdir", dir]);
  if (run.exit !== 0) throw new Error(`wallet create failed: ${run.text}`);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** `plan` over Boxes `boxes` of the rehearsal collection, 1,000 sats per Box at 1 sat/byte, plus `extra`. */
export function planArgs(dir: string, extra: readonly string[] = [], boxes = "1-3"): string[] {
  return ["plan", "--workdir", dir, "--descriptor", G3_DESCRIPTOR, "--content", CONTENT, "--boxes", boxes, "--box-value", "1000", "--fee-rate", "1", ...extra];
}

/** `build` over Boxes `boxes` of the rehearsal collection, 1,000 sats per Box at 1 sat/byte, plus `extra`. */
export function buildArgs(dir: string, extra: readonly string[] = [], boxes = "1-3"): string[] {
  return ["build", "--workdir", dir, "--descriptor", G3_DESCRIPTOR, "--content", CONTENT, "--boxes", boxes, "--box-value", "1000", "--fee-rate", "1", ...extra];
}

export function readPlan(path: string): MintPlan {
  const plan = JSON.parse(readFileSync(path, "utf8")) as MintPlan;
  if (plan.format !== "boxsv-mint-plan" || plan.version !== PLAN_VERSION) throw new Error("not a plan");
  return plan;
}

export function planHashAgain(plan: MintPlan): string {
  const { planHash: _ignored, ...body } = plan;
  return planHashOf(body);
}

export function fixtureEntry(n: number): ContentEntry {
  return loadContentFile(CONTENT).entryOf(n);
}

export function fixtureContentRef(n: number): string {
  return contentRefOf(G3_COLLECTION_ID, fixtureEntry(n));
}

/** The files a workdir holds, below `dir`, as relative paths. */
export function filesUnder(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}
