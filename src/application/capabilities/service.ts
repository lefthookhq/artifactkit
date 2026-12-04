/**
 * The capability service: the single server-side door every capability call goes through, whichever
 * surface carried it (the chrome over HTTP, a test, a future RPC).
 *
 * Order of checks, and why:
 *  1. Resolve the viewer's LEVEL from the owner, the grants and how they arrived. No level, no access.
 *  2. Resolve the capability by name or alias. Unknown names are not an error for `manifest` (they are
 *     simply absent), but a direct call to one is `not_found`.
 *  3. The capability must be declared (or always served), served by this kit, wired, and its minimum
 *     level and principal requirement met. Every failure here is the same `forbidden`, so a viewer
 *     cannot tell "not declared" from "not allowed", which is the contract's "indistinguishable by
 *     design".
 *  4. The module decides the per-operation rules.
 */

import type { ArtifactMeta } from '../../domain/artifact/artifact.ts';
import { asArtifactId } from '../../domain/artifact/artifact.ts';
import { describeCapability, declarationOf, listCapabilities } from '../../domain/capability/registry.ts';
import { forbidden, invalid, notFound } from '../../domain/errors.ts';
import { levelFor } from '../../domain/grant/grant.ts';
import { atLeast, narrowLevel, type Level } from '../../domain/level/level.ts';
import type { Principal } from '../../domain/principal.ts';
import { getArtifact, type Deps } from '../artifacts.ts';
import { createDbService, type DbService } from '../db.ts';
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

export function createCapabilityService(deps: Deps, options: CapabilityServiceOptions = {}): CapabilityService {
  const docs = deps.caps?.docs;
  const db = docs ? createDbService({ docs, clock: deps.runtime, events: deps.runtime.events }) : null;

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
      const { meta } = await getArtifact(deps, id);
      const grants = (await deps.caps?.grants?.list(id)) ?? [];
      const found = levelFor({ owner: meta.owner, principal, viaLink, grants });
      if (found === null) throw forbidden('You do not have access to this artifact', { id });
      return {
        deps,
        artifactId: id,
        meta: meta as ArtifactMeta,
        principal,
        level: narrowLevel(found, asLevel),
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
      if (cap === 'storage') {
        if (!deps.state || !ctx.principal) throw forbidden('Capability not available');
        return storageModule.call({ ...ctx, config: {}, db }, op, args);
      }
      const descriptor = describeCapability(cap);
      if (!descriptor) throw notFound(`No such capability "${cap}"`, { cap });
      if (descriptor.chromeOnly) throw invalid(`${descriptor.name} runs in the viewer chrome; there is no server call for it`);
      if (!available(ctx, descriptor.name)) throw forbidden('Capability not available');
      const module = modules.get(descriptor.name);
      if (!module) throw forbidden('Capability not available');
      const context: CapabilityContext = { ...ctx, config: ctx.declared[descriptor.name] ?? {}, db };
      return module.call(context, op, args);
    },
  };
}
