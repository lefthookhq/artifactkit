/**
 * `artifact` (alias `self`): the page republishes itself.
 *
 * `publish(html)` is `updateArtifact` with the version the view loaded, so two open views editing
 * the same page cannot silently overwrite each other: the stale one gets `conflict` carrying the live
 * version, and the activity event from the winner is what makes every other open view reload.
 * Writer-only: the service already refused anyone below `admin`, and `authorised` tells the aggregate
 * the level check happened (an `admin` grant is not the owner).
 *
 * Not served: `edit` (structural DOM ops) and `sync`, and multi-file publish. They answer
 * `capability_removed`, which is the contract's own word for "this runtime lacks that method".
 */

import { forbidden, invalid, unsupported } from '../../domain/errors.ts';
import { atLeast } from '../../domain/level/level.ts';
import { updateArtifact } from '../artifacts.ts';
import type { CapabilityModule } from './types.ts';

export const artifactModule: CapabilityModule = {
  name: 'artifact',
  async call(ctx, op, args) {
    switch (op) {
      case 'publish': {
        // The service already refused anyone below `admin`; re-asserted here because `authorised: true` below tells the
        // aggregate this check happened, and a rule that lives in one place is one refactor from not holding.
        if (!atLeast(ctx.level, 'admin')) throw forbidden('Capability not available');
        if (typeof args.html !== 'string') {
          throw invalid('publish(html) takes one HTML string; multi-file publish is not served by this kit version');
        }
        if (typeof args.loadedVersion !== 'number' || !Number.isInteger(args.loadedVersion)) {
          throw invalid('The viewer chrome must say which version this page loaded (loadedVersion)');
        }
        const principal = ctx.principal;
        if (!principal) throw invalid('Publishing needs a signed-in writer');
        const meta = await updateArtifact(ctx.deps, {
          id: ctx.artifactId,
          by: principal.id,
          expectedVersion: args.loadedVersion,
          html: args.html,
          authorised: true,
        });
        return { version: String(meta.version) };
      }
      case 'edit':
      case 'sync':
        throw unsupported(`artifact.${op} is not served by this kit version; use publish(html)`);
      default:
        throw invalid(`artifact has no operation "${op}"`);
    }
  },
};
