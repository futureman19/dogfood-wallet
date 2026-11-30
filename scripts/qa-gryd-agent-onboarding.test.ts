import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { latestRegistration, parseArgs } from './qa-gryd-agent-onboarding';

describe('parseArgs', () => {
  test('default is the no-spend dry mode', () => {
    expect(parseArgs([])).toEqual({ live: false });
  });
  test('--live fails closed without a positive integer --max-sats', () => {
    for (const argv of [['--live'], ['--live', '--max-sats'], ['--live', '--max-sats', '0'], ['--live', '--max-sats', '-5'],
      ['--live', '--max-sats', '1e3'], ['--live', '--max-sats', '5000.5'], ['--live', '--max-sats', 'abc']]) {
      expect(() => parseArgs(argv)).toThrow(/--max-sats/);
    }
  });
  test('--live accepts an owner-approved ceiling', () => {
    expect(parseArgs(['--live', '--max-sats', '5000'])).toEqual({ live: true, maxSats: 5000 });
    expect(parseArgs(['--max-sats', '7000', '--live'])).toEqual({ live: true, maxSats: 7000 });
  });
  test('rejects --max-sats without --live and any unknown flag', () => {
    expect(() => parseArgs(['--max-sats', '5000'])).toThrow(/only applies with --live/);
    expect(() => parseArgs(['--live', '--max-sats', '5000', '--yes'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--broadcast'])).toThrow(/Unknown argument/);
  });
});

describe('latestRegistration', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gryd-onboarding-'));
    mkdirSync(join(dir, 'gryd-registrations'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const tx = (n: number) => n.toString(16).padStart(64, '0');

  test('ignores intents/responses/failures and requires a completed object id', () => {
    writeFileSync(join(dir, 'gryd-registrations', `${tx(1)}.intent.json`), JSON.stringify({ version: 1, txid: tx(1), agentId: 'object:99', body: {} }));
    writeFileSync(join(dir, 'gryd-registrations', `${tx(2)}.json`), JSON.stringify({ version: 1, txid: tx(2), agentId: 'not-an-id', body: {} }));
    expect(() => latestRegistration(dir)).toThrow(/No completed registration/);
  });
  test('picks the newest completed registration', async () => {
    const a = join(dir, 'gryd-registrations', `${tx(3)}.json`), b = join(dir, 'gryd-registrations', `${tx(4)}.json`);
    writeFileSync(a, JSON.stringify({ version: 1, txid: tx(3), agentId: 'object:23', body: { name: 'A' } }));
    writeFileSync(b, JSON.stringify({ version: 1, txid: tx(4), agentId: 'object:26', body: { name: 'B' } }));
    const past = new Date(Date.now() - 60_000);
    (await import('node:fs')).utimesSync(a, past, past);
    expect(latestRegistration(dir)).toEqual({ txid: tx(4), agentId: 'object:26', body: { name: 'B' } });
  });
});
