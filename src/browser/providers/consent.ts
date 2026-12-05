/**
 * Consent for a capability that spends something or reaches something (`sample`, `mcp`, `dictation`),
 * asked by the chrome through the same `permissions` provider the page reads its state from, so the
 * Permissions panel, `state(name)` and the dialog all describe one record.
 */

import type { CapabilityProvider } from '../host.ts';

/** `consent()` for a provider: true when the viewer allowed `name` (now, or earlier). */
export function consentFromPermissions(permissions: CapabilityProvider, name: string): () => Promise<boolean> {
  return async () => {
    const result = (await permissions.call('request', { names: [name] })) as Record<string, string>;
    return result[name] === 'granted';
  };
}
