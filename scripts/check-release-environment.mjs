import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPOSITORY } from './release-policy.mjs';

export function validateEnvironment(environment, policies) {
  assert.equal(environment.can_admins_bypass, false, 'Administrator bypass of release approval must be disabled');
  const review = environment.protection_rules?.find((rule) => rule.type === 'required_reviewers');
  assert(review, 'npm-release needs a required reviewer; environment naming alone is not protection');
  assert.equal(review.prevent_self_review, false, 'Sean must be able to approve his own dispatch');
  assert.deepEqual(review.reviewers?.map(({ type, reviewer }) => ({ type, login: reviewer.login })),
    [{ type: 'User', login: 'seanspeaks' }], 'Sean must be the sole configured release reviewer');
  assert.equal(environment.deployment_branch_policy?.custom_branch_policies, true, 'Use explicit deployment branches');
  assert.deepEqual(policies.branch_policies?.map(({ name, type }) => `${type}:${name}`).sort(),
    ['branch:main', 'branch:next'], 'Only main and next may deploy; no wildcard branches or tags');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const get = (path) => JSON.parse(execFileSync('gh', ['api', `repos/${REPOSITORY}/${path}`], { encoding: 'utf8' }));
  validateEnvironment(get('environments/npm-release'), get('environments/npm-release/deployment-branch-policies'));
  console.log('Verified required seanspeaks approval, self-review allowed, and main/next deployment restrictions.');
}
