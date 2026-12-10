import { expect, test } from 'bun:test';
import { WalletStoreError } from '../src/main/wallet-store';
import { CLEANUP_MARKER, setupProofFailure } from '../src/main/setup-proof-failure';
import { readFileSync } from 'node:fs';

test('IO with leftovers keeps the complete store message without offering retry', () => {
  const warning = 'The public record could not be written. These files could not be removed and are still on disk: X:/wallet.boxw.';
  expect(setupProofFailure(new WalletStoreError('IO', warning))).toEqual({ heading: 'Wallet setup did not finish', warning, advice: null, action: null });
});
test('clean IO refusal stays on the first step', () => {
  expect(setupProofFailure(new WalletStoreError('IO', 'The public record could not be written.'))).toBeNull();
});
test('the store still uses the cleanup marker verbatim', () => {
  expect(readFileSync(new URL('../src/main/wallet-store.ts', import.meta.url), 'utf8')).toContain(CLEANUP_MARKER);
});

const reason = 'The backup did not restore: the proof failed. No wallet was kept, so there is nothing to lose.';
test('clean proof failure offers the design retry', () => {
  expect(setupProofFailure(new WalletStoreError('PROOF_FAILED', reason))).toEqual({
    heading: 'The backup did not restore', warning: 'The file you saved could not open this wallet. No wallet was kept, so there is nothing to lose.', advice: 'Try another USB stick or folder, then set up again.', action: 'Start over',
  });
});
test('failed cleanup reports only the store cleanup sentence, without a retry', () => {
  const warning = 'These files could not be removed and are still on disk: X:/backup.boxw.';
  expect(setupProofFailure(new WalletStoreError('PROOF_FAILED', `${reason} ${warning}`))).toEqual({ heading: 'The backup did not restore', warning, advice: null, action: null });
});
