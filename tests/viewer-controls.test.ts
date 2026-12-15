import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountViewerControls, VIEWER_CONTROLS_CSS } from '../src/browser/viewer-controls.ts';

test('viewer controls show only supplied actions and call the host callback', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  const calls: string[] = [];
  const ui = mountViewerControls({ document: dom.window.document, actions: {
    comments: { onClick: () => calls.push('comments') },
    share: { label: 'Copy link', onClick: () => calls.push('share') },
  } });
  const shadow = ui.element.shadowRoot!;
  const launcher = shadow.querySelector<HTMLButtonElement>('.ak-viewer-launcher')!;
  assert.equal(launcher.textContent?.trim(), 'View');
  assert.equal(shadow.querySelectorAll('[data-action]').length, 2);
  assert.deepEqual(Array.from(shadow.querySelectorAll('[data-action]'), el => el.textContent), ['Comments', 'Copy link']);
  launcher.click(); assert.equal(launcher.getAttribute('aria-expanded'), 'true');
  shadow.querySelector<HTMLButtonElement>('[data-action="share"]')!.click();
  assert.deepEqual(calls, ['share']);
  assert.equal(shadow.querySelector<HTMLElement>('.ak-viewer-actions')!.hidden, true, 'action use collapses the menu');
  ui.destroy(); assert.equal(dom.window.document.querySelector('[data-artifactkit-viewer-controls]'), null);
  dom.window.close();
});

test('keyboard Escape returns focus and absent actions cannot appear', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  const ui = mountViewerControls({ document: dom.window.document, actions: {} });
  const shadow = ui.element.shadowRoot!, launcher = shadow.querySelector<HTMLButtonElement>('.ak-viewer-launcher')!;
  assert.equal(shadow.querySelectorAll('[data-action]').length, 0);
  launcher.click(); assert.equal(shadow.querySelector<HTMLElement>('.ak-viewer-actions')!.hidden, true);
  ui.destroy();

  const populated = mountViewerControls({ document: dom.window.document, actions: { history: { onClick() {} }, open: { onClick() {} } } });
  const populatedShadow = populated.element.shadowRoot!, trigger = populatedShadow.querySelector<HTMLButtonElement>('.ak-viewer-launcher')!;
  trigger.click(); const history = populatedShadow.querySelector<HTMLButtonElement>('[data-action="history"]')!; history.focus();
  const tab = new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  populatedShadow.querySelector<HTMLButtonElement>('[data-action="open"]')!.dispatchEvent(tab);
  assert.equal(tab.defaultPrevented, false, 'Tab can leave the final action instead of cycling inside the pill');
  history.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(populatedShadow.querySelector<HTMLElement>('.ak-viewer-actions')!.hidden, true);
  assert.equal(populatedShadow.activeElement, trigger);
  populated.destroy(); dom.window.close();
});

test('stylesheet URL and nonce modes support strict style policies', () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const linked = mountViewerControls({ document: dom.window.document, styleHref: '/controls.css', actions: { close: { onClick() {} } } });
  assert.equal(linked.element.shadowRoot!.querySelector('link')!.getAttribute('href'), '/controls.css');
  assert.equal(linked.element.shadowRoot!.querySelector('style'), null);
  linked.destroy();
  const linkedWithNonce = mountViewerControls({ document: dom.window.document, styleHref: '/controls.css', styleNonce: 'nonce-value', actions: { close: { onClick() {} } } });
  assert.equal(linkedWithNonce.element.shadowRoot!.querySelector('link')!.nonce, 'nonce-value');
  linkedWithNonce.destroy();
  const nonce = mountViewerControls({ document: dom.window.document, styleNonce: 'nonce-value' });
  assert.equal(nonce.element.shadowRoot!.querySelector('style')!.nonce, 'nonce-value');
  assert.match(VIEWER_CONTROLS_CSS, /prefers-reduced-motion/);
  assert.match(VIEWER_CONTROLS_CSS, /ak-viewer-in/);
  assert.match(VIEWER_CONTROLS_CSS, /grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(VIEWER_CONTROLS_CSS, /visibility:hidden/);
  nonce.destroy(); dom.window.close();
});
