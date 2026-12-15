import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountVersionShelf, VERSION_SHELF_CSS, type VersionShelfEntry } from '../src/browser/version-shelf.ts';

const versions: VersionShelfEntry[] = [
  { id: 'v3', version: 3, createdAt: '2026-03-03T12:00:00Z', author: { name: 'Verified Editor', confirmed: true }, summary: 'A useful summary', miniature: { accent: '#aa55cc', blocks: 7 } },
  { id: 'v2', version: 2, createdAt: '2026-03-02T12:00:00Z', author: { name: 'Unverified Claim', confirmed: false }, summary: '<img src=x onerror=alert(1)>' },
  { id: 'current', version: 4, createdAt: '2026-03-04T12:00:00Z' },
];

test('version shelf selects previous version, uses text-only miniatures and restores focus and frame state', () => {
  const dom = new JSDOM('<!doctype html><button id="history">History</button><main id="doc" style="transform:rotate(1deg);opacity:.9"></main>', { pretendToBeVisual: true });
  const { document } = dom.window;
  const frame = document.querySelector<HTMLElement>('#doc')!;
  const opener = document.querySelector<HTMLButtonElement>('#history')!;
  const originalTransform = frame.style.transform;
  const selected: VersionShelfEntry[] = [];
  opener.focus();
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect: entry => selected.push(entry), container: document.body });
  const shadow = document.querySelector('[data-artifactkit-version-shelf]')!.shadowRoot!;
  const cards = shadow.querySelectorAll<HTMLButtonElement>('.card');
  assert.equal(cards.length, 2, 'current and malformed future version are excluded');
  assert.match(cards[0]!.getAttribute('aria-label')!, /by Verified Editor/);
  assert.doesNotMatch(cards[1]!.getAttribute('aria-label')!, /Unverified Claim/);
  assert.doesNotMatch(cards[1]!.textContent!, /Unverified Claim|Author not confirmed/);
  assert.equal(cards[1]!.querySelector('.summary')!.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(cards[1]!.querySelector('img'), null, 'summary content remains plain text');
  assert.equal(cards[0]!.querySelectorAll('.mini-bar').length, 7);
  ui.open();
  assert.equal(frame.inert, true);
  assert.equal(frame.getAttribute('aria-hidden'), 'true');
  assert.notEqual(frame.style.transform, originalTransform);
  assert.equal(document.activeElement?.getAttribute('data-artifactkit-version-shelf') !== null, true);
  cards[0]!.click();
  assert.equal(selected[0], versions[0]);
  assert.equal(frame.style.transform, originalTransform);
  assert.equal(frame.style.opacity, '0.9');
  assert.equal(frame.inert, false);
  assert.equal(frame.hasAttribute('inert'), false);
  assert.equal(frame.hasAttribute('aria-hidden'), false);
  assert.equal(document.activeElement, opener);
  ui.destroy();
  assert.equal(document.querySelector('[data-artifactkit-version-shelf]'), null);
  dom.window.close();
});

test('version shelf supports external triggers, Escape, live list updates and host CSS URLs', () => {
  const dom = new JSDOM('<!doctype html><button id="host-trigger">Open</button><article id="doc"></article>', { pretendToBeVisual: true });
  const { document } = dom.window;
  const trigger = document.querySelector<HTMLButtonElement>('#host-trigger')!;
  const frame = document.querySelector<HTMLElement>('#doc')!;
  trigger.focus();
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {}, trigger: false, styleHref: '/version-shelf.css' });
  const shadow = document.querySelector('[data-artifactkit-version-shelf]')!.shadowRoot!;
  assert.equal(shadow.querySelector('link')?.getAttribute('href'), '/version-shelf.css');
  ui.updateVersions([]);
  assert.equal(shadow.querySelector('.empty')?.textContent, 'No earlier versions are available.');
  ui.open();
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(frame.inert, false);
  assert.equal(document.activeElement, trigger, 'close restores focus to the external opener');
  assert.match(VERSION_SHELF_CSS, /prefers-reduced-motion/);
  ui.destroy(); dom.window.close();
});
