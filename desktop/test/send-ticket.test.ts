import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = resolve(import.meta.dir, '../src');
const read = (file:string) => readFileSync(resolve(src,file),'utf8');
const ticket = read('renderer/src/screens/SendTicket.tsx');
test('only moves show the key-use warning on the ticket and receipt', () => {
  const [confirm,receipt] = ticket.split('export function SentReceipt');
  for (const [page,line] of [[confirm,' The key cannot sign again.'],[receipt,' The key stays marked used: do not sign again.']]) {
    expect(ticket.split(line)).toHaveLength(2);
    expect(page).toContain(`{method === 'move' && '${line}'}`);
  }
  for (const label of ['onClick={onSend}>Send now','Not yet','role="alert"']) expect(confirm).toContain(label);
  expect(ticket).not.toContain('Check the chain');
});
test('only the ticket handler submits; the page and service give the same switch refusal', () => {
  const files = [...new Bun.Glob('renderer/src/**/*').scanSync({cwd:src,onlyFiles:true})];
  const occurrences = files.flatMap(f=>read(f).match(/sendNow/g) ?? []);
  expect(occurrences).toHaveLength(1);
  const box = read('renderer/src/screens/BoxDetail.tsx');
  expect(box).toMatch(/const broadcast = \(\) =>\s*run\(async \(\) => \{\s*const result = await api.invoke\("sendNow"/);
  expect(box).toContain('onSend={broadcast}');
  const sentence = read('renderer/src/ui.tsx').match(/const SWITCH_OFF = "([^"]+)";/)?.[1];
  expect(sentence).toBeDefined();
  expect(read('main/service.ts')).toContain(`refuse("BROADCAST", "${sentence}")`);
});