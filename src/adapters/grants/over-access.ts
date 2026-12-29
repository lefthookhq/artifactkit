/**
 * `GrantStore` as a read model over the collaboration `AccessSettings` document (ADR 0006 section 5).
 *
 * One stored document per artifact stays the source of truth for the subjects it can express: the share
 * link and named emails. This store lists the grants those settings imply (the link first, then one per
 * email, in the settings' order) and REFUSES to write them: a caller changes them with
 * `setAccessSettings(settings, expectRev)`, which carries the revision check, so there is no second write
 * path and no dual-write drift.
 *
 * Principal-id subjects are the one thing settings cannot say (ADR 0006 section 4). They pass through to
 * the optional `inner` store (memory, filesystem or the native `artifact_grant` table), so a deployment
 * keeps its per-person `admin` and `interact` grants. Without `inner`, they are refused too.
 */

import { effectiveRole, isGrantActive, levelOfRole, readAccess, type EditMode } from '../../domain/access.ts';
import { unsupported } from '../../domain/errors.ts';
import { subjectKey, type Grant, type GrantSubject } from '../../domain/grant/grant.ts';
import type { AccessStore, GrantStore } from '../../ports/index.ts';
import { asArtifactId } from '../../domain/artifact/artifact.ts';

/** The settings carry no timestamps or author, so a projected grant says so instead of inventing them. */
const PROJECTED_AT = '1970-01-01T00:00:00.000Z';
const PROJECTED_BY = 'access-settings';

const REFUSAL =
  'Link and email grants are projected from the artifact\'s access settings; change them with setAccessSettings (ADR 0006)';

export function grantStoreOverAccess(access: AccessStore, inner?: GrantStore, clock: () => Date = () => new Date(), options: { readonly defaultEditMode?: EditMode } = {}): GrantStore {
  const principalGrants = async (artifactId: string): Promise<Grant[]> =>
    inner ? (await inner.list(artifactId)).filter((g) => g.subject.kind === 'principal') : [];

  // The email grants this store lists live in the access settings, so removing a person sweeps those too: a host may
  // wire this store without `deps.access`. If either half cannot be swept, the store must not claim it was. When
  // `erasePerson` has already swept the same access store, the second sweep finds nothing and counts nothing.
  const person: Pick<GrantStore, 'removePerson'> = access.removePerson && (!inner || inner.removePerson)
    ? { removePerson: async (email) => (await access.removePerson!(email)) + (inner ? await inner.removePerson!(email) : 0) }
    : {};

  return {
    ...person,
    capabilities: { consistentListings: inner ? inner.capabilities.consistentListings : true },

    async list(artifactId) {
      const stored = await access.get(asArtifactId(artifactId));
      const projected: Grant[] = [];
      if (stored) {
        const settings = readAccess(stored.settings);
        if (settings.linkRole !== null) {
          projected.push({ artifactId, subject: { kind: 'link' }, level: levelOfRole(settings.linkRole), createdAt: PROJECTED_AT, createdBy: PROJECTED_BY });
        }
        const now = clock();
        for (const g of settings.grants) {
          // A lapsed grant is not access: leave it out of "who can read this" the way a removed one is.
          if (!isGrantActive(g, now)) continue;
          projected.push({ artifactId, subject: { kind: 'email', email: g.email }, level: levelOfRole(effectiveRole(g, options.defaultEditMode)), createdAt: PROJECTED_AT, createdBy: PROJECTED_BY });
        }
      }
      return [...projected, ...(await principalGrants(artifactId)).sort((a, b) => subjectKey(a.subject).localeCompare(subjectKey(b.subject)))];
    },

    async put(grant: Grant) {
      if (grant.subject.kind !== 'principal') throw unsupported(REFUSAL);
      if (!inner) throw unsupported('This deployment has no store for per-person grants');
      await inner.put(grant);
    },

    async remove(artifactId: string, subject: GrantSubject) {
      if (subject.kind !== 'principal') throw unsupported(REFUSAL);
      return inner ? inner.remove(artifactId, subject) : false;
    },

    async removeArtifact(artifactId) {
      // The settings row belongs to the access store (it cascades with the artifact where it can); only
      // the per-person rows are ours to drop.
      return inner ? inner.removeArtifact(artifactId) : 0;
    },
  };
}
