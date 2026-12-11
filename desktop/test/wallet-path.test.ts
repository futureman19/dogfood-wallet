import {test,expect} from 'bun:test';
import {fileName,folderEnd} from '../src/renderer/src/screens/wallet-path';
test('wide fields retain the file name or the visible end of its folder',()=>{
  expect(fileName('C:\\backups\\safe.boxw')).toBe('safe.boxw');
  expect(folderEnd('C:\\backups')).toBe('C:\\backups');
  expect(folderEnd('C:\\'+'deep\\'.repeat(12)+'backups\\')).toBe('…\\backups');
});