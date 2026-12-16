/**
 * One-time upload tickets (ADR 0007 section 8): publish or update a page without the page travelling
 * through an agent's context.
 *
 *   mint   an authenticated caller (MCP `artifact_upload_url`, REST `POST /api/uploads`) says what the
 *          ticket may do; the ledger keeps that, the caller gets a signed token + a URL.
 *   redeem `PUT /api/artifacts/{id|new}/upload/{ticket}` with the page as the body. No other credential
 *          is needed: the ticket IS the credential, which is why it is single use, short lived, scoped
 *          to one artifact id and one operation, and size-capped.
 *
 * The token is `ut1.<id>.<scope>.<exp>.<signature>` signed with the deployment's TokenSigner (the one
 * that signs view tokens), so a forged, altered or foreign ticket never reaches the ledger. Everything
 * else (operation, owner, version guard, declared capabilities) lives in the ledger record, fixed at
 * mint time, so the uploader cannot widen it. Level checks run at mint AND again at redeem, because
 * a grant can be withdrawn in the minutes between.
 *
 * Order at redeem, and why: signature and expiry (cheap, no state) -> scope matches the URL (a ticket
 * for one artifact cannot be tried on another, and the mismatch does not burn it) -> declared size
 * against the cap (an honest oversize is a 413 that keeps the ticket) -> the write gate (paused is a 503
 * that keeps the ticket) -> `take` (single use; from here
 * the ticket is spent whatever happens next) -> bounded read -> the ordinary use case, with the same
 * version guard and owner/admin rule as any other write.
 */

import { asArtifactId, type Visibility } from '../domain/artifact/artifact.ts';
import { conflict, forbidden, invalid, quotaExceeded, unsupported } from '../domain/errors.ts';
import type { ArtifactMeta } from '../domain/artifact/artifact.ts';
import { DEFAULT_LIMITS } from '../domain/policy/contract.ts';
import { atLeast } from '../domain/level/level.ts';
import type { UploadTicketRecord } from '../ports/index.ts';
import { getArtifactMeta, publishArtifact, updateArtifactDetailed, type Deps, type UpdateResult } from './artifacts.ts';
import { createCapabilityService } from './capabilities/service.ts';
import { assertWritesOpen } from './write-gate.ts';

/**
 * The leading segment of a ticket's signed payload, and so its domain separator: a token minted for another
 * purpose (`v1`, `blob1`) never parses as a ticket. A host that already has a ticket format names its own through
 * `Deps.ticketDomain`; this default keeps every existing ticket valid.
 */
export const TICKET_VERSION = 'ut1';

/** What `ids.ticketId()` may return: one URL-safe, dot-free segment. The default (43 base36 characters) fits. */
const TICKET_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A domain segment sits between dots in the signed payload, so it may not contain one. */
const TICKET_DOMAIN = /^[A-Za-z0-9_-]{1,32}$/;

const ticketDomainOf = (deps: Deps): string => {
  const domain = deps.ticketDomain ?? TICKET_VERSION;
  if (!TICKET_DOMAIN.test(domain)) throw invalid('ticketDomain is 1 to 32 letters, digits, "_" or "-" (it is one dot-separated segment of the signed ticket)');
  return domain;
};
export const NEW_SCOPE = 'new';
export const DEFAULT_TICKET_TTL_SECONDS = 300;
export const MAX_TICKET_TTL_SECONDS = 900;

export interface MintUploadInput {
  readonly operation: 'publish' | 'update';
  /** The authenticated caller. */
  readonly by: string;
  /** Required for `update`. */
  readonly id?: string;
  /** Required for `publish`. */
  readonly title?: string;
  readonly description?: string;
  readonly capabilities?: unknown;
  readonly contract?: unknown;
  /** Wrap an HTML fragment into a complete document on arrival. */
  readonly normalize?: boolean;
  /** The publisher's organisation (ADR 0011), carried to the publish the upload performs. */
  readonly ownerOrg?: string;
  /** The default visibility of a new artifact (ADR 0011), fixed now and applied when the upload publishes. Only `team` is carried. */
  readonly visibility?: Visibility;
  /** Required for `update`: the version guard. */
  readonly expectedVersion?: number;
  readonly ttlSeconds?: number;
}

export interface MintedUpload {
  readonly ticket: string;
  /** `new` or the artifact id: the segment the upload URL carries. */
  readonly scope: string;
  readonly path: string;
  readonly expiresAt: number;
  readonly maxBytes: number;
}

const maxBytesOf = (deps: Deps): number => (deps.limits ?? DEFAULT_LIMITS).maxBytes;

const ledgerOf = (deps: Deps) => {
  const ledger = deps.caps?.tickets;
  if (!ledger) {
    throw unsupported('This deployment has no upload-ticket ledger wired (deps.caps.tickets); send the page inline instead.');
  }
  return ledger;
};

/** The same rule as any update: the owner, or someone the grants make an admin. Returns whether it was the grant. */
async function assertMayUpdate(deps: Deps, id: string, by: string): Promise<{ viaGrant: boolean; meta: ArtifactMeta }> {
  // Metadata only: who may write needs no page body.
  const meta = await getArtifactMeta(deps, id);
  if (meta.owner === by) return { viaGrant: false, meta };
  const ctx = await createCapabilityService(deps).context({ artifactId: id, principal: { id: by, guest: false } });
  if (!atLeast(ctx.level, 'admin')) throw forbidden('Updating a page needs the owner or an admin grant', { id });
  return { viaGrant: true, meta };
}

export async function mintUploadTicket(deps: Deps, input: MintUploadInput): Promise<MintedUpload> {
  const ledger = ledgerOf(deps);
  let scope = NEW_SCOPE;
  const params: Record<string, unknown> = {};

  if (input.operation === 'publish') {
    if (typeof input.title !== 'string' || input.title.trim() === '') throw invalid('A publish ticket needs a title');
    params.title = input.title;
  } else if (input.operation === 'update') {
    if (typeof input.id !== 'string' || input.id === '') throw invalid('An update ticket needs the artifact id');
    if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion)) {
      throw invalid('An update ticket needs expectedVersion: read the artifact first and pass the version you saw');
    }
    scope = asArtifactId(input.id);
    const { meta } = await assertMayUpdate(deps, scope, input.by);
    // The same rule as the update itself, applied now: a ticket for a version that is already stale is refused with
    // the same error, so the agent re-reads before it uploads a page rather than after. (Redeem checks again; a
    // write can land in the minutes between.) After the permission check, so a caller who may not write learns nothing.
    if (input.expectedVersion !== meta.version) {
      throw conflict('The artifact changed since it was read; re-read it and retry', {
        id: meta.id,
        expectedVersion: input.expectedVersion,
        currentVersion: meta.version,
      });
    }
    params.expectedVersion = input.expectedVersion;
    if (typeof input.title === 'string') params.title = input.title;
  } else {
    throw invalid('operation is "publish" or "update"');
  }
  if (typeof input.description === 'string') params.description = input.description;
  if (input.capabilities !== undefined) params.capabilities = input.capabilities;
  if (input.contract !== undefined) params.contract = input.contract;
  if (input.normalize === true) params.normalize = true;
  if (input.operation === 'publish' && typeof input.ownerOrg === 'string' && input.ownerOrg !== '') params.ownerOrg = input.ownerOrg;
  if (input.operation === 'publish' && input.visibility === 'team') params.visibility = 'team';

  const ttl = Math.min(Math.max(Math.floor(input.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS), 10), MAX_TICKET_TTL_SECONDS);
  const now = Math.floor(deps.runtime.now().getTime() / 1000);
  // The ticket id comes from its own generator when the host supplies one (its ledger may constrain the shape);
  // otherwise from the share-token generator, byte for byte as before.
  const id = deps.runtime.ids.ticketId?.() ?? deps.runtime.ids.shareToken();
  // The ticket travels in a URL path segment and its payload is dot-separated, so an id is URL-safe and dot-free.
  if (typeof id !== 'string' || !TICKET_ID.test(id)) throw invalid('A ticket id is 1 to 128 letters, digits, "_" or "-" (it is one dot-separated segment of a URL path)');
  const domain = ticketDomainOf(deps);
  const expiresAt = now + ttl;
  const maxBytes = maxBytesOf(deps);
  const record: UploadTicketRecord = { id, scope, operation: input.operation, owner: input.by, expiresAt, maxBytes, params };
  await ledger.put(record);

  const payload = `${domain}.${id}.${scope}.${expiresAt}`;
  // `sign` returns the whole token (`payload.signature`), as it does for view tokens.
  const ticket = await deps.runtime.signer.sign(payload);
  return { ticket, scope, path: `/api/artifacts/${scope}/upload/${ticket}`, expiresAt, maxBytes };
}

export interface RedeemInput {
  readonly ticket: string;
  /** The artifact segment of the URL the upload arrived on. */
  readonly scope: string;
  /** `Content-Length`, when the client sent one. */
  readonly declaredBytes?: number | null;
  /** Reads the body, refusing past `maxBytes`. Called only once the ticket is spent. */
  readonly read: (maxBytes: number) => Promise<string>;
}

export interface RedeemedUpload {
  readonly operation: 'publish' | 'update';
  readonly meta: UpdateResult['meta'];
  /** What the page policy said about the page; absent when nothing was said. */
  readonly notes?: UpdateResult['notes'];
}

export async function redeemUpload(deps: Deps, input: RedeemInput): Promise<RedeemedUpload> {
  const ledger = ledgerOf(deps);
  const now = Math.floor(deps.runtime.now().getTime() / 1000);
  const bad = () => forbidden('This upload ticket is not valid');

  const cut = input.ticket.lastIndexOf('.');
  if (cut <= 0) throw bad();
  const payload = input.ticket.slice(0, cut);
  if (!(await deps.runtime.signer.verify(payload, input.ticket.slice(cut + 1)))) throw bad();
  const [version, id, scope, exp] = payload.split('.');
  if (version !== ticketDomainOf(deps) || !id || !scope || !exp || !/^\d{1,12}$/.test(exp)) throw bad();
  if (Number(exp) < now) throw forbidden('This upload ticket has expired; ask for a new one');
  if (scope !== input.scope) throw forbidden('This upload ticket is for a different artifact');

  const cap = maxBytesOf(deps);
  if (typeof input.declaredBytes === 'number' && input.declaredBytes > cap) {
    throw quotaExceeded(`The upload is ${input.declaredBytes} bytes; the limit is ${cap}`, { maxBytes: cap });
  }

  // Paused: refuse here, so the ticket is NOT spent and the same URL works once writes resume. The ticket was
  // proved genuine above, so a forged or foreign one is still refused first and never learns the pause state.
  await assertWritesOpen(deps, 'upload_redeem');

  const record = await ledger.take(id, now);
  // Unknown to the ledger means spent (a replay), expired in the ledger, or minted by another instance.
  if (!record || record.scope !== scope) throw forbidden('This upload ticket was already used or has expired');

  const html = await input.read(record.maxBytes);
  const p = record.params;
  const text = (key: string) => (typeof p[key] === 'string' ? (p[key] as string) : undefined);

  if (record.operation === 'publish') {
    const { meta, notes } = await publishArtifact(deps, {
      title: text('title') ?? '',
      html,
      owner: record.owner,
      ...(text('description') === undefined ? {} : { description: text('description') as string }),
      ...('capabilities' in p ? { capabilities: p.capabilities } : {}),
      ...('contract' in p ? { contract: p.contract } : {}),
      ...(p.normalize === true ? { normalize: true } : {}),
      ...(text('ownerOrg') === undefined ? {} : { ownerOrg: text('ownerOrg') as string }),
      ...(text('visibility') === 'team' ? { visibility: 'team' as const } : {}),
    });
    return { operation: 'publish', meta, ...(notes ? { notes } : {}) };
  }

  const { viaGrant } = await assertMayUpdate(deps, record.scope, record.owner);
  const { meta, notes } = await updateArtifactDetailed(deps, {
    id: record.scope,
    by: record.owner,
    expectedVersion: p.expectedVersion as number,
    html,
    ...(viaGrant ? { authorised: true } : {}),
    ...(text('title') === undefined ? {} : { title: text('title') as string }),
    ...(text('description') === undefined ? {} : { description: text('description') as string }),
    ...('capabilities' in p ? { capabilities: p.capabilities } : {}),
    ...('contract' in p ? { contract: p.contract } : {}),
    ...(p.normalize === true ? { normalize: true } : {}),
  });
  return { operation: 'update', meta, ...(notes ? { notes } : {}) };
}
