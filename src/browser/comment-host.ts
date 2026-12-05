import { COMMENT_HOST_CHANNEL, isPickerMessage, type AnchorRect, type CommentAnchor } from './comment-protocol.ts';

export interface CommentHostOptions {
  frame: () => Window | null;
  onAnchors?: (anchors: readonly CommentAnchor[]) => void;
  onSelect?: (anchor: CommentAnchor, rect?: AnchorRect) => void;
  onCancel?: () => void;
}
/** The mounted frame is the trust boundary; the session prevents messages from an older document. */
export function createCommentHost(options: CommentHostOptions) {
  let session = crypto.randomUUID();
  let alive = true;
  const send = (value: Record<string, unknown>) => {
    if (alive) options.frame()?.postMessage({ channel: COMMENT_HOST_CHANNEL, v: 1, session, ...value }, '*');
  };
  return {
    connect() { send({ type: 'connect' }); },
    reset() { session = crypto.randomUUID(); options.onAnchors?.([]); send({ type: 'connect' }); },
    setMode(enabled: boolean) { send({ type: 'mode', enabled }); },
    focus(id: string) { send({ type: 'focus', id }); },
    rescan() { send({ type: 'rescan' }); },
    onMessage(event: MessageEvent) {
      if (!alive || !options.frame() || event.source !== options.frame() || !isPickerMessage(event.data)) return;
      const message = event.data;
      if (message.type === 'ready') { send({ type: 'connect' }); return; }
      if (message.session !== session) return;
      if (message.type === 'anchors') options.onAnchors?.(message.anchors);
      else if (message.type === 'selected') options.onSelect?.(message.anchor, message.rect);
      else options.onCancel?.();
    },
    destroy() { send({ type: 'mode', enabled: false }); alive = false; },
  };
}
