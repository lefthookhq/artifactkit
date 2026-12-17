// Release guard: fail when company, customer or real-person identifiers (or credential-shaped strings)
// are about to ship in the published package. The data lives in identifier-policy.json; this file is
// only the engine. Run `node scripts/check-identifiers.mjs` (scans the files `npm pack` would publish),
// or `--tarball <file.tgz>` to scan a packed tarball.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const POLICY_PATH = join(ROOT, 'scripts', 'identifier-policy.json');
const CONTEXT = 20; // characters of surrounding text shown in a finding
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
// Assets that are not text; scanning bytes as UTF-8 would only produce noise.
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|wasm)$/i;

export function loadPolicy(path = POLICY_PATH) {
  const policy = JSON.parse(readFileSync(path, 'utf8'));
  assert(Array.isArray(policy.allowedEmailDomains), 'allowedEmailDomains must be a list');
  assert(Array.isArray(policy.allowedEmails), 'allowedEmails must be a list');
  const ids = new Set();
  for (const pattern of policy.patterns) {
    assert(pattern.id && pattern.regex && pattern.reason, `Pattern needs id, regex and reason: ${JSON.stringify(pattern)}`);
    assert(!ids.has(pattern.id), `Duplicate pattern id ${pattern.id}`);
    ids.add(pattern.id);
  }
  for (const rule of [...policy.allow, ...policy.allowedEmails]) {
    assert(rule.reason?.trim(), `Every exception needs a one-line reason: ${JSON.stringify(rule)}`);
    assert(Array.isArray(rule.files) && rule.files.length, `Every exception names its files: ${JSON.stringify(rule)}`);
  }
  for (const rule of policy.allow) assert(ids.has(rule.pattern), `Exception for unknown pattern ${rule.pattern}`);
  return policy;
}

const globToRegExp = (glob) => new RegExp('^' + glob.split('**').map((part) =>
  part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*') + '$');
const fileMatches = (rule, path) => rule.files.some((glob) => globToRegExp(glob).test(path));

// An exception excuses a hit only when its `match` regex matches a span of the file that contains the whole
// hit, so a nearby denied occurrence is never covered by an allowed one.
const excused = (rule, text, start, end) => {
  if (!rule.match) return true;
  for (const span of text.matchAll(new RegExp(rule.match, 'g'))) {
    if (span.index <= start && span.index + span[0].length >= end) return true;
    if (span[0].length === 0) break;
  }
  return false;
};

export function scanText(path, text, policy) {
  const findings = [];
  const report = (id, found, index, reason) => {
    const line = text.slice(0, index).split('\n').length;
    // Credential-shaped hits are never echoed: CI logs would keep a copy after the file is fixed.
    if (id.startsWith('secret-')) { findings.push({ path, line, id, found: `[redacted, ${found.length} characters]`, context: '[redacted]', reason }); return; }
    const context = text.slice(Math.max(0, index - CONTEXT), index + found.length + CONTEXT);
    findings.push({ path, line, id, found, context: context.replace(/\s+/g, ' '), reason });
  };
  for (const pattern of policy.patterns) {
    for (const hit of text.matchAll(new RegExp(pattern.regex, `${pattern.flags ?? ''}g`.replace(/g+/, 'g')))) {
      const end = hit.index + hit[0].length;
      const allowed = policy.allow.some((rule) => rule.pattern === pattern.id && fileMatches(rule, path)
        && excused(rule, text, hit.index, end));
      if (!allowed) report(pattern.id, hit[0], hit.index, pattern.reason);
    }
  }
  for (const hit of text.matchAll(EMAIL)) {
    const email = hit[0].toLowerCase();
    const domain = email.split('@')[1];
    const allowedDomain = policy.allowedEmailDomains.some((d) => domain === d || domain.endsWith(`.${d}`));
    const allowedEmail = policy.allowedEmails.some((rule) => rule.email.toLowerCase() === email && fileMatches(rule, path));
    if (!allowedDomain && !allowedEmail) report('email', hit[0], hit.index, 'Email address outside the allowed example domains');
  }
  return findings;
}

export function scanFiles(root, paths, policy) {
  return paths.filter((path) => !BINARY.test(path))
    .flatMap((path) => scanText(path, readFileSync(join(root, path), 'utf8'), policy));
}

// The exact file list npm would publish (package.json `files` plus always-included files).
export function packedPaths(root = ROOT, env = process.env) {
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
  const [command, prefix] = env.npm_execpath ? [process.execPath, [env.npm_execpath]] : ['npm', []];
  const out = execFileSync(command, [...prefix, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  // Some npm versions run the prepare lifecycle during a dry run and print its output first, and the JSON
  // is an array on npm 10 but an object keyed by package name on npm 12.
  const parsed = JSON.parse(out.slice(out.search(/^[[{]$/m)));
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert(entry?.files?.length, 'npm pack --dry-run listed no files');
  return entry.files.map(({ path }) => path).sort();
}

export function scanTarball(tarball, policy) {
  const scratch = mkdtempSync(join(tmpdir(), 'artifactkit-identifiers-'));
  try {
    execFileSync('tar', ['-xzf', resolve(tarball), '-C', scratch]);
    const root = join(scratch, 'package');
    const listing = execFileSync('tar', ['-tzf', resolve(tarball)], { encoding: 'utf8' }).split('\n')
      .filter((line) => line.startsWith('package/') && !line.endsWith('/')).map((line) => line.slice('package/'.length));
    return { count: listing.length, findings: scanFiles(root, listing, policy) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function formatFindings(findings) {
  return findings.map((f) => `  ${f.path}:${f.line}  [${f.id}]  "${f.found}"  …${f.context}…\n      ${f.reason}`).join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const policy = loadPolicy();
  const tarIndex = process.argv.indexOf('--tarball');
  let count; let findings;
  if (tarIndex !== -1) ({ count, findings } = scanTarball(process.argv[tarIndex + 1], policy));
  else { const paths = packedPaths(); count = paths.length; findings = scanFiles(ROOT, paths, policy); }
  if (findings.length) {
    console.error(`Identifier guard failed: ${findings.length} finding(s) in the published package.\n${formatFindings(findings)}\n` +
      'Remove the text, or add a narrow, justified exception to scripts/identifier-policy.json.');
    process.exit(1);
  }
  console.log(`Identifier guard passed: ${count} published files, no unlisted identifiers or credentials.`);
}
