/**
 * Grants: who besides the owner may use an artifact, and at what level.
 *
 * Pure. The store is `GrantStore`; this file decides what a set of grants means for one visitor.
 *
 * Rules worth stating because they are where this goes wrong:
 *  - the owner is `owner`; nothing else is. A grant of `owner` is refused at the door.
 *  - a share link alone gives `view`. An anonymous visitor (no principal) never rises above it, even
 *    if the owner raised the link: writes need someone to attribute them to.
 *  - an artifact nobody granted anything to, and that is not reached by a link, has exactly one
 *    reader. That is today's single-owner deployment, and it must not change.
 */

import { invalid } from '../errors.ts';
import { isLevel, maxLevel, levelRank, type Level } from '../level/level.ts';
import type { Principal } from '../principal.ts';

export type GrantSubject =
  | { readonly kind: 'principal'; readonly id: string }
  | { readonly kind: 'email'; readonly email: string }
  | { readonly kind: 'link' };

export interface Grant {
  readonly artifactId: string;
  readonly subject: GrantSubject;
  readonly level: Level;
  readonly createdAt: string;
  readonly createdBy: string;
}

/** One string per subject, so adapters key on it without knowing the union. */
export function subjectKey(subject: GrantSubject): string {
  switch (subject.kind) {
    case 'principal':
      return `principal:${subject.id}`;
    case 'email':
      return `email:${subject.email.trim().toLowerCase()}`;
    case 'link':
      return 'link';
  }
}

export function assertGrant(grant: Grant): Grant {
  if (!isLevel(grant.level) || grant.level === 'owner') {
    throw invalid('A grant is view, interact or admin; only the artifact itself is owner', { level: grant.level });
  }
  if (grant.subject.kind === 'principal' && grant.subject.id.trim() === '') throw invalid('A principal grant needs an id');
  if (grant.subject.kind === 'email' && !/^[^@\s]+@[^@\s]+$/.test(grant.subject.email)) {
    throw invalid('An email grant needs an address', { email: grant.subject.email });
  }
  return grant;
}

export interface LevelInput {
  readonly owner: string;
  readonly principal: Principal | null;
  /** The visitor arrived by this artifact's share link. */
  readonly viaLink: boolean;
  readonly grants: readonly Grant[];
}

/** The viewer's level, or null when they have no access at all. */
export function levelFor(input: LevelInput): Level | null {
  const { principal } = input;
  if (principal && principal.id === input.owner) return 'owner';

  const held: Level[] = [];
  for (const grant of input.grants) {
    const s = grant.subject;
    if (s.kind === 'principal' && principal?.id === s.id) held.push(grant.level);
    else if (s.kind === 'email' && principal?.email && principal.email.toLowerCase() === s.email.toLowerCase()) held.push(grant.level);
    else if (s.kind === 'link' && input.viaLink) held.push(principal === null ? capAtView(grant.level) : grant.level);
  }
  if (input.viaLink && !input.grants.some((g) => g.subject.kind === 'link')) held.push('view');
  return maxLevel(held);
}

const capAtView = (level: Level): Level => (levelRank(level) > levelRank('view') ? 'view' : level);
