import { COMMENT_HOST_CHANNEL, MAX_ANCHORS, isPickerMessage, type AnchorRect, type CommentAnchor } from './comment-protocol.ts';

export interface CommentHostOptions {
  frame: () => Window | null;
  onAnchors?: (anchors: readonly CommentAnchor[]) => void;
  onSelect?: (anchor: CommentAnchor, rect?: AnchorRect) => void;
  onCancel?: () => void;
  /** Viewport rectangles (in the frame) of the anchors passed to `track`, re-sent as the frame scrolls, resizes or changes. */
  onRects?: (rects: ReadonlyMap<string, AnchorRect>) => void;
}
/** The mounted frame is the trust boundary; the session prevents messages from an older document. */
export function createCommentHost(options: CommentHostOptions) {
  let session = crypto.randomUUID();
  let alive = true;
  let tracked: readonly string[] = [];
  let highlighted = false;
  const send = (value: Record<string, unknown>) => {
    if (alive) options.frame()?.postMessage({ channel: COMMENT_HOST_CHANNEL, v: 1, session, ...value }, '*');
  };
  // A new document or session starts with nothing tracked, so tracking is re-sent after every connect.
  const hello = () => { send({ type: 'connect' }); if (tracked.length) send({ type: 'track', ids: tracked }); };
  return {
    connect() { hello(); },
    reset() { session = crypto.randomUUID(); highlighted = false; options.onAnchors?.([]); options.onRects?.(new Map()); hello(); },
    setMode(enabled: boolean) { send({ type: 'mode', enabled }); },
    focus(id: string) { send({ type: 'focus', id }); },
    rescan() { send({ type: 'rescan' }); },
    /** Ask the frame for the rectangles of these anchors. An empty list stops tracking. Sent only when it changes. */
    track(ids: readonly string[]) {
      const next = [...new Set(ids)].slice(0, MAX_ANCHORS);
      if (next.length === tracked.length && next.every((id, i) => id === tracked[i])) return;
      tracked = next; send({ type: 'track', ids: next });
      if (!next.length) options.onRects?.(new Map());
    },
    /** Outline one block in the frame without scrolling it into view. null clears it. */
    highlight(id: string | null) {
      if (id === null && !highlighted) return;
      highlighted = id !== null; send({ type: 'highlight', id });
    },
    onMessage(event: MessageEvent) {
      if (!alive || !options.frame() || event.source !== options.frame() || !isPickerMessage(event.data)) return;
      const message = event.data;
      if (message.type === 'ready') { hello(); return; }
      if (message.session !== session) return;
      if (message.type === 'anchors') options.onAnchors?.(message.anchors);
      else if (message.type === 'anchor-rects') {
        // Only ids the host asked about: anything else from the frame is dropped, not forwarded.
        const wanted = new Set(tracked);
        if (wanted.size) options.onRects?.(new Map(Object.entries(message.rects).filter(([id]) => wanted.has(id))));
      }
      else if (message.type === 'selected') options.onSelect?.(message.anchor, message.rect);
      else options.onCancel?.();
    },
    destroy() {
      send({ type: 'mode', enabled: false });
      if (tracked.length) { tracked = []; send({ type: 'track', ids: [] }); }
      if (highlighted) { highlighted = false; send({ type: 'highlight', id: null }); }
      alive = false;
    },
  };
}
