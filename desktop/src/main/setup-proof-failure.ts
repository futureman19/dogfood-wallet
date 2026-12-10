import { WalletStoreError } from './wallet-store';

export const CLEANUP_MARKER = ' These files could not be removed and are still on disk: ';

export function setupProofFailure(error: unknown) {
  if (!(error instanceof WalletStoreError)) return null;
  const index = error.message.indexOf(CLEANUP_MARKER);
  if (error.code !== 'PROOF_FAILED') return index < 0 ? null : {
    heading: 'Wallet setup did not finish', warning: error.message, advice: null, action: null,
  } as const;
  const heading = 'The backup did not restore';
  return index < 0
    ? { heading, warning: 'The file you saved could not open this wallet. No wallet was kept, so there is nothing to lose.', advice: 'Try another USB stick or folder, then set up again.', action: 'Start over' } as const
    : { heading, warning: error.message.slice(index + 1), advice: null, action: null } as const;
}
