/** Messages are hints from untrusted HTML, never commands to write comments. */
export const COMMENT_CHANNEL = 'artifactkit.comments';
export const COMMENT_HOST_CHANNEL = 'artifactkit.comments.host';
export const MAX_ANCHORS = 1500;
export interface CommentAnchor { id: string; kind: string; text: string }
/** Viewport coordinates of the picked element, in the artifact frame. Optional: older pickers omit it. */
export interface AnchorRect { x: number; y: number; width: number; height: number }
export type PickerMessage =
  | { channel: typeof COMMENT_CHANNEL; v: 1; type: 'ready' }
  | { channel: typeof COMMENT_CHANNEL; v: 1; session: string; type: 'anchors'; anchors: CommentAnchor[] }
  | { channel: typeof COMMENT_CHANNEL; v: 1; session: string; type: 'selected'; anchor: CommentAnchor; rect?: AnchorRect }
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
export function isPickerMessage(value: unknown): value is PickerMessage {
  if (!record(value) || value.channel !== COMMENT_CHANNEL || value.v !== 1) return false;
  if (value.type === 'ready') return true;
  if (typeof value.session !== 'string' || value.session.length < 1 || value.session.length > 64) return false;
  if (value.type === 'cancelled') return true;
  if (value.type === 'selected') return isCommentAnchor(value.anchor) && (value.rect === undefined || isAnchorRect(value.rect));
  return value.type === 'anchors' && Array.isArray(value.anchors) && value.anchors.length <= MAX_ANCHORS &&
    value.anchors.every(isCommentAnchor) && new Set(value.anchors.map(a => a.id)).size === value.anchors.length;
}
