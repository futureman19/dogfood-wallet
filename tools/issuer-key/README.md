# BoxSV Country — your issuer identity

**Wait for independent review and approval. Then do this yourself, once, in private.** This is the identity for all 201 certificates, not a payment wallet. Making another file creates a different identity. There is no password reset.

1. On a trusted computer with the reviewed Dogfood Wallet source and Bun dependencies already installed, disconnect from the network. Open PowerShell in the wallet folder. Don't use a chat window, shared screen or recorded terminal. Choose a private local folder outside the project and cloud sync. On Windows use NTFS. The examples use your home folder.
2. Run:

   ```powershell
   bun tools/issuer-key/issuer-key.ts create --out "$HOME\boxsv-issuer-identity.json"
   ```

   Type a long, unique password (at least 12 characters), press Enter, wait for the second prompt, and repeat. Nothing appears while you type. Never put your password in the command. After it writes and reopens the file, you should see three lines: the **public key**, **issuer ID**, and **file location**. Record the first two for comparison. If creation fails, stop. Don't delete or replace any file left there.
3. Copy the file unchanged to a private encrypted backup drive. In the commands below replace `E:` with that drive's letter. Test the **copy**, not the original:

   ```powershell
   bun tools/issuer-key/issuer-key.ts check "E:\boxsv-issuer-identity.json"
   bun tools/issuer-key/issuer-key.ts show "E:\boxsv-issuer-identity.json"
   ```

   At `check`, type the password and press Enter. You need **yes**. `show` needs no password. Compare both lines exactly with what you recorded. If you see **no** or a difference, stop and keep the original. Do not use the identity until the backup passes. Disconnect and secure the backup.

**Two rules**

- Keep the file and password in two separate safe places. Keep a tested backup of the file.
- Never share the password, file or private key with anyone, including any AI lane. Only the public key and issuer ID are for sharing.

## For reviewers — boxsv-issuer-identity/v1

Source-only offline tool, not part of the published wallet. `create` without `--out` uses `boxsv-issuer-identity.json` in the current folder. Exclusive creation, mode 0600; on Windows the empty file's inherited permissions are removed and access granted to the current user before writing. Use a private directory; copies may inherit different permissions. Administrators, compromised hosts, memory dumps and swap are outside this protection. Mutable buffers are cleared where possible; JS and SDK objects cannot be reliably erased.

The exact file is compact UTF-8 JSON in this order, followed by one LF (no BOM). All binary fields are lowercase hex:

```text
{format,kdf:{scrypt:{N,r,p,salt}},cipher,iv,ciphertext,tag,pubkey,issuerId,createdAt}
```

- `format` = `boxsv-issuer-identity/v1`. scrypt uses the exact UTF-8 password, N=131072, r=8, p=1, fresh 16-byte salt, 32-byte result. `cipher` = `aes-256-gcm`, fresh 12-byte IV, 16-byte tag. Plaintext is just the SDK-generated secp256k1 scalar (32 bytes, big endian).
- GCM additional authenticated data is the same compact JSON without `ciphertext` and `tag`, no trailing LF. `createdAt` is UTC `toISOString()`. `pubkey` is compressed (33 bytes); `issuerId` is the wallet core's SHA-256 of ASCII `BoxSV/issuer/v1` followed by the public key bytes. Old bare-public-key hash pins are not accepted.
- `show` validates structure, point and derived ID only. It cannot authenticate encrypted data. `check` authenticates and matches the recovered key to the public key. A future certificate signer can use the synchronous `withIdentity` callback; no signing command here.
- `test/vector.json` is disposable, never a launch identity. Its certificate uses the network 02 test run's collection and Box #1 IDs, synthetic genesis and manifest values, and a placeholder page. No mint or network transaction occurred.
