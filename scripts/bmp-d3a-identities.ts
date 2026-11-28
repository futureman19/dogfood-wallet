import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { initVault } from '../src/vault';

// No caller-selected vault, temp directory, shell command, or profile override.
const scratch = join(userInfo().homedir, '.hermes/profiles/telegram2/cache/scratch');
const windows = process.platform === 'win32';
const sidType = '[System.Security.Principal.SecurityIdentifier]';
function powershell(root: string, script: string) {
  execFileSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; ${script}`,
  ], { stdio: 'ignore', env: { ...process.env, QA_PAIR_ROOT: root, TEMP: scratch, TMP: scratch, TMPDIR: scratch } });
}

// Apply the protected inheritable DACL *at creation*. Changing the DACL of
// an initially public directory cannot revoke handles already opened on it.
const createWindows = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class QaDirectory {
  [StructLayout(LayoutKind.Sequential)] public struct SA { public int length; public IntPtr descriptor; public int inherit; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateDirectoryW(string path, ref SA security);
  public static bool Create(string path, byte[] descriptor) {
    var pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
    try { var sa = new SA { length=Marshal.SizeOf(typeof(SA)), descriptor=pin.AddrOfPinnedObject() }; return CreateDirectoryW(path, ref sa); }
    finally { pin.Free(); }
  }
}
'@
$acl=New-Object Security.AccessControl.DirectorySecurity
$acl.SetSecurityDescriptorSddlForm(('O:{0}D:P(A;OICI;FA;;;{0})' -f $sid.Value))
if (-not [QaDirectory]::Create($env:QA_PAIR_ROOT,$acl.GetSecurityDescriptorBinaryForm())) { exit 1 }
`;

function checkPrivate(root: string, dirs: string[]) {
  for (const dir of dirs) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || relative(dir, realpathSync.native(dir)) !== '') throw Error();
    if (!windows && (st.uid !== process.geteuid!() || (st.mode & 0o7777) !== 0o700)) throw Error();
  }
  if (windows) powershell(root, `
    foreach ($name in @('', 'requester', 'provider')) {
      $path=[IO.Path]::Combine($env:QA_PAIR_ROOT,$name); $acl=Get-Acl -LiteralPath $path
      $rules=@($acl.GetAccessRules($true,$true,${sidType})); $r=$rules[0]
      if (($name -eq '' -and -not $acl.AreAccessRulesProtected) -or $acl.GetOwner(${sidType}).Value -ne $sid.Value -or
          $rules.Count -ne 1 -or $r.IdentityReference.Value -ne $sid.Value -or $r.AccessControlType -ne 'Allow' -or
          $r.FileSystemRights -ne 'FullControl' -or $r.InheritanceFlags -ne 'ContainerInherit, ObjectInherit' -or
          $r.PropagationFlags -ne 'None') { exit 1 }
    }`);
}

function createPair(retain: boolean): { root: string; requester: string; provider: string } {
  let owned: string | undefined;
  try {
    if (relative(scratch, realpathSync.native(scratch)) !== '' || !fs.lstatSync(scratch).isDirectory()) throw Error();
    const root = join(scratch, 'bmp-d3a-pair-' + randomUUID());
    if (windows) powershell(root, createWindows); else mkdirSync(root, { mode: 0o700 });
    owned = root;
    const requester = join(root, 'requester'), provider = join(root, 'provider');
    for (const dir of [requester, provider]) mkdirSync(dir, { mode: 0o700 });
    checkPrivate(root, [root, requester, provider]);
    const pair = { root, requester: initVault(requester).address, provider: initVault(provider).address };
    if (pair.requester === pair.provider) throw Error();
    if (retain) owned = undefined; // Transfer ownership only after both vaults are complete.
    return pair;
  } catch {
    throw Error('QA identity preflight failed');
  } finally {
    if (owned) try { rmSync(owned, { recursive: true }); }
    catch { throw Error('QA identity cleanup failed'); }
  }
}

/** Offline preflight only: neither returned address has a retained key. Never fund it. */
export function createQaPair(): { requester: string; provider: string } {
  const { requester, provider } = createPair(false);
  return { requester, provider };
}

/** The caller owns the private root and both vaults after success. */
export function createRetainedQaPair(): { root: string; requester: string; provider: string } {
  return createPair(true);
}
