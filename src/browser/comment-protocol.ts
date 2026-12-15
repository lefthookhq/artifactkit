/** Messages are hints from untrusted HTML, never commands to write comments. */
export const COMMENT_CHANNEL = 'artifactkit.comments';
export const COMMENT_HOST_CHANNEL = 'artifactkit.comments.host';
export const MAX_ANCHORS = 1500;
export interface CommentAnchor { id: string; kind: string; text: string }
/** Viewport coordinates of the picked element, in the artifact frame. Optional: older pickers omit it. */
export interface AnchorRect { x: number; y: number; width: number; height: number }
/**
 * Viewport rectangles of tracked anchors, keyed by anchor id. Sent only for ids the host asked for with `track`.
 * Opt-in: a host that never tracks never receives one.
 */
export type AnchorRects = Record<string, AnchorRect>;
export type PickerMessage =
  | { channel: typeof COMMENT_CHANNEL; v: 1; type: 'ready' }
  | { channel: typeof COMMENT_CHANNEL; v: 1; session: string; type: 'anchors'; anchors: CommentAnchor[] }
  | { channel: typeof COMMENT_CHANNEL; v: 1; session: string; type: 'selected'; anchor: CommentAnchor; rect?: AnchorRect }
  | { channel: typeof COMMENT_CHANNEL; v: 1; session: string; type: 'anchor-rects'; rects: AnchorRects }
  | { channel: typeof COMMENT_CHANNEL; v: 1; session: string; type: 'cancelled' };
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
export function isCommentAnchor(value: unknown): value is CommentAnchor {
  if (!record(value)) return false;
  return typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200 &&
    typeof value.kind === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value.kind) &&
    value.id.startsWith(`${value.kind}:`) && typeof value.text === 'string' && value.text.length <= 160;
}
function isAnchorRect(value: unknown): value is AnchorRect {
  if (!record(value)) return false;
  const nums = [value.x, value.y, value.width, value.height];
  return nums.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 100000) &&
    (value.width as number) >= 0 && (value.height as number) >= 0;
}
/** Anchor id as the picker mints it: `<kind>:<hash>:<n>`. The kind pattern also rules out `__proto__` and friends. */
function isAnchorId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && /^[a-z][a-z0-9-]{0,31}:/.test(value);
}
function isRectMap(value: unknown): value is AnchorRects {
  if (!record(value) || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length <= MAX_ANCHORS && keys.every(key => isAnchorId(key) && isAnchorRect(value[key]));
}
/** Host to frame `track` ids: bounded, strings only. Shared by the host and the picker's own check. */
export function isTrackList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_ANCHORS && value.every(id => typeof id === 'string' && isAnchorId(id));
}
export function isPickerMessage(value: unknown): value is PickerMessage {
  if (!record(value) || value.channel !== COMMENT_CHANNEL || value.v !== 1) return false;
  if (value.type === 'ready') return true;
  if (typeof value.session !== 'string' || value.session.length < 1 || value.session.length > 64) return false;
  if (value.type === 'cancelled') return true;
  if (value.type === 'anchor-rects') return isRectMap(value.rects);
  if (value.type === 'selected') return isCommentAnchor(value.anchor) && (value.rect === undefined || isAnchorRect(value.rect));
  return value.type === 'anchors' && Array.isArray(value.anchors) && value.anchors.length <= MAX_ANCHORS &&
    value.anchors.every(isCommentAnchor) && new Set(value.anchors.map(a => a.id)).size === value.anchors.length;
}
