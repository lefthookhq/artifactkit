import { asArtifactId } from '../domain/artifact/artifact.ts';
import { conflict, forbidden, notFound } from '../domain/errors.ts';
import { DEFAULT_ACCESS, normaliseAccess } from '../domain/access.ts';
import type { Deps } from './artifacts.ts';
export async function getAccessSettings(deps: Deps, id: string, owner: string) {
  const meta = await deps.store.get(asArtifactId(id));
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== owner) throw forbidden('Only the owner may manage access');
  return await deps.access?.get(meta.id) ?? { settings: DEFAULT_ACCESS, rev: null };
}
export async function setAccessSettings(deps: Deps, input: { id: string; owner: string; settings: unknown; expectRev: number | null }) {
  await getAccessSettings(deps, input.id, input.owner);
  if (!deps.access) throw forbidden('This deployment has no access settings store');
  const settings = normaliseAccess(input.settings);
  if (!await deps.access.put(asArtifactId(input.id), settings, input.expectRev)) throw conflict('Access settings changed; reload before saving');
  return deps.access.get(asArtifactId(input.id));
}
