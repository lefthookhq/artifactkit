/**
 * Sending and checking an access code (ADR 0006's verified email).
 *
 * Two use cases, deliberately small:
 *
 *   requestCode  — mint a code, then hand it to a `MessageSender` and forget it
 *   checkCode    — verify and spend it, answering only true or false
 *
 * What this file owns is the part that is easy to get wrong in a host: the idempotency key and the
 * refusal to send to anyone who is not already invited. What it does *not* own is the code's
 * lifetime, its single use and its attempt cap — those are the store's job, because only the store
 * can enforce them across restarts and instances.
 *
 * The idempotency key is derived with the runtime signer rather than a hash import: the application
 * layer stays free of `node:crypto`, and a keyed digest is strictly better than a bare hash here —
 * someone holding the database and not the secret cannot confirm a guessed code from the key.
 */

import { forbidden, invalid, notFound } from '../domain/errors.ts';
import { ACCESS_ROLES, readAccess } from '../domain/access.ts';
import type { MessageSender } from '../ports/index.ts';
import type { Deps } from './artifacts.ts';

const DEFAULT_TTL_SECONDS = 15 * 60;

export interface CodeDelivery {
  /** Where the code went, or why nothing was sent. The code itself is never returned. */
  readonly delivery: 'sent' | 'skipped';
  readonly reason?: string;
  readonly expiresAt: string;
}

/**
 * Mint a code for `email` only if that address already has a grant or the link is restricted to
 * named emails. Sending a code to anybody who types an address would turn this endpoint into an
 * email amplifier and confirm which artifacts exist.
 */
export async function requestCode(
  deps: Deps,
  input: {
    id: string;
    owner: string;
    email: string;
    /** Provider flow to fire. The host names it; the port does not know about email. */
    transaction: string;
    artifactTitle?: string;
    artifactUrl?: string;
    ttlSeconds?: number;
  },
  sender?: MessageSender,
): Promise<CodeDelivery> {
  if (!deps.codes) throw forbidden('This deployment cannot issue access codes');
  if (!deps.access) throw forbidden('This deployment has no access settings');
  const meta = await deps.store.get(input.id as never);
  if (!meta) throw notFound('No such artifact');
  if (meta.owner !== input.owner) throw invalid('Only the owner may issue access codes');

  const email = input.email.trim().toLowerCase();
  const stored = await deps.access.get(meta.id);
  const settings = stored ? readAccess(stored.settings) : null;
  const invited = settings?.grants.some((grant) => grant.email === email) ?? false;
  const linkOpen = settings?.linkRole !== null && settings?.linkRole !== undefined;
  if (!invited && !linkOpen) {
    // Same answer whether the address is unknown or the artifact exists: no oracle either way.
    throw forbidden('That address has no access to this artifact');
  }

  const ttlSeconds = Math.min(Math.max(input.ttlSeconds ?? DEFAULT_TTL_SECONDS, 60), 60 * 60);
  const issued = await deps.codes.issue({ artifactId: meta.id, email, ttlSeconds });

  if (!sender) return { delivery: 'skipped', reason: 'no-sender', expiresAt: issued.expiresAt };

  const digest = await deps.runtime.signer.sign(`${meta.id}|${email}|${issued.code}`);
  const result = await sender.send({
    transaction: input.transaction,
    to: email,
    idempotencyKey: `artifact-code:${meta.id}:${digest.slice(0, 32)}`,
    data: {
      code: issued.code,
      ...(input.artifactTitle ? { artifactTitle: input.artifactTitle } : {}),
      ...(input.artifactUrl ? { artifactUrl: input.artifactUrl } : {}),
      expiresInMinutes: String(Math.round(ttlSeconds / 60)),
    },
  });

  return result.status === 'sent'
    ? { delivery: 'sent', expiresAt: issued.expiresAt }
    : { delivery: 'skipped', reason: result.reason, expiresAt: issued.expiresAt };
}

/** Verify and spend. No error for a wrong code: a rejected code and a wrong address look alike. */
export async function checkCode(
  deps: Deps,
  input: { id: string; email: string; code: string },
): Promise<{ ok: boolean; role?: string }> {
  if (!deps.codes) throw forbidden('This deployment cannot verify access codes');
  const ok = await deps.codes.consume({
    artifactId: input.id,
    email: input.email.trim().toLowerCase(),
    code: input.code.trim(),
  });
  if (!ok) return { ok: false };
  const stored = await deps.access?.get(input.id as never);
  const role = stored
    ? readAccess(stored.settings).grants.find((grant) => grant.email === input.email.trim().toLowerCase())?.role
    : undefined;
  return role && ACCESS_ROLES.includes(role) ? { ok: true, role } : { ok: true };
}
