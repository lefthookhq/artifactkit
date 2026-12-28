/**
 * The capability service: the single server-side door every capability call goes through, whichever
 * surface carried it (the chrome over HTTP, a test, a future RPC).
 *
 * Order of checks, and why:
 *  1. Resolve the viewer's LEVEL and `comment` permission. An artifact with collaboration access settings
 *     is judged by them alone for the link and named emails (ADR 0006, one source of truth), plus any
 *     per-person grants; one without is judged by the owner, the grants and how they arrived (ADR 0007).
 *     No level, no access.
 *  2. Resolve the capability by name or alias. Unknown names are not an error for `manifest` (they are
 *     simply absent), but a direct call to one is `not_found`.
 *  3. The capability must be declared (or always served), served by this kit, wired, and its minimum
 *     level and principal requirement met. Every failure here is the same `forbidden`, so a viewer
 *     cannot tell "not declared" from "not allowed", which is the contract's "indistinguishable by
 *     design".
 *  4. The module decides the per-operation rules.
 */

import { asArtifactId } from '../../domain/artifact/artifact.ts';
import { describeCapability, declarationOf, listCapabilities } from '../../domain/capability/registry.ts';
import { forbidden, invalid, notFound } from '../../domain/errors.ts';
import { levelFor as levelFromAccess, readAccess } from '../../domain/access.ts';
import { levelFor as levelFromGrants } from '../../domain/grant/grant.ts';
import { atLeast, levelRank, maxLevel, narrowLevel, type Level } from '../../domain/level/level.ts';
import type { Principal } from '../../domain/principal.ts';
import { getArtifactMeta, type Deps } from '../artifacts.ts';
import { createDbService, type DbService } from '../db.ts';
import { assertWritesOpen, type WriteOp } from '../write-gate.ts';
import { artifactModule } from './artifact.ts';
import { commentsModule } from './comments.ts';
import { dbModule } from './db.ts';
import { createPermissionsModule, type PermissionsOptions } from './permissions.ts';
import { storageModule } from './storage.ts';
import { createTier3Modules, type Tier3Options } from './tier3.ts';
import type { CapabilityContext, CapabilityModule, ViewerContext } from './types.ts';
import { userModule } from './user.ts';

export interface ManifestEntry {
  readonly name: string;
  /** Answered by the chrome with no server call. */
  readonly chromeOnly: boolean;
  /** The declared config, so the chrome can honour options like `composer_only`. */
  readonly config: Record<string, unknown>;
}

export interface CapabilityService {
  /** The viewer for one request. Throws `forbidden` when they have no access to the artifact. */
  context(input: {
    artifactId: string;
    principal: Principal | null;
    viaLink?: boolean;
    /** Narrow, never raise (agents testing what a lower level sees). */
    asLevel?: Level;
  }): Promise<ViewerContext>;
  manifest(ctx: ViewerContext): ManifestEntry[];
  call(ctx: ViewerContext, cap: string, op: string, args?: Record<string, unknown>): Promise<unknown>;
  /** The db service, or null when no DocStore is wired. */
  readonly db: DbService | null;
}

export interface CapabilityServiceOptions extends PermissionsOptions, Tier3Options {
  /** Extra modules, keyed by capability name: how `assets`, `files`, `room` and the rest plug in. */
  readonly modules?: readonly CapabilityModule[];
}

/** The gate operation a capability call is, or `undefined` for a read or an ephemeral call. */
function writeOpOfCapability(cap: string, op: string): WriteOp | undefined {
  switch (cap) {
    case 'storage':
      return op === 'set' || op === 'delete' ? 'state_write' : undefined;
    case 'db':
      return op === 'set' || op === 'update' || op === 'delete' || op === 'acquire' ? 'data_write' : undefined;
    case 'artifact':
    case 'self':
      return op === 'publish' ? 'update' : undefined;
    case 'assets':
      return op === 'upload' || op === 'delete' ? 'asset_write' : undefined;
    case 'comments':
      return op === 'create' || op === 'reply' || op === 'resolve' ? 'comment_write' : undefined;
    default:
      return undefined;
  }
}

export function createCapabilityService(deps: Deps, options: CapabilityServiceOptions = {}): CapabilityService {
  const docs = deps.caps?.docs;
  const db = docs ? createDbService({ docs, clock: deps.runtime, events: deps.runtime.events, ...(deps.runtime.lock ? { lock: deps.runtime.lock } : {}) }) : null;

  const modules = new Map<string, CapabilityModule>();
  for (const m of [userModule, dbModule, artifactModule, commentsModule, createPermissionsModule(options), storageModule, ...createTier3Modules(deps, options), ...(options.modules ?? [])]) {
    modules.set(m.name, m);
  }

  /** Is this capability usable by this viewer on this artifact? */
  const available = (ctx: ViewerContext, name: string): boolean => {
    const descriptor = describeCapability(name);
    if (!descriptor || descriptor.status !== 'served') return false;
    if (ctx.declared[descriptor.name] === undefined && !descriptor.alwaysServed) return false;
    if (!atLeast(ctx.level, descriptor.minLevel)) return false;
    if (descriptor.requiresPrincipal && ctx.principal === null) return false;
    if (descriptor.requiresMember && ctx.principal?.guest !== false) return false;
    if (descriptor.name === 'db' && db === null) return false;
    if (!descriptor.chromeOnly && !modules.has(descriptor.name)) return false;
    return true;
  };

  return {
    db,

    async context({ artifactId, principal, viaLink = false, asLevel }) {
      const id = asArtifactId(artifactId);
      const meta = await getArtifactMeta(deps, id);
      const grants = (await deps.caps?.grants?.list(id)) ?? [];
      const stored = await deps.access?.get(id);

      let found: Level | null;
      let comment: boolean;
      if (stored) {
        // Settings are the source of truth for the link and named emails. A principal-id grant is the one
        // thing they cannot express, so it still counts, and a principal is identified by definition.
        const decision = levelFromAccess({
          owner: meta.owner,
          validLink: viaLink,
          identity: { ...(principal ? { id: principal.id } : {}), ...(principal?.email ? { verifiedEmail: principal.email } : {}) },
          settings: readAccess(stored.settings),
          now: deps.runtime.now(),
          ...(deps.suggestions ? { defaultEditMode: 'suggest' as const } : {}),
        });
        const personal = levelFromGrants({ owner: meta.owner, principal, viaLink: false, grants: grants.filter((g) => g.subject.kind === 'principal') });
        found = maxLevel([decision.level, personal].filter((l): l is Level => l !== null));
        comment = decision.comment || personal !== null;
      } else {
        found = levelFromGrants({ owner: meta.owner, principal, viaLink, grants });
        // No settings, no collaboration policy: anyone signed in who may view could always comment.
        comment = found !== null && principal !== null;
      }
      if (found === null) throw forbidden('You do not have access to this artifact', { id });
      const level = narrowLevel(found, asLevel);
      // `as_level` only narrows. A narrowed reader below `interact` is the plainest reader of that level, so it
      // loses `comment` (a tester sees the least a person at that level can do); it never gains one.
      const narrowed = levelRank(level) < levelRank(found);
      return {
        deps,
        artifactId: id,
        meta,
        principal,
        level,
        comment: comment && (!narrowed || atLeast(level, 'interact')),
        viaLink,
        declared: declarationOf(meta).capabilities,
      };
    },

    manifest(ctx) {
      const out: ManifestEntry[] = [];
      for (const d of listCapabilities()) {
        if (!available(ctx, d.name)) continue;
        out.push({ name: d.name, chromeOnly: d.chromeOnly, config: ctx.declared[d.name] ?? {} });
      }
      // The legacy storage alias is built in, not declared, and needs someone to own personal state.
      if (deps.state && ctx.principal) out.push({ name: 'storage', chromeOnly: false, config: {} });
      return out;
    },

    async call(ctx, cap, op, args = {}) {
      // The caller has been resolved and the capability checked as available before the gate speaks, so a visitor
      // the page would refuse anyway learns nothing about the pause.
      const gated = async () => {
        const writeOp = writeOpOfCapability(cap, op);
        // Every gated operation refuses an anonymous caller (and a viewer who may not comment or upload) in its own
        // module. Those refusals come first, so an anonymous visitor cannot use the gate to learn the pause state.
        const mayAttempt = ctx.principal !== null &&
          (writeOp !== 'comment_write' || ctx.comment) && (writeOp !== 'asset_write' || atLeast(ctx.level, 'admin'));
        if (mayAttempt && writeOp !== undefined && (writeOp !== 'comment_write' || deps.gateComments === true)) {
          await assertWritesOpen(deps, writeOp, ctx.principal?.id);
        }
      };
      if (cap === 'storage') {
        if (!deps.state || !ctx.principal) throw forbidden('Capability not available');
        await gated();
        return storageModule.call({ ...ctx, config: {}, db }, op, args);
      }
      const descriptor = describeCapability(cap);
      if (!descriptor) throw notFound(`No such capability "${cap}"`, { cap });
      if (descriptor.chromeOnly) throw invalid(`${descriptor.name} runs in the viewer chrome; there is no server call for it`);
      if (!available(ctx, descriptor.name)) throw forbidden('Capability not available');
      const module = modules.get(descriptor.name);
      if (!module) throw forbidden('Capability not available');
      await gated();
      const context: CapabilityContext = { ...ctx, config: ctx.declared[descriptor.name] ?? {}, db };
      return module.call(context, op, args);
    },
  };
}
