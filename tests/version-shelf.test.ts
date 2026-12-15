import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountVersionShelf, VERSION_SHELF_CSS, type VersionShelfEntry } from '../src/browser/version-shelf.ts';
import { mountViewerControls } from '../src/browser/viewer-controls.ts';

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

test('version shelf captures host frame state when opened and leaves unopened host state alone on destroy', () => {
  const dom = new JSDOM('<!doctype html><button id="launcher">Open</button><main id="doc"></main>', { pretendToBeVisual: true });
  const { document } = dom.window;
  const frame = document.querySelector<HTMLElement>('#doc')!;
  const launcher = document.querySelector<HTMLButtonElement>('#launcher')!;
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });

  frame.style.transform = 'rotate(5deg)'; frame.style.opacity = '0.6'; frame.style.transition = 'opacity 2s';
  frame.style.filter = 'grayscale(1)'; frame.style.transformOrigin = 'left';
  frame.setAttribute('inert', ''); frame.inert = true; frame.setAttribute('aria-hidden', 'false');
  launcher.focus();
  ui.open(); ui.close();
  assert.equal(frame.style.transform, 'rotate(5deg)');
  assert.equal(frame.style.opacity, '0.6');
  assert.equal(frame.style.filter, 'grayscale(1)');
  assert.equal(frame.style.transformOrigin, 'left');
  assert.equal(frame.inert, true);
  assert.equal(frame.hasAttribute('inert'), true);
  assert.equal(frame.getAttribute('aria-hidden'), 'false');
  ui.destroy();
  assert.equal(frame.style.transition, 'opacity 2s');

  const neverOpened = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });
  frame.style.transform = 'scale(.7)'; frame.setAttribute('aria-hidden', 'host-value');
  neverOpened.destroy();
  assert.equal(frame.style.transform, 'scale(0.7)');
  assert.equal(frame.getAttribute('aria-hidden'), 'host-value');
  dom.window.close();
});

test('version shelf restores focus to built-in and viewer-controls launchers across shadow roots', () => {
  const dom = new JSDOM('<!doctype html><main id="doc"></main>', { pretendToBeVisual: true });
  const { document } = dom.window;
  const frame = document.querySelector<HTMLElement>('#doc')!;
  const shelf = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });
  const shelfRoot = document.querySelector('[data-artifactkit-version-shelf]')!;
  const builtInTrigger = shelfRoot.shadowRoot!.querySelector<HTMLButtonElement>('.trigger')!;
  builtInTrigger.focus(); builtInTrigger.click(); shelf.close();
  assert.equal(shelfRoot.shadowRoot!.activeElement, builtInTrigger);
  shelf.destroy();

  let controlledShelf: ReturnType<typeof mountVersionShelf>;
  const controls = mountViewerControls({
    container: document.body,
    actions: { history: { label: 'History', onClick: () => controlledShelf.open() } },
  });
  controlledShelf = mountVersionShelf({ frame, currentVersion: 4, versions, trigger: false, onSelect() {} });
  controls.expand();
  const controlsRoot = controls.element.shadowRoot!;
  const history = controlsRoot.querySelector<HTMLButtonElement>('[data-action="history"]')!;
  const launcher = controlsRoot.querySelector<HTMLButtonElement>('.ak-viewer-launcher')!;
  history.click(); controlledShelf.close();
  assert.equal(controlsRoot.activeElement, launcher, 'returns to the actual launcher, not its shadow host');
  controlledShelf.destroy(); controls.destroy(); dom.window.close();
});

test('live updates keep focus on the selected version or Close if removed', () => {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
  const frame = dom.window.document.querySelector('main')!;
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });
  ui.open();
  const shadow = dom.window.document.querySelector('[data-artifactkit-version-shelf]')!.shadowRoot!;
  shadow.querySelectorAll<HTMLButtonElement>('.card')[1]!.focus();
  ui.updateVersions([versions[1]!]);
  assert.equal(shadow.activeElement, shadow.querySelector('.card'));
  ui.updateVersions([]);
  assert.equal(shadow.activeElement, shadow.querySelector('.close'));
  ui.destroy();
  dom.window.close();
});

const withTimers = (run: () => void) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try { run(); } finally { mock.timers.reset(); }
};

test('delayed close cleanup never re-enables a frame another component made inert in the meantime', () => withTimers(() => {
  const dom = new JSDOM('<!doctype html><main id="doc"></main>', { pretendToBeVisual: true });
  const frame = dom.window.document.querySelector<HTMLElement>('#doc')!;
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });
  ui.open(); ui.close();
  assert.equal(frame.inert, false, 'restored once, at close time');
  // Another owner (the mobile comments panel) takes the frame during the close animation.
  frame.inert = true; frame.setAttribute('inert', ''); frame.setAttribute('aria-hidden', 'true');
  mock.timers.tick(460);
  assert.equal(frame.inert, true);
  assert.equal(frame.hasAttribute('inert'), true);
  assert.equal(frame.getAttribute('aria-hidden'), 'true');
  ui.destroy(); dom.window.close();
}));

test('reopening during the close animation snapshots the other owner, and the delayed cleanup only touches animation styles', () => withTimers(() => {
  const dom = new JSDOM('<!doctype html><main id="doc" style="opacity:.9"></main>', { pretendToBeVisual: true });
  const frame = dom.window.document.querySelector<HTMLElement>('#doc')!;
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });
  ui.open(); ui.close();
  assert.match(frame.style.transition, /transform/, 'animation-owned transition is set while closing');
  mock.timers.tick(460);
  assert.equal(frame.style.transition, '');
  assert.equal(frame.style.opacity, '0.9');
  ui.open(); ui.close();
  frame.style.transition = 'opacity 2s'; // the host changed it mid-animation
  mock.timers.tick(460);
  assert.equal(frame.style.transition, 'opacity 2s', 'a style the shelf no longer owns is left alone');
  ui.destroy(); dom.window.close();
}));

test('close leaves inert and aria-hidden alone when another component changed them while the shelf was open', () => {
  const dom = new JSDOM('<!doctype html><main id="doc"></main>', { pretendToBeVisual: true });
  const frame = dom.window.document.querySelector<HTMLElement>('#doc')!;
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions, onSelect() {} });
  ui.open();
  frame.setAttribute('aria-hidden', 'host-owned');
  ui.close();
  assert.equal(frame.getAttribute('aria-hidden'), 'host-owned');
  ui.destroy(); dom.window.close();
});

test('malformed host author and summary values do not break the shelf', () => {
  const dom = new JSDOM('<!doctype html><main id="doc"></main>', { pretendToBeVisual: true });
  const frame = dom.window.document.querySelector<HTMLElement>('#doc')!;
  const bad = [{ id: 'a', version: 1, createdAt: '2026-03-01T00:00:00Z', author: { confirmed: true }, summary: { toString: () => '<b>x</b>' } }] as unknown as VersionShelfEntry[];
  const ui = mountVersionShelf({ frame, currentVersion: 4, versions: bad, onSelect() {} });
  const card = dom.window.document.querySelector('[data-artifactkit-version-shelf]')!.shadowRoot!.querySelector('.card')!;
  assert.equal(card.querySelector('.author'), null);
  assert.equal(card.querySelector('.summary')!.textContent, 'Open this saved version to review its contents.');
  ui.destroy(); dom.window.close();
});
