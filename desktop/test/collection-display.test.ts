import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
test('technical details never shorten a missing collection ID',()=>{
 const source=readFileSync(new URL('../src/renderer/src/screens/BoxDetail.tsx',import.meta.url),'utf8');
 expect(source).toMatch(/box\.collectionId\s*\?\s*short\(box\.collectionId, 12, 8\)\s*:\s*'Collection not recorded'/);
});
