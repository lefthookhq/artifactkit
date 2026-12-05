/**
 * `permissions` in the chrome. The server keeps the consent record; the chrome owns the dialog and the
 * Permissions panel, so `request` and `manage` are completed here:
 *
 *   request(names)  read the server's states, ask the viewer ONCE for the ones at `prompt`, record
 *                   the answers on the server, return the new states. A "no" is final for this page
 *                   load even for a visitor with nowhere to store it (kept in memory here).
 *   manage()        open the panel, or reject `unavailable` when this chrome has none.
 *
 * These three are ALL the page can reach. Writing the record (`record`) is the chrome's own step after
 * its dialog, made straight on the inner provider below; it is not an operation of this provider, so a
 * raw message from the page cannot fabricate a consent the viewer never gave.
 */

import type { CapabilityProvider } from '../host.ts';
import { relayed } from './cap-failure.ts';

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

  // One dialog at a time, and the next request reads the state this one produced. Without this, two
  // overlapping `request` calls both see "prompt" and the viewer is asked twice for the same thing.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    async call(op, args) {
      if (op === 'state') return states(typeof args.name === 'string' ? args.name : undefined);
      if (op === 'manage') {
        if (!options.manage) throw Object.assign(new Error('This viewer has no Permissions panel'), { code: 'unavailable' });
        return options.manage();
      }
      if (op === 'request') return serial(() => request(args));
      throw relayed({ code: 'capability_removed', message: `permissions has no operation "${op}"` });
    },
  };

  async function request(args: Record<string, unknown>): Promise<Record<string, State>> {
    const current = (await states()) as Record<string, State>;
    const named = Array.isArray(args.names);
    const wanted = Array.isArray(args.names) ? args.names.filter((n): n is string => typeof n === 'string') : Object.keys(current);
    const stateOf = (all: Record<string, State>, n: string): State => (Object.hasOwn(all, n) ? (all[n] as State) : 'unavailable');
    const askable = wanted.filter((n) => stateOf(current, n) === 'prompt' && !refusedThisLoad.has(n));
    if (askable.length > 0) {
      const answers = await options.ask(askable);
      const decisions: Record<string, 'granted' | 'denied'> = {};
      for (const n of askable) {
        decisions[n] = answers[n] ? 'granted' : 'denied';
        if (!answers[n]) refusedThisLoad.add(n);
      }
      // The chrome's own write, straight on the inner provider: not reachable from the page channel.
      await inner.call('record', { decisions }).catch(() => null);
    }
    const after = (await states()) as Record<string, State>;
    return named ? Object.fromEntries(wanted.map((n) => [n, stateOf(after, n)])) : after;
  }
}
