/**
 * `comments` in the chrome. The composer and anchoring need the shell's DOM and UI, which the page
 * cannot reach, so those operations go to the chrome's own hooks; `create`, `reply` and `resolve` go to
 * the server (and are refused there for a `composer_only` page).
 *
 * The page sends serialisable anchors (a selector path and a point) and the chrome decides how to
 * show its composer; nothing from the page is a command to write a comment as the viewer.
 */

import type { CapabilityProvider, SubscriptionSink } from '../host.ts';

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

export function createCommentsProvider(inner: CapabilityProvider, hooks: CommentsChromeHooks): CapabilityProvider {
  const unavailable = (what: string) => Object.assign(new Error(`${what} is not available in this viewer`), { code: 'unavailable' });
  return {
    async call(op, args) {
      switch (op) {
        case 'openComposer':
          return { opened: await hooks.openComposer(args as never) };
        case 'anchorFor':
          return args.anchor ?? null;
        case 'customAnchors.compose':
          if (!hooks.customAnchors?.compose) throw unavailable('Custom anchors');
          return { opened: await hooks.customAnchors.compose(args as never) };
        case 'customAnchors.open':
          if (!hooks.customAnchors?.open) throw unavailable('Custom anchors');
          await hooks.customAnchors.open(args as never);
          return null;
        case 'customAnchors.placed':
          hooks.customAnchors?.placed?.(args.map as never);
          return null;
        case 'customAnchors.exitMode':
          hooks.customAnchors?.exitMode?.();
          return null;
        default:
          return inner.call(op, args);
      }
    },
    subscribe(op, _args, sink) {
      if (op !== 'customAnchors' || !hooks.customAnchors) throw unavailable('Custom anchors');
      return hooks.customAnchors.attach(sink);
    },
  };
}
