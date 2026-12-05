import { asArtifactId } from '../domain/artifact/artifact.ts';
import { conflict, forbidden, notFound } from '../domain/errors.ts';
import { DEFAULT_ACCESS, normaliseAccess, readAccess, type AccessSettings } from '../domain/access.ts';
import { invalid } from '../domain/errors.ts';
import type { Deps } from './artifacts.ts';

/**
 * Can this deployment tell visitors apart? A link role above `viewer` only means something when it can
 * (an anonymous or unverified visitor holds `view` whatever the link says, ADR 0006 section 3). True when a
 * `PrincipalDirectory` is wired, or the host says so with `Deps.verifiesVisitors` (a host that verifies
 * email by its own means and passes `AccessIdentity` to the use cases).
 */
export const canIdentifyVisitors = (deps: Deps): boolean => deps.caps?.directory !== undefined || deps.verifiesVisitors === true;

export interface AccessSettingsView { settings: AccessSettings; rev: number | null; canIdentifyVisitors: boolean }

export async function getAccessSettings(deps: Deps, id: string, owner: string): Promise<AccessSettingsView> {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== owner) throw forbidden('Only the owner may manage access');
  const stored = await deps.access?.get(meta.id);
  // Fail closed on read: a role this build does not know shows (and is served) as `viewer`.
  return { settings: stored ? readAccess(stored.settings) : DEFAULT_ACCESS, rev: stored ? stored.rev : null, canIdentifyVisitors: canIdentifyVisitors(deps) };
}
export async function setAccessSettings(deps: Deps, input: { id: string; owner: string; settings: unknown; expectRev: number | null }) {
  await getAccessSettings(deps, input.id, input.owner);
  if (!deps.access) throw forbidden('This deployment has no access settings store');
  const settings = normaliseAccess(input.settings);
  if (settings.linkRole !== null && settings.linkRole !== 'viewer' && !canIdentifyVisitors(deps)) {
    throw invalid(`This deployment cannot identify visitors, so a link set to ${settings.linkRole} would still give everyone view-only access. ` +
      'Choose viewer, or restrict the link to named emails (linkRole null), or wire a PrincipalDirectory (or Deps.verifiesVisitors) first.');
  }
  if (!await deps.access.put(asArtifactId(input.id), settings, input.expectRev)) throw conflict('Access settings changed; reload before saving');
  return deps.access.get(asArtifactId(input.id));
}
