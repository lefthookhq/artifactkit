/** Shared by the suggestion suites: one shared artifact, an owner, and people who hold different grants on it. */

import { publishArtifact, shareArtifact, type Deps } from '../src/application/artifacts.ts';
import { setAccessSettings } from '../src/application/access.ts';
import type { ArtifactPolicy, PolicyPrincipal } from '../src/application/policy.ts';
import type { SuggestionIdentity, SuggestionOptions } from '../src/application/suggestions.ts';
import { DEFAULT_ACCESS, type AccessGrant } from '../src/domain/access.ts';
import type { ArtifactEvent } from '../src/domain/artifact/artifact.ts';
import { resolveKeyAnchor } from '../src/domain/anchor/keys.ts';
import { frozenClock, memoryHarness } from './helpers.ts';

export const DOC = `<!doctype html><html><head><title>Plan</title></head><body>
<h1 data-artifact-key="title">Launch plan</h1>
<p data-artifact-key="date">We launch in <b>March</b> with five partners.</p>
<p data-artifact-key="price">The price is ten dollars &amp; tax.</p>
</body></html>`;

export const owner: PolicyPrincipal = { id: 'alex', label: 'Alex' };
export const guestEditor: PolicyPrincipal = { id: 'guest-1', label: 'Gail' };
export const directGuest: PolicyPrincipal = { id: 'guest-2', label: 'Dee' };
export const commenter: PolicyPrincipal = { id: 'guest-3', label: 'Cam' };
export const viewer: PolicyPrincipal = { id: 'guest-4', label: 'Vic' };
export const linkHolder: PolicyPrincipal = { id: 'guest-5', label: 'Lin' };
export const staffEditor: PolicyPrincipal = { id: 'staff-1', label: 'Sam' };
export const directStaff: PolicyPrincipal = { id: 'staff-2', label: 'Dana' };
export const stranger: PolicyPrincipal = { id: 'nobody' };

const people: Record<string, SuggestionIdentity> = {
  'guest-1': { kind: 'guest', verifiedEmail: 'Gail@example.com' },
  'guest-2': { kind: 'guest', verifiedEmail: 'dee@example.com' },
  'guest-3': { kind: 'guest', verifiedEmail: 'cam@example.com' },
  'guest-4': { kind: 'guest', verifiedEmail: 'vic@example.com' },
  'guest-5': { kind: 'guest', verifiedEmail: 'lin@example.com' },
  'staff-1': { kind: 'staff', verifiedEmail: 'sam@example.com' },
  'staff-2': { kind: 'staff', verifiedEmail: 'dana@example.com' },
};
export const identify: NonNullable<SuggestionOptions['identify']> = ({ principal }) => people[principal.id] ?? null;

export const GRANTS: AccessGrant[] = [
  { email: 'gail@example.com', role: 'editor' },
  { email: 'dee@example.com', role: 'editor', editMode: 'direct' },
  { email: 'cam@example.com', role: 'commenter' },
  { email: 'vic@example.com', role: 'viewer' },
  { email: 'sam@example.com', role: 'editor' },
  { email: 'dana@example.com', role: 'editor', editMode: 'direct' },
];

export interface SuggestionWorld {
  deps: Deps;
  id: string;
  clock: ReturnType<typeof frozenClock>;
  seen: ArtifactEvent[];
}

export async function suggestionWorld(options: {
  suggestions?: SuggestionOptions | null; policy?: ArtifactPolicy; html?: string; linkRole?: 'viewer' | 'editor'; base?: Deps; extra?: Partial<Deps>;
} = {}): Promise<SuggestionWorld> {
  const harness = await memoryHarness();
  const base = options.base ?? harness.deps;
  const clock = frozenClock();
  const seen: ArtifactEvent[] = [];
  const deps: Deps = {
    ...base,
    verifiesVisitors: true,
    ...(options.suggestions === null ? {} : { suggestions: options.suggestions ?? { identify } }),
    ...(options.policy ? { policy: options.policy } : {}),
    ...options.extra,
    runtime: { ...base.runtime, now: clock.now, events: { publish: async (events) => { seen.push(...events); } } },
  };
  const { meta } = await publishArtifact(deps, { title: 'Plan', html: options.html ?? DOC, owner: owner.id });
  await shareArtifact(deps, { id: meta.id, by: owner.id });
  if (deps.access) {
    await setAccessSettings(deps, { id: meta.id, owner: owner.id, expectRev: null, settings: { ...DEFAULT_ACCESS, linkRole: options.linkRole ?? 'viewer', grants: GRANTS } });
  }
  seen.length = 0;
  return { deps, id: meta.id, clock, seen };
}

export const EDIT = { oldStr: 'ten dollars', newStr: 'twelve dollars' };

/** The id the element picker gives the block with this `data-artifact-key`. */
export const anchorOf = (html: string, key: string): string => resolveKeyAnchor(html, key)!.anchorId;
