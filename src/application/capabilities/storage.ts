/**
 * `storage`: the older `window.storage` surface, now one capability on the same channel (ADR 0007 §1).
 * It is built in rather than declared, so a page written for `artifactkit.storage` keeps working
 * without a manifest. It needs a principal because personal state belongs to someone. Personal state is open
 * to any principal who can use storage; writing or deleting SHARED state needs `admin` (the editor role).
 */

import { forbidden, invalid } from '../../domain/errors.ts';
import { atLeast } from '../../domain/level/level.ts';
import { scopeId, type StateScope } from '../../domain/state/state.ts';
import { createStateService } from '../state.ts';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import { argString, type CapabilityModule } from './types.ts';

export const storageModule: CapabilityModule = {
  name: 'storage',
  async call(ctx, op, args) {
    const state = ctx.deps.state;
    if (!state) throw invalid('This deployment has no artifact state store');
    const principal = ctx.principal;
    if (!principal) throw invalid('Artifact state needs a signed-in viewer');
    const service = createStateService({ state, clock: ctx.deps.runtime, events: ctx.deps.runtime.events });
    const scope: StateScope = args.shared === true ? { kind: 'shared' } : { kind: 'personal', principal: principal.id };
    // Shared state is everyone's: ADR 0006 gives "may update shared state" to the editor role (`admin`) and
    // above, and `docs/collaboration.md` says hosts must require editor access for shared mutations. This
    // module is the one place that holds the rule, so the HTTP door, the legacy `artifactkit.storage` channel
    // and a direct service call cannot disagree. `ctx.level` is already narrowed by `as_level`.
    const mutatesShared = scope.kind === 'shared' && (op === 'set' || op === 'delete');
    if (mutatesShared && !atLeast(ctx.level, 'admin')) {
      throw forbidden('Only editors can change shared state', { op });
    }
    const base = { artifactId: ctx.artifactId as ArtifactId, scope, principal: principal.id, artifactShared: Boolean(ctx.meta.shareToken) };
    switch (op) {
      case 'get': {
        const entry = await service.read({ ...base, key: argString(args, 'key') });
        return entry ? { value: entry.value, rev: entry.rev, updatedAt: entry.updatedAt } : null;
      }
      case 'set': {
        const written = await service.write({
          ...base,
          key: argString(args, 'key'),
          value: argString(args, 'value'),
          ...('expectRev' in args ? { expectRev: args.expectRev === null ? null : Number(args.expectRev) } : {}),
        });
        return { rev: written.rev };
      }
      case 'delete':
        return service.remove({ artifactId: base.artifactId, scope, principal: principal.id, key: argString(args, 'key') });
      case 'list':
        return service.list({ ...base, prefix: typeof args.prefix === 'string' ? args.prefix : '' });
      default:
        throw invalid(`storage has no operation "${op}" (${scopeId(scope)})`);
    }
  },
};
