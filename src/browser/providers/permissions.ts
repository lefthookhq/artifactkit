/**
 * `permissions` in the chrome. The server keeps the consent record; the chrome owns the dialog and the
 * Permissions panel, so `request` and `manage` are completed here:
 *
 *   request(names)  read the server's states, ask the viewer ONCE for the ones at `prompt`, record
 *                   the answers on the server, return the new states. A "no" is final for this page
 *                   load even for a visitor with nowhere to store it (kept in memory here).
 *   manage()        open the panel, or reject `unavailable` when this chrome has none.
 */

import type { CapabilityProvider } from '../host.ts';

type State = 'granted' | 'prompt' | 'denied' | 'unavailable';

export interface PermissionsProviderOptions {
  /** Show one batched dialog for these names; resolve which were accepted. */
  readonly ask: (names: readonly string[]) => Promise<Readonly<Record<string, boolean>>>;
  /** Open the platform's Permissions panel. Omit when there is none. */
  readonly manage?: () => Promise<void>;
}

export function createPermissionsProvider(inner: CapabilityProvider, options: PermissionsProviderOptions): CapabilityProvider {
  const refusedThisLoad = new Set<string>();
  const states = async (name?: string): Promise<Record<string, State> | State> => {
    const result = (await inner.call('state', name === undefined ? {} : { name })) as Record<string, State> | State;
    if (typeof result === 'string') return refusedThisLoad.has(name ?? '') && result === 'prompt' ? 'denied' : result;
    return Object.fromEntries(Object.entries(result).map(([k, v]) => [k, refusedThisLoad.has(k) && v === 'prompt' ? 'denied' : v])) as Record<string, State>;
  };

  return {
    async call(op, args) {
      if (op === 'state') return states(typeof args.name === 'string' ? args.name : undefined);
      if (op === 'manage') {
        if (!options.manage) throw Object.assign(new Error('This viewer has no Permissions panel'), { code: 'unavailable' });
        return options.manage();
      }
      if (op === 'request') {
        const current = (await states()) as Record<string, State>;
        const wanted = Array.isArray(args.names) ? (args.names as string[]) : Object.keys(current);
        const askable = wanted.filter((n) => current[n] === 'prompt' && !refusedThisLoad.has(n));
        if (askable.length > 0) {
          const answers = await options.ask(askable);
          const decisions: Record<string, 'granted' | 'denied'> = {};
          for (const n of askable) {
            decisions[n] = answers[n] ? 'granted' : 'denied';
            if (!answers[n]) refusedThisLoad.add(n);
          }
          await inner.call('record', { decisions }).catch(() => null);
        }
        const after = (await states()) as Record<string, State>;
        return Array.isArray(args.names) ? Object.fromEntries((args.names as string[]).map((n) => [n, after[n] ?? 'unavailable'])) : after;
      }
      return inner.call(op, args);
    },
  };
}
