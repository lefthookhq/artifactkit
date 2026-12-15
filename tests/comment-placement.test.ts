import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeCard, type Box, type CardPlacement } from '../src/browser/comment-placement.ts';

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height });
const cardBox = (p: CardPlacement): Box => box(p.left, p.top, p.width, p.height);
const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const inside = (inner: Box, outer: Box) => inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;
// The reported case: 1090px frame, content column on the left, empty margin on the right, marker beside the first paragraph.
const bounds = box(8, 8, 1074, 942);
const block = box(40, 178, 640, 60), marker = box(684, 178, 28, 28);

test('opens to the right of the marker, away from the block, and sizes to content', () => {
  const p = placeCard({ marker, block, bounds, side: 'right', width: 320, naturalHeight: 380 });
  assert.equal(p.placement, 'side'); assert.equal(p.left, marker.right); assert.equal(p.width, 320); assert.equal(p.height, 380); assert.equal(p.top, 178);
  assert.equal(overlaps(cardBox(p), block), false); assert.ok(inside(cardBox(p), bounds));
});

test('side left mirrors: the card opens to the left of a left-hand marker', () => {
  const m = box(10, 178, 28, 28), b = box(42, 178, 640, 60);
  const p = placeCard({ marker: m, block: b, bounds: box(8, 8, 1074, 942), side: 'left', width: 320, naturalHeight: 200 });
  // No room on the left (10px): it flips to the right only if that does not cover the block; here it does, so it goes below.
  assert.equal(p.placement, 'below'); assert.equal(overlaps(cardBox(p), b), false);
  const roomy = placeCard({ marker: box(400, 178, 28, 28), block: box(432, 178, 300, 60), bounds, side: 'left', width: 320, naturalHeight: 200 });
  assert.equal(roomy.placement, 'side'); assert.equal(roomy.left + roomy.width, 400);
  assert.equal(overlaps(cardBox(roomy), box(432, 178, 300, 60)), false);
});

test('squeezes before it flips, flips only when the margin is too narrow, and never covers the block', () => {
  const squeezed = placeCard({ marker: box(800, 100, 28, 28), block: box(40, 100, 756, 40), bounds, side: 'right', width: 320, naturalHeight: 200 });
  assert.equal(squeezed.placement, 'side'); assert.equal(squeezed.width, 1082 - 828, 'uses the room that is there');
  // 100px of room: too narrow, the other side is the block, so it moves below the block instead.
  const narrow = placeCard({ marker: box(954, 100, 28, 28), block: box(40, 100, 910, 40), bounds: box(8, 8, 1000, 942), side: 'right', width: 320, naturalHeight: 200 });
  assert.equal(narrow.placement, 'below'); assert.equal(overlaps(cardBox(narrow), box(40, 100, 910, 40)), false); assert.ok(inside(cardBox(narrow), box(8, 8, 1000, 942)));
  // A marker stacked down below a short block: flipping is allowed because the card then sits clear of the block.
  const flip = placeCard({ marker: box(954, 200, 28, 28), block: box(900, 100, 50, 20), bounds: box(8, 8, 1000, 942), side: 'right', width: 320, naturalHeight: 200 });
  assert.equal(flip.placement, 'opposite'); assert.equal(flip.left + flip.width, 954);
});

test('a block with no rectangle (page and orphan cards) flips freely and stays in bounds', () => {
  const p = placeCard({ marker: box(1040, 20, 28, 28), block: null, bounds, side: 'right', width: 320, naturalHeight: 100 });
  assert.equal(p.placement, 'opposite'); assert.ok(inside(cardBox(p), bounds));
});

test('taller than the viewer: max-height is tied to the viewer and the card scrolls inside it', () => {
  const p = placeCard({ marker, block, bounds, side: 'right', width: 320, naturalHeight: 5000 });
  assert.equal(p.height, 560); assert.equal(p.maxHeight, 560); assert.ok(inside(cardBox(p), bounds));
  const short = box(8, 8, 1074, 300);
  const q = placeCard({ marker: box(684, 100, 28, 28), block: box(40, 100, 640, 60), bounds: short, side: 'right', width: 320, naturalHeight: 5000 });
  assert.equal(q.height, 300); assert.equal(q.top, 8); assert.ok(inside(cardBox(q), short), 'never taller than the viewer');
});

test('near the bottom or top the card slides to stay inside', () => {
  const bottom = placeCard({ marker: box(684, 900, 28, 28), block: box(40, 900, 640, 40), bounds, side: 'right', width: 320, naturalHeight: 400 });
  assert.equal(bottom.top + bottom.height, bounds.bottom); assert.ok(inside(cardBox(bottom), bounds)); assert.equal(bottom.placement, 'side');
  const top = placeCard({ marker: box(684, -20, 28, 28), block: box(40, -20, 640, 40), bounds, side: 'right', width: 320, naturalHeight: 400 });
  assert.equal(top.top, bounds.top); assert.ok(inside(cardBox(top), bounds));
});

test('below-block placement falls back to above, and to an overlap only when nothing else fits', () => {
  const b = box(8, 700, 1000, 200), m = box(980, 700, 28, 28), tight = box(8, 8, 1000, 900);
  const above = placeCard({ marker: m, block: b, bounds: tight, side: 'right', width: 320, naturalHeight: 300 });
  assert.equal(above.placement, 'above'); assert.equal(overlaps(cardBox(above), b), false); assert.ok(inside(cardBox(above), tight));
  const full = box(8, 8, 1000, 900), huge = box(8, 8, 1000, 900);
  const last = placeCard({ marker: box(980, 300, 28, 28), block: huge, bounds: full, side: 'right', width: 320, naturalHeight: 300 });
  assert.equal(last.placement, 'overlap'); assert.ok(inside(cardBox(last), full));
});

test('degenerate bounds never produce a card larger than the viewer or NaN', () => {
  const tiny = box(8, 8, 150, 90);
  const p = placeCard({ marker: box(100, 20, 28, 28), block: box(10, 20, 90, 20), bounds: tiny, side: 'right', width: 320, naturalHeight: 400 });
  for (const n of [p.left, p.top, p.width, p.height, p.maxHeight]) assert.ok(Number.isFinite(n));
  assert.ok(p.width <= 150 && p.height <= 90 && inside(cardBox(p), tiny));
});

test('the returned max-height equals the height the position was computed for, above and below as well', () => {
  const tall = box(8, 8, 1000, 1000), b = box(8, 900, 1000, 100);
  const above = placeCard({ marker: box(980, 900, 28, 28), block: b, bounds: tall, side: 'right', width: 320, naturalHeight: 1000 });
  assert.equal(above.placement, 'above'); assert.equal(above.height, 560); assert.equal(above.maxHeight, above.height);
  assert.equal(overlaps(cardBox(above), b), false); assert.ok(above.top + above.maxHeight <= b.top, 'a card as tall as its max-height still clears the block');
  const below = placeCard({ marker: box(980, 20, 28, 28), block: box(8, 20, 1000, 40), bounds: tall, side: 'right', width: 320, naturalHeight: 3000 });
  assert.equal(below.placement, 'below'); assert.equal(below.maxHeight, below.height); assert.ok(below.top + below.maxHeight <= tall.bottom);
});
