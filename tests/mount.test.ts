import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { publishArtifact } from '../src/application/artifacts.ts';
import { installClaudeCompat } from '../src/browser/compat.ts';
import { mountCapabilities } from '../src/browser/mount.ts';
import { injectCompatShim } from '../src/browser/shim.ts';
import { PAGE_HTML, flush, runtimeDeps } from './runtime-harness.ts';

type Listener = (event: MessageEvent) => void;

test('mountCapabilities wires the chrome in one call: manifest, providers, host, and a working db round trip', async () => {
  const env = runtimeDeps();
  const { meta } = await publishArtifact(env.deps, { title: 'Q', html: PAGE_HTML, owner: 'u_sean', capabilities: { db: {} } });

  // Two fake windows and an event target for the chrome, as a browser would give it.
  const chromeListeners: Listener[] = [];
  const pageListeners: Listener[] = [];
  const target = {
    addEventListener: (_t: 'message', fn: Listener) => void chromeListeners.push(fn),
    removeEventListener: (_t: 'message', fn: Listener) => void chromeListeners.splice(chromeListeners.indexOf(fn), 1),
  };
  const frameProxy = { postMessage: (message: unknown) => queueMicrotask(() => pageListeners.forEach((fn) => fn({ data: message, source: chromeProxy } as unknown as MessageEvent))) };
  const chromeProxy = { postMessage: (message: unknown) => queueMicrotask(() => chromeListeners.forEach((fn) => fn({ data: message, source: frameProxy } as unknown as MessageEvent))) };
  const view = {
    parent: chromeProxy,
    addEventListener: (_t: string, fn: Listener) => void pageListeners.push(fn),
    removeEventListener: () => {},
    postMessage: () => {},
  } as unknown as Window & typeof globalThis;

  let chromeRef: { dispose(): void } | undefined;
  const chrome = await mountCapabilities({
    frame: { contentWindow: frameProxy },
    artifactId: meta.id,
    baseUrl: 'https://kit.test',
    fetch: (async (url: string, init: RequestInit) => env.api(new Request(url, init))) as unknown as typeof fetch,
    headers: () => ({ authorization: 'Bearer tok_sean' }),
    loadedVersion: 1,
    pollMs: 10_000,
    target,
  });
  chromeRef = chrome;
  try {
  assert.deepEqual(chrome.manifest.map((m) => m.name).sort(), ['db', 'permissions', 'storage', 'user']);

  const compat = installClaudeCompat({ view, timeoutMs: 1500 });
  const db = (await compat.claude.use('db')) as { collection(n: string): { doc(id: string): { set(v: unknown): Promise<void>; get(): Promise<{ exists: boolean; data(): Record<string, unknown> }> } } };
  assert.ok(db);
  await db.collection('roles').doc('r1').set({ status: 'applied' });
  assert.deepEqual((await db.collection('roles').doc('r1').get()).data(), { status: 'applied' });
  assert.equal(await compat.claude.use('assets'), null, 'a capability this viewer was not given resolves null');

  compat.dispose();
  } finally {
    chromeRef.dispose();
  }
  assert.equal(chromeListeners.length, 0, 'dispose detaches the listener');
  await flush();
});

test('the injected shim runs in a real DOM: unframed it resolves null at once, installs once, and leaves the page intact', async () => {
  const html = injectCompatShim('<!doctype html><html><head><title>t</title></head><body><p id="x">hi</p><script>window.__ran = true</script></body></html>');
  const dom = new JSDOM(html, { runScripts: 'dangerously' });
  const w = dom.window as unknown as Window & { claude: { use(n: string): Promise<unknown> }; __ran?: boolean; __artifactkitCompat?: boolean };
  assert.equal(w.__ran, true, 'the author\'s script still runs');
  assert.equal(w.document.getElementById('x')?.textContent, 'hi');
  const started = Date.now();
  assert.equal(await w.claude.use('db'), null);
  assert.ok(Date.now() - started < 1000, 'no 10 s bridge timeout when there is no chrome to answer');
  assert.equal(Object.isFrozen(w.claude), true);
  assert.equal(w.document.querySelectorAll('script[data-artifactkit-shim]').length, 1);
  dom.window.close();
});
