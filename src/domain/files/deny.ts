/**
 * What a file source never shows, and what a page can never save.
 *
 * Two lists with different reach, both decided here so every adapter agrees:
 *
 *  - SECRETS are invisible everywhere: omitted from listings and `not_found` on read and download.
 *    A source rooted at a project checkout should not hand a page `.env`, `.git/config` (which can
 *    hold a token in a remote URL), an SSH key or a cloud credentials file just because they are
 *    under the root. Matching is by path segment, case-insensitively, so `.ENV` and `Id_RSA` do not
 *    slip past on a case-insensitive filesystem.
 *  - PROGRAMS are hidden from `download` only (`bad_request`, the contract's "can't be saved from an
 *    artifact"): a page may READ a script's text, but may not make the viewer's device save something
 *    that runs. Decided by extension, by an executable permission bit the adapter reports, and by
 *    magic bytes, so renaming an .exe to .txt does not get it through.
 *
 * Heuristics, stated honestly: this is a seatbelt for a read-only view of a project tree, not a
 * secret scanner. A secret pasted into `notes.md` is not detected; the source's root and the
 * authorizer are the real boundary.
 */

const lower = (s: string) => s.toLowerCase();

const SECRET_SEGMENTS = new Set([
  '.git', '.ssh', '.aws', '.gnupg', '.gcloud', '.azure', '.kube', '.docker', '.npmrc', '.pypirc', '.netrc', '.pgpass',
  '.htpasswd', '.git-credentials', '.gitconfig', '.terraform', '.vault-token', '.s3cfg',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials', 'credentials.json', 'service-account.json',
  'secrets.json', 'secrets.yml', 'secrets.yaml', 'terraform.tfstate', 'terraform.tfvars',
]);

const SECRET_SUFFIXES = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ppk', '.p8', '.gpg', '.tfstate', '.tfvars'];

/** `.env.example` and friends are documentation, not secrets. */
const ENV_SAFE = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults']);

export function isSecretName(name: string): boolean {
  const n = lower(name);
  if (SECRET_SEGMENTS.has(n)) return true;
  if (n === '.env' || (n.startsWith('.env.') && !ENV_SAFE.has(n)) || (n.startsWith('.env-') && !ENV_SAFE.has(n))) return true;
  return SECRET_SUFFIXES.some((suffix) => n.endsWith(suffix));
}

/** Any segment of the path being a secret name hides the whole path (`app/.git/config`, `.ssh/anything`). */
export const isSecretPath = (segments: readonly string[]): boolean => segments.some(isSecretName);

/** First bytes of a PEM/OpenSSH private key; checked by adapters on the head of a file they read. */
export function looksLikePrivateKey(head: Uint8Array): boolean {
  const text = new TextDecoder('utf-8').decode(head.subarray(0, 96));
  return /^\s*-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/.test(text) || text.startsWith('PuTTY-User-Key-File');
}

const PROGRAM_EXTENSIONS = new Set([
  'exe', 'dll', 'msi', 'bat', 'cmd', 'com', 'scr', 'pif', 'ps1', 'psm1', 'vbs', 'vbe', 'wsf', 'wsh', 'hta', 'cpl', 'lnk', 'reg', 'jar',
  'sh', 'bash', 'zsh', 'fish', 'csh', 'command', 'run', 'bin', 'out', 'elf', 'app', 'apk', 'ipa', 'dmg', 'pkg', 'deb', 'rpm',
  'so', 'dylib', 'js', 'mjs', 'cjs', 'py', 'pl', 'rb', 'php', 'appimage',
]);

export function extensionOfName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? lower(name.slice(dot + 1)) : '';
}

export const hasProgramExtension = (name: string): boolean => PROGRAM_EXTENSIONS.has(extensionOfName(name));

/** Magic bytes of native executables and a `#!` script. */
export function looksLikeProgram(head: Uint8Array): boolean {
  const [a, b, c, d] = [head[0], head[1], head[2], head[3]];
  if (a === 0x4d && b === 0x5a) return true; // MZ: PE
  if (a === 0x7f && b === 0x45 && c === 0x4c && d === 0x46) return true; // ELF
  if (a === 0x23 && b === 0x21) return true; // #! script
  if ((a === 0xfe && b === 0xed && c === 0xfa && (d === 0xce || d === 0xcf)) || (a === 0xce && b === 0xfa && c === 0xed && d === 0xfe) || (a === 0xcf && b === 0xfa && c === 0xed && d === 0xfe)) return true; // Mach-O
  if (a === 0xca && b === 0xfe && c === 0xba && d === 0xbe) return true; // Mach-O fat / Java class
  return false;
}

/** Can the viewer be offered this file to save? `executableBit` is the adapter's report of a mode bit. */
export function downloadRefusal(name: string, head: Uint8Array, executableBit = false): string | null {
  if (hasProgramExtension(name)) return `.${extensionOfName(name)} files are programs or scripts and cannot be saved from an artifact`;
  if (executableBit) return 'this file is marked executable and cannot be saved from an artifact';
  if (looksLikeProgram(head)) return 'this file is a program and cannot be saved from an artifact';
  return null;
}
