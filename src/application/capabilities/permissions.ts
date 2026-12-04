/**
 * `permissions`: a consent record per (viewer, artifact, capability), and the three verbs a page calls.
 *
 * Consent here is UX, exactly as in Claude's contract: a "granted" never bypasses a server check, and
 * a capability can still be refused for level or rule reasons after it. Two halves:
 *  - the SERVER keeps the record (`state`, and `record` which only the chrome calls after its dialog);
 *  - the CHROME owns the dialog and the "manage" panel (`request`, `manage` are completed there; see
 *    the browser capability host). The server-side `request` is the non-prompting read of the same map.
 *
 * Default policy: a declared capability is `granted` unless the viewer recorded a refusal, because
 * none of this kit's capabilities needs a standing grant of its own (downloads confirms each save). A
 * deployment that wants a first-use prompt passes `consentRequired`; those names read `prompt` until
 * recorded. An anonymous visitor has no record to keep, so their refusals live in the chrome for the
 * page load, as the contract describes.
 */

import { describeCapability } from '../../domain/capability/registry.ts';
import { invalid } from '../../domain/errors.ts';
import type { ArtifactId } from '../../domain/artifact/artifact.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

export type PermissionState = 'granted' | 'prompt' | 'denied' | 'unavailable';
type Record_ = Record<string, 'granted' | 'denied'>;

const KEY = 'consent';

async function readRecord(ctx: CapabilityContext): Promise<Record_> {
  const state = ctx.deps.state;
  if (!state || !ctx.principal) return {};
  const entry = await state.get(ctx.artifactId as ArtifactId, `personal:${ctx.principal.id}`, KEY);
  try {
    return entry ? (JSON.parse(entry.value) as Record_) : {};
  } catch {
    return {};
  }
}

/** Capabilities that spend the host's key or the viewer's microphone: they read `prompt` until the viewer decides. */
const ALWAYS_ASK: readonly string[] = ['sample', 'dictation'];

export interface PermissionsOptions {
  /** Further capabilities that read `prompt` until the viewer decides. `sample` and `dictation` always do. */
  readonly consentRequired?: readonly string[];
}

export function createPermissionsModule(options: PermissionsOptions = {}): CapabilityModule {
  const required = new Set([...ALWAYS_ASK, ...(options.consentRequired ?? [])]);

  const stateOf = (ctx: CapabilityContext, name: string, record: Record_): PermissionState => {
    // Scoped names ("capability:resource") resolve on their first colon; this kit has none, so they are unavailable.
    if (name.includes(':')) return 'unavailable';
    const descriptor = describeCapability(name);
    if (!descriptor || descriptor.status !== 'served') return 'unavailable';
    if (ctx.declared[descriptor.name] === undefined && !descriptor.alwaysServed) return 'unavailable';
    const recorded = record[descriptor.name];
    if (recorded === 'denied') return 'denied';
    if (recorded === 'granted') return 'granted';
    return required.has(descriptor.name) ? 'prompt' : 'granted';
  };

  const all = (ctx: CapabilityContext, record: Record_): Record<string, PermissionState> => {
    const out: Record<string, PermissionState> = {};
    for (const name of [...Object.keys(ctx.declared), 'user', 'permissions']) {
      const s = stateOf(ctx, name, record);
      if (s !== 'unavailable') out[name] = s;
    }
    return out;
  };

  return {
    name: 'permissions',
    async call(ctx, op, args) {
      const record = await readRecord(ctx);
      switch (op) {
        case 'state':
        case 'request':
          return typeof args.name === 'string' ? stateOf(ctx, args.name, record) : all(ctx, record);
        case 'record': {
          // Written by the chrome after its dialog. The page cannot reach this op: the capability host
          // routes `permissions.request` to the chrome, which calls `record` itself.
          if (!ctx.principal || !ctx.deps.state) return null;
          const decisions = (args.decisions ?? {}) as Record<string, unknown>;
          const next: Record_ = { ...record };
          for (const [name, value] of Object.entries(decisions)) {
            const descriptor = describeCapability(name);
            if (descriptor && (value === 'granted' || value === 'denied')) next[descriptor.name] = value;
          }
          const value = JSON.stringify(next);
          const existing = await ctx.deps.state.get(ctx.artifactId as ArtifactId, `personal:${ctx.principal.id}`, KEY);
          await ctx.deps.state.put({
            artifactId: ctx.artifactId,
            scope: `personal:${ctx.principal.id}`,
            key: KEY,
            value,
            rev: (existing?.rev ?? 0) + 1,
            bytes: value.length,
            updatedAt: ctx.deps.runtime.now().toISOString(),
          });
          return all(ctx, next);
        }
        case 'manage':
          throw invalid('manage() opens the platform panel, which only the viewer chrome can do');
        default:
          throw invalid(`permissions has no operation "${op}"`);
      }
    },
  };
}
