// Policy around Changesets, not a replacement for its versioning or publishing.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PACKAGE = '@artifactkitdev/core';
export const REPOSITORY = 'lefthookhq/artifactkit';
export const REGISTRY = 'https://registry.npmjs.org';

export function validateRelease({ pkg, config, pre, pending, channel, sha, head }) {
  assert(['latest', 'next'].includes(channel), 'Channel must be latest or next');
  assert(/^[a-f0-9]{40}$/.test(sha ?? ''), 'Supply the full lowercase commit SHA');
  assert.equal(head, sha, 'Checkout differs from the requested commit');
  assert.equal(pkg.name, PACKAGE, 'Only the approved package may be released');
  assert(!pkg.private && !pkg.workspaces, 'This release policy supports one public root package');
  assert.deepEqual(pkg.publishConfig, { access: 'public', provenance: true, registry: REGISTRY },
    'Public registry, public access and provenance are mandatory; no publish overrides');
  assert.equal(pending.length, 0, 'Version queued changesets in a reviewed release PR first');
  const branch = channel === 'latest' ? 'main' : 'next';
  assert.equal(config.baseBranch, branch, 'Changesets baseBranch must match the release branch');
  assert(!config.stagedPublishing, 'This workflow publishes directly after GitHub approval');
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const preview = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-next\.(0|[1-9]\d*)$/;
  if (channel === 'latest') {
    assert(stable.test(pkg.version), 'latest requires a stable semver');
    assert(!pre, 'Exit prerelease mode and version before publishing latest');
  } else {
    assert(pre?.mode === 'pre' && pre.tag === 'next', 'next requires active Changesets next prerelease mode');
    assert(preview.test(pkg.version), 'next requires an X.Y.Z-next.N version');
  }
  return { name: pkg.name, version: pkg.version, channel, branch, sha, tag: `v${pkg.version}` };
}

export function validatePlan(document, release, packed = false) {
  assert.equal(document.version, 1, 'Unsupported Changesets publish-plan format');
  assert(Array.isArray(document.plan) && document.plan.every(Array.isArray), 'Malformed publish plan');
  const entries = document.plan.flat();
  assert.equal(entries.length, 1, 'Expected exactly one unpublished package; use recovery for existing versions');
  const entry = entries[0];
  assert.equal(entry.kind, 'publish', 'Version is already published; inspect the registry before recovery');
  assert.equal(entry.name, release.name, 'Unexpected package in publish plan');
  assert.equal(entry.version, release.version, 'Unexpected version in publish plan');
  assert.equal(entry.tag, release.channel, 'Unexpected dist-tag in publish plan');
  assert.equal(entry.access, 'public', 'Package must be public');
  if (packed) {
    assert(typeof entry.tarball?.path === 'string', 'Missing packed tarball');
    assert(/^sha256-[A-Za-z0-9+/]+={0,2}$/.test(entry.tarball.integrity), 'Missing tarball digest');
  }
  return entry;
}

export function validatePublishEnvironment(env) {
  assert.equal(env.GITHUB_ACTIONS, 'true', 'Publishing is restricted to GitHub Actions');
  assert.equal(env.GITHUB_REPOSITORY, REPOSITORY, 'Publishing from forks is disabled');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch', 'Only a manual release dispatch may publish');
  const branch = env.RELEASE_CHANNEL === 'latest' ? 'main' : 'next';
  assert.equal(env.GITHUB_REF, `refs/heads/${branch}`, 'Dispatch from the selected channel branch');
  assert.equal(env.GITHUB_SHA, env.RELEASE_SHA, 'OIDC/provenance source must be the approved commit');
  assert.equal(env.GITHUB_WORKFLOW_REF, `${REPOSITORY}/.github/workflows/publish.yml@refs/heads/${branch}`,
    'Unexpected publishing workflow identity');
  assert(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'OIDC permission is required');
  assert(!env.NPM_TOKEN && !env.NODE_AUTH_TOKEN, 'Long-lived npm credentials are forbidden');
}

export function checkRelease(root = process.cwd(), env = process.env, args = process.argv.slice(2)) {
  const json = (path) => JSON.parse(readFileSync(resolve(root, path), 'utf8'));
  const release = validateRelease({
    pkg: json('package.json'), config: json('.changeset/config.json'),
    pre: existsSync(resolve(root, '.changeset/pre.json')) ? json('.changeset/pre.json') : undefined,
    pending: readdirSync(resolve(root, '.changeset')).filter((name) => name.endsWith('.md') && name !== 'README.md'),
    channel: env.RELEASE_CHANNEL, sha: env.RELEASE_SHA,
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  });
  if (args.includes('--publish')) validatePublishEnvironment(env);
  const planIndex = args.indexOf('--plan');
  if (planIndex !== -1) validatePlan(json(args[planIndex + 1]), release);
  if (args.includes('--packed') || args.includes('--publish')) {
    const entry = validatePlan(json('release-pack/publish-plan.json'), release, true);
    const directory = resolve(root, 'release-pack');
    const tarball = resolve(directory, entry.tarball.path);
    const path = relative(directory, tarball);
    assert(path && !path.startsWith('..') && !isAbsolute(path), 'Tarball must stay inside release-pack');
    const body = readFileSync(tarball);
    assert.equal(`sha256-${createHash('sha256').update(body).digest('base64')}`, entry.tarball.integrity,
      'Packed artifact digest changed');
    release.integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`;
    const contents = JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }));
    assert.equal(contents.name, release.name, 'Packed package name differs');
    assert.equal(contents.version, release.version, 'Packed version differs');
    assert.deepEqual(contents.publishConfig, json('package.json').publishConfig, 'Packed publishing policy differs');
  }
  if (args.includes('--summary')) {
    const notes = existsSync(resolve(root, 'CHANGELOG.md')) ? readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8') : '';
    const section = notes.split(/^## /m).find((section) => section.startsWith(`${release.version}\n`));
    assert(section, 'Release version is missing from CHANGELOG.md');
    const summary = `# ${release.name}@${release.version}\n\nChannel: ${release.channel}\n\nCommit: ${release.sha}\n\nIntegrity: ${release.integrity}\n\n## ${section.trim()}\n`;
    appendFileSync(resolve(root, 'release-pack/RELEASE.md'), summary);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `version=${release.version}\ntag=${release.tag}\n`);
  }
  return release;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(checkRelease(), null, 2));
}
