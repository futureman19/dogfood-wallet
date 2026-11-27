import { expect, test, spyOn } from 'bun:test';
import { PrivateKey, Utils } from '@bsv/sdk';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createQaPair } from './bmp-d3a-identities';

const scratch = join(homedir(), '.hermes/profiles/telegram2/cache/scratch');
const roots = () => readdirSync(scratch).filter(s => s.startsWith('bmp-d3a-pair-'));

test('fresh public addresses only; no configured vault or temp override used', () => {
  const sentinel = join(scratch, `unused-${crypto.randomUUID()}`);
  const saved = { DOGFOOD_WALLET_DIR: process.env.DOGFOOD_WALLET_DIR, TMPDIR: process.env.TMPDIR };
  const before = roots();
  try {
    process.env.DOGFOOD_WALLET_DIR = process.env.TMPDIR = sentinel;
    const addresses = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const pair = createQaPair();
      expect(Object.keys(pair).sort()).toEqual(['provider', 'requester']);
      for (const address of Object.values(pair)) {
        const decoded = Utils.fromBase58Check(address);
        expect(decoded.prefix).toEqual([0]); expect(decoded.data.length).toBe(20);
        addresses.add(address);
      }
    }
    expect(addresses.size).toBe(4);
    expect(existsSync(sentinel)).toBe(false); expect(roots()).toEqual(before);
  } finally {
    for (const [k,v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}, 30000);

test('unverifiable directory fails closed before generating either key', () => {
  const before = roots();
  const originalStat = fs.lstatSync;
  const check = spyOn(fs, 'lstatSync').mockImplementationOnce(originalStat).mockImplementationOnce(() => {
    throw Error('synthetic-secret-canary');
  });
  const generate = spyOn(PrivateKey, 'fromRandom');
  try {
    expect(() => createQaPair()).toThrow(/^QA identity preflight failed$/);
    expect(check.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(generate).not.toHaveBeenCalled(); expect(roots()).toEqual(before);
  } finally { check.mockRestore(); generate.mockRestore(); }
}, 30000);

test('both directories are private before first key; second-key failure is sanitized and cleaned', () => {
  const before = roots();
  const original = PrivateKey.fromRandom;
  let calls = 0, privateBeforeFirst = false;
  const spy = spyOn(PrivateKey, 'fromRandom').mockImplementation(() => {
    if (++calls === 2) throw Error('synthetic-secret-canary');
    const fresh = roots().filter(s => !before.includes(s));
    if (fresh.length !== 1) throw Error();
    const root = join(scratch, fresh[0]);
    const dirs = [root, join(root, 'requester'), join(root, 'provider')];
    if (process.platform === 'win32') {
      execFileSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile','-NonInteractive','-Command', `
        $ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        foreach ($p in ($env:QA_CHECK -split ';')) {
          $acl=Get-Acl -LiteralPath $p; $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
          if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].InheritanceFlags -ne 'ContainerInherit, ObjectInherit') { exit 1 }
        }`], {env: {...process.env, QA_CHECK: dirs.join(';')}, stdio:'ignore'});
    } else if (!dirs.every(p => (statSync(p).mode & 0o777) === 0o700)) throw Error();
    privateBeforeFirst = true;
    return original.call(PrivateKey);
  });
  try {
    let failure: unknown;
    try { createQaPair(); } catch (error) { failure = error; }
    expect(privateBeforeFirst).toBe(true); expect(calls).toBe(2);
    expect((failure as Error)?.message).toBe('QA identity preflight failed');
    expect((failure as Error)?.cause).toBeUndefined(); expect(roots()).toEqual(before);
  } finally { spy.mockRestore(); }
}, 30000);
