import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';

test('a thrown restore returns to file selection with the thrown sentence in the error box',()=>{
  const src=readFileSync(new URL('../src/renderer/src/screens/WalletFiles.tsx',import.meta.url),'utf8');
  expect(src).toMatch(/try\s*\{[^}]*restoreWallet[\s\S]*?await call;\s*\}\s*catch\(e\)\{setPassword\(''\);setPage\('file'\);setError\(e\);return;/);
  expect(src).toContain('error!=null&&<ErrorBox error={error}');
});
