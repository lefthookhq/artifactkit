import { invalid } from './errors.ts';
export type AccessRole = 'viewer' | 'commenter' | 'editor';
export interface AccessSettings {
  readonly linkRole: AccessRole | null;
  readonly verifiedEmailComments: boolean;
  readonly requireVerifiedEmail: boolean;
  readonly captureLeads: boolean;
  readonly grants: readonly { email: string; role: AccessRole }[];
}
/** Identity is supplied by trusted host code, never from an artifact's message/body. */
export interface AccessIdentity { readonly id?: string; readonly verifiedEmail?: string }
export interface AccessCapabilities { view: boolean; comment: boolean; edit: boolean; manage: boolean }
export const DEFAULT_ACCESS: AccessSettings = Object.freeze({ linkRole: 'viewer', verifiedEmailComments: false, requireVerifiedEmail: false, captureLeads: false, grants: Object.freeze([]) });
const role = (value: unknown): value is AccessRole => ['viewer', 'commenter', 'editor'].includes(String(value));
export function normaliseAccess(value: unknown): AccessSettings {
  if (!value || typeof value !== 'object') throw invalid('Access settings are required');
  const v = value as Record<string, unknown>;
  if (v.linkRole !== null && !role(v.linkRole)) throw invalid('Choose viewer, commenter, editor or restricted access');
  for (const key of ['verifiedEmailComments', 'requireVerifiedEmail', 'captureLeads']) if (typeof v[key] !== 'boolean') throw invalid(`${key} must be a boolean`);
  if (!Array.isArray(v.grants) || v.grants.length > 100) throw invalid('At most 100 email grants are allowed');
  const grants = v.grants.map((g: unknown) => {
    if (!g || typeof g !== 'object') throw invalid('Invalid email grant');
    const grant = g as Record<string, unknown>;
    if (typeof grant.email !== 'string' || grant.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(grant.email) || !role(grant.role)) throw invalid('Invalid email or role');
    return { email: grant.email.toLowerCase(), role: grant.role };
  });
  if (new Set(grants.map(g => g.email)).size !== grants.length) throw invalid('Each email may have only one grant');
  return { linkRole: v.linkRole as AccessRole | null, verifiedEmailComments: v.verifiedEmailComments as boolean, requireVerifiedEmail: v.requireVerifiedEmail as boolean, captureLeads: v.captureLeads as boolean, grants };
}
export function accessFor(input: { owner: string; validLink: boolean; identity: AccessIdentity; settings: AccessSettings }): AccessCapabilities {
  if (input.identity.id === input.owner) return { view: true, comment: true, edit: true, manage: true };
  const denied = { view: false, comment: false, edit: false, manage: false };
  if (!input.validLink) return denied;
  const email = input.identity.verifiedEmail?.toLowerCase();
  if (input.settings.requireVerifiedEmail && !email) return denied;
  const ranks = { viewer: 1, commenter: 2, editor: 3 };
  const grant = email ? input.settings.grants.find(g => g.email === email)?.role : undefined;
  const link = input.settings.linkRole;
  const rank = Math.max(link ? ranks[link] : 0, grant ? ranks[grant] : 0);
  const view = rank > 0;
  return { view, comment: view && Boolean(email) && (rank >= 2 || input.settings.verifiedEmailComments), edit: view && Boolean(email) && rank >= 3, manage: false };
}
