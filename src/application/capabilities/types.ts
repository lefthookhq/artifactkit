/**
 * The shape of a server-side capability module (ADR 0007). One module per capability, each in its own
 * file, so another agent can add `assets` or `files` by writing a file and registering it, without
 * touching the others.
 *
 * A module receives a context the service already authorised: the capability is declared (or always
 * served), the viewer's level meets its minimum, and a principal exists where one is required. What a
 * module still owns is the per-operation rule (a writer-only op, a rule on a path).
 */

import type { Deps } from '../artifacts.ts';
import type { ArtifactMeta } from '../../domain/artifact/artifact.ts';
import type { DeclaredCapabilities } from '../../domain/capability/registry.ts';
import type { Level } from '../../domain/level/level.ts';
import type { Principal } from '../../domain/principal.ts';
import type { DbService } from '../db.ts';

export interface ViewerContext {
  readonly deps: Deps;
  readonly artifactId: string;
  readonly meta: ArtifactMeta;
  /** Null for an anonymous share-link visitor. */
  readonly principal: Principal | null;
  readonly level: Level;
  /**
   * The `comment` permission (ADR 0006): orthogonal to the level, so a commenter holds `view` and may
   * still add to the conversation. True for the owner and every role from commenter up; a plain viewer
   * only when the artifact's `verifiedEmailComments` is on and the reader's email is verified.
   */
  readonly comment: boolean;
  readonly viaLink: boolean;
  readonly declared: DeclaredCapabilities;
}

export interface CapabilityContext extends ViewerContext {
  /** The declared config for this capability (`{}` when it is served without a declaration). */
  readonly config: Record<string, unknown>;
  readonly db: DbService | null;
}

export interface CapabilityModule {
  readonly name: string;
  call(ctx: CapabilityContext, op: string, args: Record<string, unknown>): Promise<unknown>;
}

export const argString = (args: Record<string, unknown>, key: string): string => {
  const value = args[key];
  if (typeof value !== 'string') throw Object.assign(new Error(`${key} is required`), { code: 'invalid' });
  return value;
};
