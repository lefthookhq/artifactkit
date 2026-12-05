/**
 * `comments` in the chrome. The composer and anchoring need the shell's DOM and UI, which the page
 * cannot reach, so those operations go to the chrome's own hooks; `create`, `reply` and `resolve` go to
 * the server (and are refused there for a `composer_only` page).
 *
 * The page sends serialisable anchors (a selector path and a point) and the chrome decides how to
 * show its composer; nothing from the page is a command to write a comment as the viewer.
 */

import type { CapabilityProvider, SubscriptionSink } from '../host.ts';
import { relayed } from './cap-failure.ts';

export interface CommentsChromeHooks {
  /** Open the shell composer at an anchor. Resolve whether it opened. */
  openComposer(request: { anchor: { path: string; x: number; y: number }; quote?: string }): Promise<boolean>;
  /** Optional custom-anchor mode: the chrome pushes mode/threads/reveal through the sink. */
  customAnchors?: {
    attach(sink: SubscriptionSink): () => void;
    compose?(request: { anchor: string; at: { x: number; y: number }; opts?: Record<string, unknown> }): Promise<boolean>;
    open?(request: { id: string; at: { x: number; y: number } }): Promise<void>;
    placed?(map: Record<string, { x: number; y: number }>): void;
    exitMode?(): void;
  };
}

const invalid = (message: string) => relayed({ code: 'invalid', message });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const point = (v: unknown, what: string): { x: number; y: number } => {
  if (!isRecord(v) || typeof v.x !== 'number' || typeof v.y !== 'number' || !Number.isFinite(v.x) || !Number.isFinite(v.y)) throw invalid(`${what} needs a point {x, y} of finite numbers`);
  return { x: v.x, y: v.y };
};
const text = (v: unknown, what: string, max: number): string => {
  if (typeof v !== 'string' || v.length > max) throw invalid(`${what} must be a string of at most ${max} characters`);
  return v;
};
/** The same shape the page sends (`compat.ts`'s `anchorFor`): a selector path and a point. */
const anchorOf = (v: unknown): { path: string; x: number; y: number } => {
  if (!isRecord(v)) throw invalid('anchor must be {path, x, y}');
  return { path: text(v.path, 'anchor.path', 200), ...point(v, 'anchor') };
};
const MAX_PLACED = 500;

export function createCommentsProvider(inner: CapabilityProvider, hooks: CommentsChromeHooks): CapabilityProvider {
  const unavailable = (what: string) => Object.assign(new Error(`${what} is not available in this viewer`), { code: 'unavailable' });
  // The page is untrusted and these arguments go to the shell's own UI, so each is checked before a hook
  // sees it. Everything the page-facing namespace does not send is refused here too, not forwarded: the
  // default branch below used to hand any other op straight to the server.
  return {
    async call(op, args) {
      switch (op) {
        case 'openComposer': {
          const anchor = anchorOf(args.anchor);
          const quote = args.quote === undefined ? undefined : text(args.quote, 'quote', 160);
          return { opened: await hooks.openComposer({ anchor, ...(quote === undefined ? {} : { quote }) }) };
        }
        case 'anchorFor':
          return args.anchor === undefined ? null : anchorOf(args.anchor);
        case 'customAnchors.compose': {
          const anchor = text(args.anchor, 'anchor', 200);
          const at = point(args.at, 'at');
          if (args.opts !== undefined && !isRecord(args.opts)) throw invalid('opts must be an object');
          if (!hooks.customAnchors?.compose) throw unavailable('Custom anchors');
          return { opened: await hooks.customAnchors.compose({ anchor, at, ...(args.opts === undefined ? {} : { opts: args.opts as Record<string, unknown> }) }) };
        }
        case 'customAnchors.open': {
          const id = text(args.id, 'id', 200);
          const at = point(args.at, 'at');
          if (!hooks.customAnchors?.open) throw unavailable('Custom anchors');
          await hooks.customAnchors.open({ id, at });
          return null;
        }
        case 'customAnchors.placed': {
          if (!isRecord(args.map)) throw invalid('map must be an object of points');
          const entries = Object.entries(args.map);
          if (entries.length > MAX_PLACED) throw invalid(`map holds at most ${MAX_PLACED} anchors`);
          const map: Record<string, { x: number; y: number }> = {};
          for (const [key, value] of entries) map[text(key, 'map key', 200)] = point(value, `map["${key.slice(0, 20)}"]`);
          hooks.customAnchors?.placed?.(map);
          return null;
        }
        case 'customAnchors.exitMode':
          hooks.customAnchors?.exitMode?.();
          return null;
        case 'create':
        case 'reply':
        case 'resolve':
          return inner.call(op, args);
        default:
          throw relayed({ code: 'capability_removed', message: `comments has no operation "${op}"` });
      }
    },
    subscribe(op, _args, sink) {
      if (op !== 'customAnchors' || !hooks.customAnchors) throw unavailable('Custom anchors');
      return hooks.customAnchors.attach(sink);
    },
  };
}
