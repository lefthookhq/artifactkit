/**
 * Publish-time checks that depend on how THIS host is wired (ADR 0007). The domain registry knows what
 * a declaration means in general; only the application layer knows whether the deployment has an asset
 * store, which file sources it registered, and whether the person publishing may read one.
 *
 * Why at publish and not only at call time: a page that declared something the host cannot serve would
 * silently get `null` forever, and a page that named a source its publisher cannot read would be a way
 * to hand that source to its viewers. Both are refused where the publisher can still act on the words.
 */

import { forbidden, invalid, unsupported } from '../../domain/errors.ts';
import type { DeclaredCapabilities } from '../../domain/capability/registry.ts';
import type { Level } from '../../domain/level/level.ts';
import type { Deps } from '../artifacts.ts';

export async function assertDeclarationServable(
  deps: Deps,
  declared: DeclaredCapabilities | undefined,
  publisher: string,
  /** The level the publisher holds on this artifact: `owner` at creation or by the owner, `admin` when an editor republishes. */
  level: Level = 'owner',
): Promise<void> {
  if (!declared) return;

  if (declared.assets !== undefined && !deps.caps?.assets) {
    throw unsupported('This deployment has no asset store wired (deps.caps.assets), so a page cannot declare "assets" here. Remove it, or publish where it is served.');
  }

  const files = declared.files;
  if (files !== undefined) {
    const registry = deps.caps?.files;
    if (!registry) {
      throw unsupported('This deployment has no file sources registered (deps.caps.files), so a page cannot declare "files" here. Remove it, or publish where it is served.');
    }
    const name = String(files.source);
    const entry = registry.get(name);
    if (!entry) {
      throw invalid(`File source "${name}" is not registered on this host. Registered: ${registry.names().join(', ') || '(none)'}.`, { source: name });
    }
    // The publisher must be able to read what they are about to expose to their viewers. A throwing
    // authorizer counts as "no": this check fails closed.
    const allowed = await entry.authorizer
      .canRead({ source: name, principal: { id: publisher, guest: false }, level })
      .catch(() => false);
    if (!allowed) throw forbidden(`You do not have access to file source "${name}", so you cannot publish a page that reads it.`, { source: name });
  }
}
