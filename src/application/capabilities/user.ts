/**
 * `user`: facts about the person viewing, and about the people shared state refers to.
 *
 * One rule for the whole namespace, copied from Claude's contract because pages depend on it: every
 * read resolves a value and never rejects. "Not available" (no viewer, scope not declared, a guest the
 * directory gives no identity) is a fixed spelling: "" for display strings, null for optional data,
 * false for booleans, [] for a search.
 *
 * Scopes gate FIELDS, uniformly: no scopes gives an id; `profile` adds names and search; `email` adds
 * email. A declared scope is a ceiling: the directory may still know nothing.
 */

import { canWriteShared, type DbRule } from '../../domain/db/rules.ts';
import { atLeast } from '../../domain/level/level.ts';
import type { DirectoryEntry, Principal, UserScope } from '../../domain/principal.ts';
import { avatarFor, colorFor } from '../../domain/user/profile.ts';
import type { CapabilityContext, CapabilityModule } from './types.ts';

export interface ProfileView {
  id: string;
  name: string;
  avatarUrl: string;
  color: string;
  email: string | null;
  isMe: boolean;
  guest: boolean;
}

const scopesOf = (ctx: CapabilityContext): readonly UserScope[] => {
  const declared = ctx.config.scopes;
  return Array.isArray(declared) ? (declared as UserScope[]) : [];
};

/** A page declared `user` (even `{}`): that, and a principal, is what makes `id()` non-null. */
const idVisible = (ctx: CapabilityContext): boolean => ctx.declared.user !== undefined && ctx.principal !== null;

function profile(ctx: CapabilityContext, id: string, entry: DirectoryEntry | undefined, me: string | null): ProfileView {
  const scopes = scopesOf(ctx);
  const name = scopes.includes('profile') && entry?.name ? entry.name : '';
  const color = colorFor(id);
  return {
    id,
    name,
    avatarUrl: scopes.includes('profile') && entry?.avatarUrl ? entry.avatarUrl : avatarFor(name, color),
    color,
    email: scopes.includes('email') && entry?.email ? entry.email : null,
    isMe: me !== null && id === me,
    guest: scopes.includes('profile') && entry?.guest === true,
  };
}

const rulesOf = (ctx: CapabilityContext): readonly DbRule[] => (ctx.declared.db?.rules as DbRule[] | undefined) ?? [];

async function selfEntry(ctx: CapabilityContext, principal: Principal): Promise<DirectoryEntry | undefined> {
  const directory = ctx.deps.caps?.directory;
  if (!directory) return undefined;
  return (await directory.profiles([principal.id]))[0];
}

export const userModule: CapabilityModule = {
  name: 'user',
  async call(ctx, op, args) {
    const me = idVisible(ctx) ? (ctx.principal as Principal).id : null;
    try {
      switch (op) {
        case 'isOwner':
          return ctx.principal !== null && ctx.level === 'owner';
        case 'canEdit':
          return ctx.principal !== null && atLeast(ctx.level, 'admin');
        case 'can': {
          // null is "the platform said nothing", which is only the no-viewer case here.
          if (ctx.principal === null) return null;
          switch (args.name) {
            case 'data.write':
              return canWriteShared(rulesOf(ctx), { id: ctx.principal.id, level: ctx.level });
            case 'assets.write':
              // Uploading is writer-only and needs the page to have declared `assets`.
              return ctx.declared.assets !== undefined && atLeast(ctx.level, 'admin');
            case 'comment':
              // ADR 0006: the `comment` permission, orthogonal to the level (a commenter holds `view`).
              // Not in Claude's contract; a page that asks an older host gets null and keeps its composer.
              return ctx.comment;
            case 'files.write':
              // `files` is read-only by construction: there is nothing to write through it.
              return false;
            default:
              // "people.add" is the share menu's own control; this kit has none, and an unknown name is false.
              return false;
          }
        }
        case 'id':
          return me;
        case 'me': {
          if (me === null) {
            return { id: null, name: '', avatarUrl: avatarFor('', colorFor('anonymous')), color: colorFor('anonymous'), email: null, isOwner: ctx.principal !== null && ctx.level === 'owner', canEdit: ctx.principal !== null && atLeast(ctx.level, 'admin') };
          }
          const entry = await selfEntry(ctx, ctx.principal as Principal);
          const p = profile(ctx, me, entry, me);
          return { id: p.id, name: p.name, avatarUrl: p.avatarUrl, color: p.color, email: p.email, isOwner: ctx.level === 'owner', canEdit: atLeast(ctx.level, 'admin') };
        }
        case 'name':
        case 'email':
        case 'avatarUrl': {
          if (me === null) return op === 'name' ? '' : null;
          const p = profile(ctx, me, await selfEntry(ctx, ctx.principal as Principal), me);
          return op === 'name' ? p.name : op === 'email' ? p.email : p.avatarUrl;
        }
        case 'profiles': {
          const raw = args.ids;
          const ids = [...new Set((typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : []).filter((v): v is string => typeof v === 'string').slice(0, 500))];
          const known = ctx.deps.caps?.directory && ids.length > 0 && me !== null ? await ctx.deps.caps.directory.profiles(ids) : [];
          const byId = new Map(known.map((e) => [e.id, e]));
          return Object.fromEntries(ids.map((id) => [id, profile(ctx, id, byId.get(id), me)]));
        }
        case 'search': {
          const scopes = scopesOf(ctx);
          const directory = ctx.deps.caps?.directory;
          if (me === null || !scopes.includes('profile') || !directory || typeof args.query !== 'string') return [];
          const hits = await directory.search(args.query, scopes, 8);
          return hits.filter((h) => h.name).slice(0, 8).map((h) => profile(ctx, h.id, h, me));
        }
        default:
          return null;
      }
    } catch {
      // The namespace never rejects; "unavailable" and "nothing" are the same answer by contract.
      return op === 'name' ? '' : op === 'profiles' ? {} : op === 'search' ? [] : op === 'isOwner' || op === 'canEdit' ? false : null;
    }
  },
};
