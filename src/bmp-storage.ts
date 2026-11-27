import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

function requireThat(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
export function assertBmpRoot(root: string) {
  requireThat(
    typeof root === 'string' && isAbsolute(root) && !root.split(/[\\/]/).includes('..'),
    'BMP_VAULT_ROOT',
  );
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    requireThat(lstatSync(dir).isDirectory(), 'BMP_VAULT_ROOT');
    if (dir === dirname(dir)) break;
  }
  try {
    requireThat(lstatSync(join(root, '.init')).isDirectory(), 'BMP_VAULT_FILE');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  for (const name of [
    '.init/complete',
    'address.txt',
    'spends.jsonl',
    'wif.enc',
    'wrap.key',
    'policy.json',
  ]) {
    try {
      requireThat(lstatSync(join(root, name)).isFile(), 'BMP_VAULT_FILE');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}
function syncDir(dir: string) {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function json(path: string) {
  const st = lstatSync(path);
  requireThat(st.isFile() && st.size <= 512 * 1024, 'BMP_RECORD');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    requireThat(
      opened.isFile() && opened.dev === st.dev && opened.ino === st.ino && opened.size <= 512 * 1024,
      'BMP_RECORD',
    );
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}
export function readBmpPolicy(root: string): {
  providers: string[];
  maxPerTxSats: number;
  maxPerDaySats: number;
  maxFeeSats: number;
} {
  assertBmpRoot(root);
  const p = json(join(root, 'policy.json'))?.bmp;
  requireThat(
    p &&
      Object.keys(p).sort().join(',') === 'maxFeeSats,maxPerDaySats,maxPerTxSats,providers' &&
      Array.isArray(p.providers) &&
      p.providers.length <= 256 &&
      p.providers.every(
        (s: unknown) => typeof s === 'string' && s.length === 66 && /^0[23][a-f0-9]{64}$/.test(s),
      ) &&
      new Set(p.providers).size === p.providers.length,
    'BMP_POLICY',
  );
  for (const v of [p.maxFeeSats, p.maxPerTxSats, p.maxPerDaySats])
    requireThat(Number.isSafeInteger(v) && v >= 0, 'BMP_POLICY');
  requireThat(p.maxFeeSats > 0, 'BMP_POLICY');
  return p;
}
function recordDir(root: string, key: string, create: boolean) {
  assertBmpRoot(root);
  requireThat(
    typeof key === 'string' &&
      key.length <= 90 &&
      /^[a-z]+-[a-f0-9]{64}$/.test(key) &&
      !/[^a-z0-9-]/.test(key),
    'BMP_RECORD_KEY',
  );
  const dir = join(root, 'bmp');
  if (create) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      syncDir(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  requireThat(lstatSync(dir).isDirectory(), 'BMP_DIRECTORY');
  return dir;
}
export function readBmpRecord(root: string, key: string): unknown | null {
  try {
    return (
      json(join(recordDir(root, key, false), key + '.json')) ??
      (() => {
        throw new Error('BMP_RECORD');
      })()
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
/** Private temp inode, fsync, then publish without replacement. A crash cannot expose a partial JSON record. */
export function writeBmpRecord(root: string, key: string, value: unknown) {
  const dir = recordDir(root, key, true),
    data = JSON.stringify(value) + '\n';
  requireThat(Buffer.byteLength(data) <= 512 * 1024, 'BMP_RECORD_SIZE');
  const d = opendirSync(dir);
  try {
    let n = 0;
    while (d.readSync()) requireThat(++n < 4096, 'BMP_DIRECTORY_FULL');
  } finally {
    d.closeSync();
  }
  const tmp = join(dir, randomUUID() + '.tmp'),
    fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, join(dir, key + '.json'));
    syncDir(dir);
  } finally {
    unlinkSync(tmp);
    syncDir(dir);
  }
}
