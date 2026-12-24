import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('Back up again distinguishes current and behind copies', () => {
  const page = readFileSync(join(import.meta.dir, '../src/renderer/src/screens/WalletFiles.tsx'), 'utf8');
  expect(page).toContain("record.changesBehind===0?'up to date'");
  expect(page).toContain("${record.changesBehind===1?'change':'changes'} behind");
  expect(page).toContain("record.changesBehind===0?'Save a fresh copy whenever you want one.':'Save a fresh copy to bring it up to date.'");
});
