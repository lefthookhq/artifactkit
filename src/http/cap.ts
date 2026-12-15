/**
 * Driving adapter: the capability surface and the data surface (ADR 0007).
 *
 *   GET  /api/artifacts/{id}/cap                   what this viewer can run (the chrome's manifest)
 *   POST /api/artifacts/{id}/cap/{cap}             one capability call { op, args } -> { result }
 *   GET  /api/artifacts/{id}/cap/events            what changed since a cursor, for THIS viewer (`events` is reserved)
 *   GET  /api/artifacts/{id}/data/{path}           a document (even segments) or a collection (odd)
 *   PUT|PATCH|DELETE /api/artifacts/{id}/data/{path}   set | update | delete one document
 *   POST /api/artifacts/{id}/data                  { ops: [...] } a batch, at most 50
 *
 * `/api/v1/…` is accepted as an alias for every route, so clients can pin to the versioned prefix the
 * ADR names while existing unversioned callers keep working.
 *
 * WHO is calling is decided here and nowhere else: a `PrincipalDirectory` resolves the session when the
 * deployment wired one; otherwise the deployment's `AuthPolicy` identifies the caller, who is then the
 * owner or whoever the grants name. A share-link visitor with no session is anonymous (`viewer` only).
 * `as_level` (query or `x-artifactkit-as-level`) can only narrow, so an owner can test what a
 * contributor sees but cannot raise anyone.
 */

import { asArtifactId } from '../domain/artifact/artifact.ts';
import { CONTRACT } from '../domain/capability/registry.ts';
import { forbidden, invalid } from '../domain/errors.ts';
import { isLevel, type Level } from '../domain/level/level.ts';
import type { Principal as DomainPrincipal, ViewerSession } from '../domain/principal.ts';
import type { Deps } from '../application/artifacts.ts';
import { getArtifactMeta } from '../application/artifacts.ts';
import { dbActorOf } from '../application/capabilities/db.ts';
import type { CapabilityService } from '../application/capabilities/service.ts';
import type { AuthPolicy } from '../mcp/auth.ts';
import { accessFor } from '../domain/db/rules.ts';
import { parseSegments } from '../domain/db/path.ts';
import { readActivity } from './events.ts';
import { resolveActivity } from '../application/events.ts';
import { errorResponse, fail, json } from './json.ts';
import { assertWritesOpen } from '../application/write-gate.ts';

export interface CapRoutesOptions {
  readonly deps: Deps;
  readonly auth: AuthPolicy;
  readonly service: CapabilityService;
}

const CAP = /^\/api\/artifacts\/([^/]+)\/cap(?:\/([^/]+))?$/;
const DATA = /^\/api\/artifacts\/([^/]+)\/data(?:\/(.+))?$/;

export const isCapabilityPath = (path: string): boolean => CAP.test(path) || DATA.test(path);

/** Strip the versioned prefix so one route table serves both spellings. */
export const unversioned = (path: string): string => path.replace(/^\/api\/v1\//, '/api/');

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.json().catch(() => null)) as unknown;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Expected a JSON object body');
  return body as Record<string, unknown>;
}

export function createCapabilityRoutes(options: CapRoutesOptions) {
  const { deps, auth, service } = options;

  /** Resolve the caller, or throw `forbidden`. Returns null principal for a share-link visitor. */
  async function viewerOf(request: Request, artifactId: string): Promise<{ principal: DomainPrincipal | null; viaLink: boolean }> {
    const url = new URL(request.url);
    const shareToken = request.headers.get('x-artifactkit-share') ?? url.searchParams.get('share') ?? undefined;
    const session: ViewerSession = {
      ...(request.headers.get('authorization') ? { authorization: request.headers.get('authorization') as string } : {}),
      ...(request.headers.get('cookie') ? { cookie: request.headers.get('cookie') as string } : {}),
      ...(shareToken ? { shareToken } : {}),
    };

    let viaLink = false;
    if (shareToken) {
      // The link must belong to THIS artifact and still be the live one, or it is just a string.
      const meta = await getArtifactMeta(deps, artifactId);
      viaLink = meta.shareToken === shareToken && (await deps.store.resolveShare(shareToken)) === artifactId;
    }

    if (deps.caps?.directory) {
      const principal = await deps.caps.directory.resolve(session);
      if (principal || viaLink) return { principal, viaLink };
      throw forbidden('Sign in to use this artifact');
    }
    try {
      const identified = await auth.authenticate({ ...(session.authorization ? { authorization: session.authorization } : {}) });
      return { principal: { id: identified.id, guest: false }, viaLink };
    } catch (error) {
      if (viaLink) return { principal: null, viaLink };
      throw error;
    }
  }

  const asLevelOf = (request: Request): Level | undefined => {
    const raw = request.headers.get('x-artifactkit-as-level') ?? new URL(request.url).searchParams.get('as_level');
    if (raw === null) return undefined;
    if (!isLevel(raw)) throw invalid(`as_level is one of view, interact, admin, owner; got "${raw}"`);
    return raw;
  };

  /**
   * The activity cursor as one viewer may see it. The chrome polls this with the same credential it
   * calls capabilities with, which the API's own `/events` (the deployment's AuthPolicy) would refuse
   * for a directory or share-link viewer. Only the kinds a page reacts to are passed on, and no actor
   * ids; a document change is shown only if this viewer could read that path, so another person's
   * private subtree is not even named. The cursor still advances past what was held back.
   */
  function viewerActivity(ctx: Awaited<ReturnType<CapabilityService['context']>>, page: Awaited<ReturnType<typeof readActivity>>) {
    const actor = dbActorOf(ctx);
    if (!page.events.length) return page;
    const granted = new Set(service.manifest(ctx).map(entry => entry.name));
    const events: unknown[] = [];
    for (const record of page.events as { event: { type: string; path?: string } & Record<string, unknown> }[]) {
      const { type, path } = record.event;
      if (granted.has('comments') && type.startsWith('comment.')) {
        // The chrome can re-read the authorized list. No thread identifiers, bodies or authors are needed here.
        events.push({ ...record, event: { type } });
        continue;
      }
      const shown =
        type === 'artifact.published' || type === 'artifact.updated'
          ? true
          : granted.has('db') && type === 'artifact.data.changed' && typeof path === 'string'
            ? accessFor(actor.rules, parseSegments(path), { id: actor.principalId, level: actor.level }).read
            : false;
      if (!shown) continue;
      const { by: _by, ...event } = record.event;
      events.push({ ...record, event });
    }
    return { events, cursor: page.cursor };
  }

  return async function handle(request: Request, rawPath: string): Promise<Response | null> {
    const path = unversioned(rawPath);
    const method = request.method.toUpperCase();
    try {
      const cap = CAP.exec(path);
      if (cap?.[1]) {
        const artifactId = asArtifactId(cap[1]);
        const asLevel = asLevelOf(request);
        const viewerContext = async () => {
          const who = await viewerOf(request, artifactId);
          return service.context({ artifactId, principal: who.principal, viaLink: who.viaLink, ...(asLevel ? { asLevel } : {}) });
        };
        const ctx = await viewerContext();

        if (cap[2] === 'events') {
          if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET only');
          const params = new URL(request.url).searchParams;
          const reader = await resolveActivity(deps);
          if (!reader) return fail(501, 'unsupported', 'This deployment keeps no event log');
          const page = await readActivity(reader, artifactId, params);
          // A share or grant can be withdrawn while a long poll waits for its answer.
          return json(viewerActivity(Number(params.get('wait')) > 0 ? await viewerContext() : ctx, page));
        }
        if (!cap[2]) {
          if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET only');
          const entries = service.manifest(ctx);
          const live = entries.some(entry => entry.name === 'db') && Boolean(await resolveActivity(deps));
          const manifest = entries.map(entry => entry.name === 'db' ? { ...entry, live } : entry);
          return json({ contract: ctx.meta.contract ?? CONTRACT, level: ctx.level, comment: ctx.comment, version: ctx.meta.version, manifest });
        }
        if (method !== 'POST') return fail(405, 'method_not_allowed', 'POST { op, args }');
        const body = await readBody(request);
        if (typeof body.op !== 'string') throw invalid('op is required');
        const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
        return json({ result: (await service.call(ctx, decodeURIComponent(cap[2]), body.op, args)) ?? null });
      }

      const data = DATA.exec(path);
      if (data?.[1]) {
        const db = service.db;
        if (!db) return fail(501, 'unsupported', 'This deployment has no document store wired for db');
        const artifactId = asArtifactId(data[1]);
        const who = await viewerOf(request, artifactId);
        const asLevel = asLevelOf(request);
        const ctx = await service.context({ artifactId, principal: who.principal, viaLink: who.viaLink, ...(asLevel ? { asLevel } : {}) });
        const actor = dbActorOf(ctx);
        // An anonymous share-link visitor is refused by the db itself; that refusal comes first, so the gate
        // never tells an unauthenticated caller about the pause.
        const gateDataWrite = async () => {
          if (ctx.principal !== null) await assertWritesOpen(deps, 'data_write', ctx.principal.id);
        };
        const docPath = data[2] ? decodeURIComponent(data[2]) : '';
        const params = new URL(request.url).searchParams;
        const ifVersion = (value: unknown): number | null | undefined => (value === undefined ? undefined : value === null ? null : Number(value));

        if (!docPath) {
          if (method !== 'POST') return fail(405, 'method_not_allowed', 'POST { ops: [...] } to batch; use /data/{path} for one document');
          await gateDataWrite();
          const body = await readBody(request);
          if (!Array.isArray(body.ops)) throw invalid('ops is an array of { op: set|update|delete, path, data?, ifVersion? }');
          return json(
            await db.batch(
              actor,
              body.ops.map((raw) => {
                const o = raw as { op?: string; path?: string; data?: unknown; ifVersion?: unknown };
                if ((o.op !== 'set' && o.op !== 'update' && o.op !== 'delete') || typeof o.path !== 'string') {
                  throw invalid('Each op is { op: set|update|delete, path, data?, ifVersion? }');
                }
                const v = ifVersion(o.ifVersion);
                return o.op === 'delete'
                  ? { op: 'delete' as const, path: o.path, ...(typeof v === 'number' ? { ifVersion: v } : {}) }
                  : { op: o.op, path: o.path, data: o.data, ...(v === undefined ? {} : { ifVersion: v }) };
              }),
            ),
          );
        }

        const segments = docPath.split('/').filter(Boolean).length;
        if (method === 'GET') {
          if (segments % 2 === 1) {
            const query: Record<string, unknown> = {};
            if (params.get('where')) query.where = JSON.parse(params.get('where') as string);
            if (params.get('orderBy')) query.orderBy = { field: params.get('orderBy'), dir: params.get('dir') ?? 'asc' };
            if (params.get('limit')) query.limit = Number(params.get('limit'));
            if (params.get('cursor')) query.cursor = JSON.parse(params.get('cursor') as string);
            return json(await db.query(actor, docPath, query));
          }
          const read = await db.get(actor, docPath);
          return read.exists ? json(read) : fail(404, 'not_found', 'No such document', { path: docPath });
        }
        if (method === 'PUT' || method === 'PATCH') {
          await gateDataWrite();
          const body = await readBody(request);
          const v = ifVersion(body.ifVersion);
          const options = v === undefined ? {} : { ifVersion: v };
          return json(method === 'PUT' ? await db.set(actor, docPath, body.data, options) : await db.update(actor, docPath, body.data, options), 200);
        }
        if (method === 'DELETE') {
          await gateDataWrite();
          const v = params.get('ifVersion');
          return json(await db.delete(actor, docPath, v === null ? {} : { ifVersion: Number(v) }));
        }
        return fail(405, 'method_not_allowed', 'GET, PUT, PATCH or DELETE');
      }
      return null;
    } catch (error) {
      return errorResponse(error);
    }
  };
}
