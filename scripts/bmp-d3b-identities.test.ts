import { expect, spyOn, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { loadVault } from '../src/vault';
import { createRetainedQaPair } from './bmp-d3a-identities';
import * as vault from '../src/vault';

const scratch = join(userInfo().homedir, '.hermes/profiles/telegram2/cache/scratch');

test('retained pair returns only its private root and the two reloadable addresses', () => {
  const pair = createRetainedQaPair();
  try {
    expect(dirname(pair.root)).toBe(scratch);
    expect(Object.keys(pair).sort()).toEqual(['provider', 'requester', 'root']);
    expect(pair.requester).not.toBe(pair.provider);
    for (const role of ['requester', 'provider'] as const) {
      expect(loadVault(join(pair.root, role)).key.toAddress()).toBe(pair[role]);
    }
  } finally { rmSync(pair.root, { recursive: true }); }
  expect(existsSync(pair.root)).toBe(false);
}, 30000);

test('failed retained creation deletes the partially initialized vault and hides the underlying error', () => {
  const original = vault.initVault;
  const init = spyOn(vault, 'initVault').mockImplementationOnce(original).mockImplementationOnce(() => { throw Error('synthetic canary'); });
  try {
    expect(() => createRetainedQaPair()).toThrow(/^QA identity preflight failed$/);
    expect(init.mock.calls.length).toBe(2);
    expect(existsSync(dirname(init.mock.calls[0][0]))).toBe(false);
  } finally { init.mockRestore(); }
}, 30000);
