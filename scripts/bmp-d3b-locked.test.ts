import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, userInfo } from 'node:os';

const scripts = import.meta.dir;
const source = (name: string) => readFileSync(join(scripts, name), 'utf8');
const entry = 'bmp-d3b-run.ts';
const authority = 'bmp-d3b-authority.ts';
const dependencies = {
  './bmp-d3a-identities': ['createRetainedQaPair'],
  './bmp-d3a-preflight': ['checkTreasuryStop', 'mainnetReader'],
  './bmp-d3a-evidence': ['readEvidence'],
  './bmp-d3b-funding': ['createFunding'],
  './bmp-d3b-broadcast': ['createBroadcast'],
  './bmp-d3b-agreement': ['negotiate', 'pay', 'deliver', 'checkPayWindow'],
  '../src/bmp-agreement': ['bmpEnabled'],
};

// Apply these checks BEFORE executing either source, including when only the
// subprocess test is selected. Never launch new/unclassified imports in the probe.
function checkedSources() {
  const runner = source(entry), gate = source(authority);
  const scanner = new Bun.Transpiler({ loader: 'ts' });
  const builtins = ['node:child_process', 'node:crypto', 'node:fs', 'node:path'];
  for (const [text, imports] of [[runner, [...builtins, './bmp-d3b-authority', ...Object.keys(dependencies)]], [gate, builtins]] as const) {
    expect(scanner.scanImports(text).map(i => [i.kind, i.path]).sort()).toEqual(imports.map(p => ['import-statement', p]).sort());
    expect(text).not.toMatch(/\b(?:Bun|Deno|require|eval|Function|WebSocket|Worker|XMLHttpRequest)\b|process\.(?:binding|getBuiltinModule|dlopen)/);
  }
  expect(runner).toMatch(/async function run\(\)\s*\{\s*const authority\s*=\s*claimAuthority\(\);/);
  expect(runner).toMatch(/if\s*\(import\.meta\.main\)\s*\{try\{if\(process\.argv\.length!==2\)throw Error\(\);process\.exitCode=await run\(\)/);
  expect(gate).toMatch(/if\(arguments\.length \|\| process\.platform!=='win32' \|\| !fs\.existsSync\(grant\)\) refuse\(\);/);
  return {runner, gate};
}

test('D3B lock precedes execution and is not an installed command or MCP tool', () => {
  checkedSources();
  const pkg = JSON.parse(source('../package.json'));
  expect(pkg.files.some((p: string) => /^(?:\.\/)?scripts(?:\/|$)|[*?]/.test(p))).toBe(false);
  for (const surface of [pkg.bin, pkg.exports, pkg.scripts, source('../src/cli.ts'), source('../src/mcp.ts'), source('../src/index.ts')]) {
    expect(JSON.stringify(surface)).not.toMatch(/d3b/i);
  }
});

test('real D3B main exits locked before any spend, file, network or subprocess effect', () => {
  const {runner, gate} = checkedSources();
  const scratch = process.platform === 'win32' ? join(userInfo().homedir, '.hermes/profiles/telegram2/cache/scratch') : tmpdir();
  const root = mkdtempSync(join(scratch, 'd3b-locked-'));
  try {
    const dir = join(root, 'scripts');
    mkdirSync(dir); mkdirSync(join(root, 'src'));
    // Run the real main, not an exported helper. No real wallet, SDK, operator
    // or signer is installed in this module tree, even if a guard regresses.
    // Resolve effectful builtins to physical spies before Bun can optimize any
    // builtin calls. Only import specifiers change in the runner, never main.
    const isolate = (text: string) => {
      const result = text.replace(/from '(node:(?:fs|child_process|crypto))'/g, (_, id: string) => `from './locked-${id.slice(5)}'`);
      expect(result).not.toMatch(/node:(fs|child_process|crypto)/);
      return result;
    };
    writeFileSync(join(dir, entry), isolate(runner));
    const fixtureGate = isolate(gate).replace("'C:/Users/futur/.hermes/profiles/telegram2/cache/scratch/bmp-d3b-control'", JSON.stringify(join(root, 'bmp-d3b-control')));
    expect(fixtureGate).not.toContain('telegram2/cache/scratch');
    writeFileSync(join(dir, authority), fixtureGate);
    const traps = (names: string[]) => names.map(n => `export const ${n} = () => globalThis.forbidden(${JSON.stringify(n)});`).join('\n');
    writeFileSync(join(dir, 'locked-fs.ts'), traps('openSync closeSync writeFileSync fsyncSync readFileSync lstatSync realpathSync fstatSync readSync'.split(' ')) + `
      export function existsSync(path) {
        if (path !== ${JSON.stringify(join(root, 'bmp-d3b-control', 'authority.json'))}) globalThis.forbidden('existsSync');
        console.error('MOCK_GRANT_ABSENT'); return false;
      }`);
    writeFileSync(join(dir, 'locked-child_process.ts'), traps(['execFileSync', 'spawnSync']));
    writeFileSync(join(dir, 'locked-crypto.ts'), traps(['createHash', 'randomUUID']));
    for (const [module, names] of Object.entries(dependencies)) writeFileSync(join(dir, module + '.ts'), traps(names));
    const preload = join(root, 'sentinel.ts');
    writeFileSync(preload, `
      globalThis.forbidden = name => { console.error('FORBIDDEN:' + name); process.exit(91); };
      globalThis.fetch = Object.assign(() => globalThis.forbidden('fetch'), {preconnect: () => globalThis.forbidden('preconnect')});
      console.error('SENTINEL_READY');
    `);
    for (const args of [[], ['--resume']]) {
      const result = spawnSync(process.execPath, ['--no-install', '--no-env-file', '--no-addons', '--preload', preload, join(dir, entry), ...args], {
        cwd: root, timeout: 10000, encoding: 'utf8', stdio: ['ignore','pipe','pipe'],
        env: { SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
          TMP: root, TEMP: root, TMPDIR: root, DOGFOOD_WALLET_DIR: join(root, 'absent-vault'), BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      });
      expect(result.error).toBeUndefined();
      expect(result.stderr.trim().split(/\r?\n/)).toEqual(['SENTINEL_READY',
        ...(!args.length && process.platform === 'win32' ? ['MOCK_GRANT_ABSENT'] : []), 'D3B_LOCKED_OR_UNAVAILABLE']);
      expect(result.stdout).toBe(''); expect(result.status).toBe(2);
    }
  } finally { rmSync(root, {recursive: true, force: true}); }
});
