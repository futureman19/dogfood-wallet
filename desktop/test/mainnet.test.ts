import { test, expect } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const dir = join(import.meta.dir, '../src');
const source = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(p => /\.tsx?$/.test(p)).map(p => readFileSync(join(dir,p),'utf8')).join('\n');

test('every app reader including smoke uses the mainnet pin', () => {
  expect(source).toContain("const APP_NETWORK: WocNetwork = 'main'");
  const readers = [...source.matchAll(/new\s+WocReader\s*\(([^;]+)/g)];
  expect(readers.length).toBeGreaterThanOrEqual(2);
  for (const [,args] of readers) expect(args).toMatch(/^\{\s*network:\s*APP_NETWORK\s*,/);
});

test('no obsolete network promises remain', () => {
  expect(source.match(/testnet only|never sends to mainnet|This wallet uses the test network|Broadcasting to testnet is ON|\(BSV testnet only\)/gi)).toBeNull();
});
