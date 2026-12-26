import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/renderer/src/screens/WalletHome.tsx', import.meta.url), 'utf8');
const panel = source.split('<article className="panel">')[1]!.split('</article>')[0]!;
const action = `<button onClick={()=>go({name:'backup-wallet'})}>Back up again</button>`;
const [row, details] = panel.trim().split(action)[0]!.split('{backup !== null &&');

test('no backup record leaves the Backup row, waiting pill and backup action', () => {
  expect(panel.trim()).toEndWith(action);
  expect(row!.trim()).toMatch(/^<div className="ey-row"><span className="ey">Backup<\/span><span className=\{'state ' \+ \(backup\?\.changesBehind === 0 \? 'ok' : 'wait'\)\}>\{!backup \? 'No backup on record' : [^<]+<\/span><\/div>$/);
  expect(details!.trim()).toEndWith('</>}');
});
test('recorded backup shows its status, heading, actual date and folder', () => {
  expect(row).toContain("backup.changesBehind === 0 ? 'Backup is up to date'");
  // wallet mode: the ONE backup holds the Box keys too (D20); the design's sentence (whole-app/wallet.html), in place of the paused-mode "Box keys are not in it yet"
  expect(details!.trim()).toMatch(/^<>\s*<h2>One file for everything<\/h2><p className="muted">Last saved \{new Intl.DateTimeFormat\([^}]+\}\)\.format\(new Date\(backup.savedAt\)\)\} to \{folder\}\. Your money and every Box key are in it\.<\/p><\/>\}$/);
});
