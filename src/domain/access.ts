import { invalid } from './errors.ts';
import type { Level } from './level/level.ts';

/**
 * Collaboration roles, lowest to highest (ADR 0006 section 2). `contributor` is the additive role between
 * `commenter` and `editor`: signed in, may write where a page's `db` rules allow (level `interact`), may not
 * republish the page.
 */
export type AccessRole = 'viewer' | 'commenter' | 'contributor' | 'editor';
export const ACCESS_ROLES: readonly AccessRole[] = ['viewer', 'commenter', 'contributor', 'editor'];
/**
 * Whether an editor changes the page or proposes changes (ADR 0017 section 1). `suggest`: every edit waits for
 * somebody with edit rights. `direct`: the editor publishes versions, as editors always did.
 */
export type EditMode = 'suggest' | 'direct';
/**
 * A named-email grant. `editMode` matters only for `editor`; absent means whatever the deployment's default is
 * (`direct` until it turns suggestions on, `suggest` after, see `AccessLevelInput.defaultEditMode`).
 * `expiresAt` is optional: absent means the grant never expires, which is what every grant written before the field
 * existed means. When present it is an ISO 8601 instant normalised to UTC.
 */
export interface AccessGrant { readonly email: string; readonly role: AccessRole; readonly expiresAt?: string; readonly editMode?: EditMode }
export interface AccessSettings {
  readonly linkRole: AccessRole | null;
  readonly verifiedEmailComments: boolean;
  readonly requireVerifiedEmail: boolean;
  readonly captureLeads: boolean;
  readonly grants: readonly AccessGrant[];
}
/** Identity is supplied by trusted host code, never from an artifact's message/body. */
export interface AccessIdentity { readonly id?: string; readonly verifiedEmail?: string }
export interface AccessCapabilities { view: boolean; comment: boolean; edit: boolean; manage: boolean }
export const DEFAULT_ACCESS: AccessSettings = Object.freeze({ linkRole: 'viewer', verifiedEmailComments: false, requireVerifiedEmail: false, captureLeads: false, grants: Object.freeze([]) });
const role = (value: unknown): value is AccessRole => ACCESS_ROLES.includes(value as AccessRole);

/** A full ISO 8601 date-time with an explicit offset, so a stored instant never depends on a server's timezone. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** Parse a grant expiry to a UTC ISO string, or refuse it. Never silently drops a bad value. */
function normaliseExpiry(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40 || !ISO_INSTANT.test(value)) throw invalid('expiresAt must be an ISO 8601 date-time with a timezone, such as 2026-12-31T23:59:59Z');
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw invalid('expiresAt is not a valid date-time');
  const iso = new Date(ms).toISOString();
  // JS rolls 2026-02-30 forward to March; compare the calendar date as written so an impossible date is refused.
  const [y, m, d] = value.slice(0, 10).split('-').map(Number);
  const probe = new Date(Date.UTC(y as number, (m as number) - 1, d as number));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== (m as number) - 1 || probe.getUTCDate() !== d) throw invalid('expiresAt is not a valid date-time');
  return iso;
}

/**
 * Whether a grant still grants anything at `now`. A grant with no `expiresAt` never lapses. One that has
 * reached its instant (`expiresAt <= now`) is over. Fail closed: a stored value that cannot be read as an
 * instant, or no clock to compare against, counts as expired rather than as permanent access.
 */
export function isGrantActive(grant: { readonly expiresAt?: string }, now: Date | undefined): boolean {
  if (grant.expiresAt === undefined) return true;
  if (!now) return false;
  const at = typeof grant.expiresAt === 'string' ? Date.parse(grant.expiresAt) : Number.NaN;
  return Number.isFinite(at) && at > now.getTime();
}

/** The grant naming `email` that is still in force at `now`. An expired grant is the same as no grant. */
export function activeGrant(settings: AccessSettings, email: string, now: Date | undefined): AccessGrant | undefined {
  return settings.grants.find((g) => g.email === email && isGrantActive(g, now));
}
export function normaliseAccess(value: unknown): AccessSettings {
  if (!value || typeof value !== 'object') throw invalid('Access settings are required');
  const v = value as Record<string, unknown>;
  if (v.linkRole !== null && !role(v.linkRole)) throw invalid('Choose viewer, commenter, contributor, editor or restricted access');
  for (const key of ['verifiedEmailComments', 'requireVerifiedEmail', 'captureLeads']) if (typeof v[key] !== 'boolean') throw invalid(`${key} must be a boolean`);
  if (!Array.isArray(v.grants) || v.grants.length > 100) throw invalid('At most 100 email grants are allowed');
  const grants = v.grants.map((g: unknown) => {
    if (!g || typeof g !== 'object') throw invalid('Invalid email grant');
    const grant = g as Record<string, unknown>;
    if (typeof grant.email !== 'string' || grant.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(grant.email) || !role(grant.role)) throw invalid('Invalid email or role');
    const email = grant.email.toLowerCase();
    if (grant.editMode !== undefined && grant.editMode !== 'suggest' && grant.editMode !== 'direct') throw invalid('editMode is "suggest" or "direct"');
    return {
      email, role: grant.role,
      ...(grant.expiresAt === undefined ? {} : { expiresAt: normaliseExpiry(grant.expiresAt) }),
      ...(grant.editMode === undefined ? {} : { editMode: grant.editMode as EditMode }),
    };
  });
  if (new Set(grants.map(g => g.email)).size !== grants.length) throw invalid('Each email may have only one grant');
  return { linkRole: v.linkRole as AccessRole | null, verifiedEmailComments: v.verifiedEmailComments as boolean, requireVerifiedEmail: v.requireVerifiedEmail as boolean, captureLeads: v.captureLeads as boolean, grants };
}
/**
 * Add or replace one named grant without changing how other readers get in.
 * A live link already has viewer access before the first settings write. A private
 * artifact stays restricted, and explicit settings always take precedence.
 */
export function withEmailGrant(input: {
  settings: AccessSettings | null;
  email: string;
  role: AccessRole;
  /** Optional lapse time for the new grant. Replacing a grant without one makes it permanent. */
  expiresAt?: string;
  /** Optional: may this editor publish, or only propose. Replacing a grant without one puts it back on the default. */
  editMode?: EditMode;
}): AccessSettings {
  // A role describes a valid link. Only sharing can mint one, so a grant
  // must not freeze today's absence of a link into a permanent restriction.
  const settings = input.settings ? readAccess(input.settings) : DEFAULT_ACCESS;
  const email = input.email.trim().toLowerCase();
  const grants = settings.grants.filter((grant) => grant.email !== email);
  return normaliseAccess({ ...settings, grants: [...grants, {
    email, role: input.role,
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    ...(input.editMode === undefined ? {} : { editMode: input.editMode }),
  }] });
}

/** The level a role holds. `commenter` and `viewer` both hold `view`; commenting is a permission, not a level. */
export const levelOfRole = (r: AccessRole): Level => (r === 'editor' ? 'admin' : r === 'contributor' ? 'interact' : 'view');

/**
 * Fail closed on read: a stored role this build does not know (a document written by a newer build, then
 * read after a rollback) counts as the least privilege, `viewer`. Writes still refuse it (`normaliseAccess`).
 */
const rankOf = (r: unknown): number => {
  const rank = ACCESS_ROLES.indexOf(r as AccessRole) + 1;
  return rank > 0 ? rank : 1;
};

/** What a stored settings document means on read: unknown roles become `viewer`, nothing else changes. */
export function readAccess(settings: AccessSettings): AccessSettings {
  const known = (r: unknown): AccessRole => (role(r) ? r : 'viewer');
  return {
    ...settings,
    linkRole: settings.linkRole === null ? null : known(settings.linkRole),
    grants: settings.grants.map((g) => ({
      email: g.email, role: known(g.role),
      ...(g.expiresAt === undefined ? {} : { expiresAt: g.expiresAt }),
      // Fail closed like an unknown role: a mode this build cannot read may propose and not publish.
      ...(g.editMode === undefined ? {} : { editMode: g.editMode === 'direct' ? 'direct' as const : 'suggest' as const }),
    })),
  };
}

/**
 * `now` is the caller's clock reading. Without it a grant that has an `expiresAt` is treated as expired
 * (fail closed); grants without one are unaffected, so callers that predate expiry behave as before.
 */
export interface AccessLevelInput {
  owner: string; validLink: boolean; identity: AccessIdentity; settings: AccessSettings; now?: Date;
  /**
   * What an editor grant with no `editMode` means. Absent is `direct`, as before the field existed. The kit's own use
   * cases pass `suggest` on a deployment with `Deps.suggestions`; a host that calls `accessFor` to draw its own chrome
   * there should pass the same, or it will offer an Edit button the write path refuses.
   */
  defaultEditMode?: EditMode;
}
/**
 * The role a grant gives today. An editor who may only suggest holds what a contributor holds: they can comment and
 * use the page, and they cannot republish it. That they may also PROPOSE is `maySuggest`, not a level.
 */
export function effectiveRole(grant: Pick<AccessGrant, 'role' | 'editMode'>, defaultEditMode: EditMode = 'direct'): AccessRole {
  return grant.role === 'editor' && (grant.editMode ?? defaultEditMode) !== 'direct' ? 'contributor' : grant.role;
}

/** Whether this visitor's own grant lets them propose an edit: an editor grant in force, on an artifact with a live link. */
export function maySuggest(input: AccessLevelInput): boolean {
  const email = input.identity.verifiedEmail?.toLowerCase();
  // The link's role is not enough. Anyone the link was forwarded to holds it, and nobody chose them.
  return Boolean(input.validLink && email && activeGrant(input.settings, email, input.now)?.role === 'editor');
}

/** `level` is null when the visitor may not view at all. `comment` is the orthogonal permission. */
export interface AccessDecision { level: Level | null; comment: boolean }

/**
 * ADR 0006: the one place that turns stored `AccessSettings` into a capability level plus the `comment`
 * permission. Pure.
 *
 *  - the owner is `owner`, decided by `owner` alone, never by settings;
 *  - everyone else needs the artifact's live share link (`validLink`), as before;
 *  - `requireVerifiedEmail` denies everything to a visitor without a verified email;
 *  - the link role is a cap and identity lowers it: an anonymous or unverified visitor holds at most `view`
 *    and never comments, whatever the link is set to;
 *  - a verified visitor holds the highest of the link role and the grant naming their email, never a sum;
 *  - a grant past its `expiresAt` is no grant: the visitor falls back to the link role alone, exactly as if it were removed;
 *  - commenter, contributor and editor carry `comment`; a plain viewer only when `verifiedEmailComments`.
 */
export function levelFor(input: AccessLevelInput): AccessDecision {
  if (input.identity.id !== undefined && input.identity.id === input.owner) return { level: 'owner', comment: true };
  const denied: AccessDecision = { level: null, comment: false };
  if (!input.validLink) return denied;
  const email = input.identity.verifiedEmail?.toLowerCase();
  if (input.settings.requireVerifiedEmail && !email) return denied;
  const held = email ? activeGrant(input.settings, email, input.now) : undefined;
  const grant = held && effectiveRole(held, input.defaultEditMode);
  const link = input.settings.linkRole;
  const rank = Math.max(link ? rankOf(link) : 0, grant ? rankOf(grant) : 0);
  if (rank === 0) return denied;
  // Identity ceiling (section 3): without a verified email the most anyone holds is plain `view`.
  if (!email) return { level: 'view', comment: false };
  return { level: levelOfRole(ACCESS_ROLES[rank - 1] as AccessRole), comment: rank >= 2 || input.settings.verifiedEmailComments };
}

/** The four booleans collaboration callers have always used, now derived from `levelFor` so the two cannot disagree. */
export function accessFor(input: AccessLevelInput): AccessCapabilities {
  const { level, comment } = levelFor(input);
  const view = level !== null;
  return { view, comment: view && comment, edit: level === 'admin' || level === 'owner', manage: level === 'owner' };
}
