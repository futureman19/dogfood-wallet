import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/renderer/src/screens/WalletHome.tsx', import.meta.url), 'utf8');
const panel = source.split('<article className="panel">')[1]!.split('</article>')[0]!;
const [row, details] = panel.trim().split('{backup !== null &&');

test('no backup record leaves only the Backup row and waiting pill', () => {
  expect(row!.trim()).toMatch(/^<div className="ey-row"><span className="ey">Backup<\/span><span className=\{'state ' \+ \(backup\?\.changesBehind === 0 \? 'ok' : 'wait'\)\}>\{!backup \? 'No backup on record' : [^<]+<\/span><\/div>$/);
  expect(details!.trim()).toEndWith('</>}');
});
test('recorded backup shows its status, heading, actual date and folder', () => {
  expect(row).toContain("backup.changesBehind === 0 ? 'Backup is up to date'");
  expect(details!.trim()).toMatch(/^<>\s*<h2>One file for everything<\/h2><p className="muted">Last saved \{new Intl.DateTimeFormat\([^}]+\}\)\.format\(new Date\(backup.savedAt\)\)\} to \{folder\}\. It holds this wallet; Box keys are not in it yet\.<\/p><\/>\}$/);
});
