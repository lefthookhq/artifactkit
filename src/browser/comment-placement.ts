/** Pure geometry for the margin-widget card. No DOM: everything is viewport pixels, so it is unit-testable. */
export interface Box { left: number; top: number; right: number; bottom: number }
export type CardSide = 'right' | 'left';
export type CardPlacementKind = 'side' | 'opposite' | 'below' | 'above' | 'overlap';

export interface CardPlacementInput {
  /** The marker the card belongs to. */
  marker: Box;
  /** The commented block, or null for page and "not on this version" cards, which have no block. */
  block: Box | null;
  /** Where the card may be: the viewer area, already inset from the edges. */
  bounds: Box;
  /** The margin side the card prefers. */
  side: CardSide;
  /** Preferred card width. */
  width: number;
  /** The card's height with no height limit, i.e. its content height. */
  naturalHeight: number;
  /** Space left between the card and the marker (sideways) or the block (above and below). Default 0 sideways, 4 vertically. */
  gap?: number;
  /** Narrowest a card is squeezed to before another position is tried. Default 200. */
  minWidth?: number;
  /** Tallest a card gets, however big the viewport. Default 560. */
  maxHeightCap?: number;
}
export interface CardPlacement { left: number; top: number; width: number; height: number; maxHeight: number; placement: CardPlacementKind }

const intersects = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

/**
 * Where a thread card goes. In order of preference:
 * 1. on the preferred margin side of the marker (to the right of it for `side: 'right'`), squeezed down to `minWidth` before anything else;
 * 2. on the other side, only when that does not cover the block;
 * 3. below the block, then above it;
 * 4. as a last resort, clamped on the preferred side even if it overlaps.
 * The card is always inside `bounds`; it is at most the viewer height (capped), and taller content scrolls inside it.
 */
export function placeCard(input: CardPlacementInput): CardPlacement {
  const { marker, block, bounds, side } = input;
  const gap = input.gap ?? 0, vgap = input.gap ?? 4, cap = input.maxHeightCap ?? 560;
  const boundsWidth = Math.max(0, bounds.right - bounds.left), boundsHeight = Math.max(0, bounds.bottom - bounds.top);
  const width = Math.max(0, Math.min(input.width, boundsWidth));
  const minWidth = Math.min(input.minWidth ?? 200, width);
  const maxHeight = Math.floor(Math.min(cap, boundsHeight));
  const height = Math.max(0, Math.min(Math.ceil(input.naturalHeight), maxHeight));
  // The returned maxHeight is the height the position was computed for, so the rendered card can never outgrow it.
  const result = (left: number, top: number, w: number, h: number, placement: CardPlacementKind): CardPlacement =>
    ({ left: Math.round(left), top: Math.round(top), width: Math.round(w), height: Math.ceil(h), maxHeight: Math.ceil(h), placement });
  const free = (card: Box) => !block || !intersects(card, block);

  // Beside the marker: vertical start at the marker, slid up when it would run off the bottom.
  const sideTop = clamp(marker.top, bounds.top, bounds.bottom - height);
  const beside = (toRight: boolean) => {
    const space = toRight ? bounds.right - marker.right - gap : marker.left - gap - bounds.left;
    const w = Math.min(width, space);
    if (w < minWidth || w <= 0) return null;
    const left = toRight ? marker.right + gap : marker.left - gap - w;
    return { left, w, box: { left, top: sideTop, right: left + w, bottom: sideTop + height } };
  };
  const preferred = beside(side === 'right'), opposite = beside(side !== 'right');
  if (preferred && free(preferred.box)) return result(preferred.left, sideTop, preferred.w, height, 'side');
  if (opposite && free(opposite.box)) return result(opposite.left, sideTop, opposite.w, height, 'opposite');

  // No room in the margin: stack the card under (then over) the block, lined up with the marker.
  const left = clamp(side === 'right' ? marker.right - width : marker.left, bounds.left, bounds.right - width);
  const minVertical = Math.min(height, 140);
  const belowTop = (block ? block.bottom : marker.bottom) + vgap, belowRoom = bounds.bottom - belowTop;
  if (belowRoom >= minVertical && belowRoom > 0) {
    const h = Math.min(height, Math.floor(belowRoom));
    return result(left, belowTop, width, h, 'below');
  }
  const aboveBottom = (block ? block.top : marker.top) - vgap, aboveRoom = aboveBottom - bounds.top;
  if (aboveRoom >= minVertical && aboveRoom > 0) {
    const h = Math.min(height, Math.floor(aboveRoom));
    return result(left, aboveBottom - h, width, h, 'above');
  }
  const fallbackLeft = clamp(side === 'right' ? marker.right + gap : marker.left - gap - width, bounds.left, bounds.right - width);
  return result(fallbackLeft, sideTop, width, height, 'overlap');
}
