/**
 * `db` as a capability: the page-facing verbs over `DbService`. The page's namespace is Firestore-
 * shaped (refs, snapshots, `onSnapshot`); those are built page-side, so the server only needs the
 * five verbs and the query.
 */

import { invalid } from '../../domain/errors.ts';
import type { DbRule } from '../../domain/db/rules.ts';
import type { DbActor } from '../db.ts';
import { argString, type CapabilityContext, type CapabilityModule } from './types.ts';

export const dbActorOf = (ctx: Pick<CapabilityContext, 'artifactId' | 'principal' | 'level' | 'declared'>): DbActor => ({
  artifactId: ctx.artifactId,
  principalId: ctx.principal?.id ?? null,
  level: ctx.level,
  rules: (ctx.declared.db?.rules as DbRule[] | undefined) ?? [],
});

export const dbModule: CapabilityModule = {
  name: 'db',
  async call(ctx, op, args) {
    const db = ctx.db;
    if (!db) throw invalid('This deployment has no document store wired for db');
    const actor = dbActorOf(ctx);
    switch (op) {
      case 'get':
        return db.get(actor, argString(args, 'path'));
      case 'query':
        return db.query(actor, argString(args, 'path'), args.query);
      case 'set':
        return db.set(actor, argString(args, 'path'), args.data);
      case 'update':
        return db.update(actor, argString(args, 'path'), args.data);
      case 'delete':
        return db.delete(actor, argString(args, 'path'));
      case 'acquire': {
        const o = (args.options ?? {}) as { holder?: unknown; ttlMs?: unknown; data?: unknown };
        return db.acquire(actor, argString(args, 'path'), {
          holder: typeof o.holder === 'string' ? o.holder : '',
          ...(typeof o.ttlMs === 'number' ? { ttlMs: o.ttlMs } : {}),
          ...(o.data === undefined ? {} : { data: o.data }),
        });
      }
      default:
        throw invalid(`db has no operation "${op}"`);
    }
  },
};
