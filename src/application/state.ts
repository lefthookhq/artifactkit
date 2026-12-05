/**
 * The state use cases: read, write, delete, list — with the caps and the rev rule in one place, so
 * every surface (HTTP, the bridge, the MCP tools later) enforces exactly the same limits.
 *
 * The interesting decision is what `write` does when the caller supplies `expectRev`:
 *   - omitted → last write wins, exactly like `window.storage`;
 *   - a number → compare-and-set, so two tabs editing the same document cannot silently clobber;
 *   - `null` → create only, which is how a page claims a key it intends to own.
 * A store that cannot do CAS atomically throws `unsupported`; this never pretends it did.
 */

import {
  DEFAULT_STATE_LIMITS,
  assertKey,
  assertQuota,
  assertScopeAccess,
  assertValue,
  scopeId,
  type StateEntry,
  type StateLimits,
  type StateScope,
  type StateSummary,
} from '../domain/state/state.ts';
import { conflict, notFound } from '../domain/errors.ts';
import type { ArtifactId } from '../domain/artifact/artifact.ts';
import type { Clock, EventSink, StateStore } from '../ports/index.ts';

export interface StateDeps {
  readonly state: StateStore;
  readonly clock: Clock;
  readonly limits?: StateLimits;
  /** Optional: publishes `artifact.state.changed` (never the value). */
  readonly events?: EventSink;
}

export interface WriteInput {
  readonly artifactId: ArtifactId;
  readonly scope: StateScope;
  readonly key: string;
  readonly value: string;
  /** Omitted or a number: see the note above. */
  readonly expectRev?: number | null;
  /** The person on whose behalf this write happens. */
  readonly principal: string;
  /** Whether the artifact currently has a share link; `shared` state needs one. */
  readonly artifactShared: boolean;
}

export interface ReadInput {
  readonly artifactId: ArtifactId;
  readonly scope: StateScope;
  readonly key: string;
  readonly principal: string;
  readonly artifactShared: boolean;
}

export interface ListInput extends Omit<ReadInput, 'key'> {
  readonly prefix?: string;
}

export interface StateService {
  read(input: ReadInput): Promise<StateEntry | null>;
  write(input: WriteInput): Promise<StateEntry>;
  remove(input: Omit<ReadInput, 'artifactShared'>): Promise<boolean>;
  list(input: ListInput): Promise<StateSummary[]>;
}

export function createStateService(deps: StateDeps): StateService {
  const limits = deps.limits ?? DEFAULT_STATE_LIMITS;
  const events = deps.events;

  return {
    async read({ artifactId, scope, key, principal, artifactShared }) {
      assertScopeAccess(scope, principal, artifactShared);
      assertKey(key, limits);
      return deps.state.get(artifactId, scopeId(scope), key);
    },

    async write({ artifactId, scope, key, value, expectRev, principal, artifactShared }) {
      assertScopeAccess(scope, principal, artifactShared);
      assertKey(key, limits);
      const checked = assertValue(value, limits);

      const id = scopeId(scope);
      const existing = await deps.state.get(artifactId, id, key);
      // A rewrite replaces its own bytes; only the growth counts against the artifact budget.
      const usage = await deps.state.usage(artifactId);
      assertQuota(Math.max(0, usage - (existing?.bytes ?? 0)), checked.bytes, limits);

      const entry: StateEntry = {
        artifactId,
        scope: id,
        key,
        value: checked.value,
        // Only a hint for last-write-wins (the store assigns the real rev); exact for a CAS.
        rev: (expectRev === undefined ? (existing?.rev ?? 0) : (expectRev ?? 0)) + 1,
        bytes: checked.bytes,
        updatedAt: deps.clock.now().toISOString(),
      };

      let committed: StateEntry = entry;
      if (expectRev !== undefined) {
        const won = await deps.state.putIfRev(entry, expectRev);
        if (!won) {
          // Re-read so the caller can retry against the value that actually won.
          const current = await deps.state.get(artifactId, id, key);
          throw conflict('This key changed since you read it', { key, expectedRev: expectRev, currentRev: current?.rev ?? null });
        }
      } else {
        // The store's own answer: a re-read here could return another writer's value and revision.
        committed = await deps.state.put(entry);
      }

      if (events) {
        // The value never leaves the store: an event says what changed, not what it says now.
        await events.publish([
          {
            type: 'artifact.state.changed',
            id: artifactId,
            scope: id,
            key,
            bytes: checked.bytes,
            by: principal,
          },
        ]);
      }
      return committed;
    },

    async remove({ artifactId, scope, key, principal }) {
      // Deleting shared state is allowed regardless of the share link: the link may have been revoked
      // after the write, and leaving the row behind would be worse than letting its author clean up.
      assertScopeAccess(scope, principal, true);
      assertKey(key, limits);
      return deps.state.remove(artifactId, scopeId(scope), key);
    },

    async list({ artifactId, scope, prefix, principal, artifactShared }) {
      assertScopeAccess(scope, principal, artifactShared);
      if (prefix !== undefined && prefix !== '') {
        if (prefix.length > limits.maxKeyLength) throw notFound('That prefix is too long', { prefix });
      }
      return deps.state.list(artifactId, scopeId(scope), prefix ?? '');
    },
  };
}
