/**
 * The storage bridge, both ends, against a pair of fake windows.
 *
 * What is worth testing here is not the happy path — it is that the guards hold: a reply from any
 * window other than the parent is ignored, a reply carrying another install's token is ignored, and a
 * silent chrome turns into a rejected promise rather than a page that hangs forever.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageBridge } from '../src/browser/bridge.ts';
import { createStorageHost } from '../src/browser/host.ts';
import { STORAGE_CHANNEL, STORAGE_REPLY_CHANNEL, type StorageRequest } from '../src/browser/protocol.ts';

interface FakeWindow {
  parent: FakeWindow;
  addEventListener(type: 'message', fn: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', fn: (event: MessageEvent) => void): void;
  postMessage(message: unknown, targetOrigin: string): void;
}

/**
 * The two windows and the two directions they can send in.
 *
 * The bridge posts to `parent` — so requests land in the CHROME's `postMessage`. The host posts to the
 * frame — so replies land wherever the frame proxy points. Modelling one queue for both directions is
 * how the first version of this harness managed to test nothing.
 */
function fakeWindows() {
  const toHost: unknown[] = [];
  const toArtifact: unknown[] = [];
  let listeners: ((event: MessageEvent) => void)[] = [];

  const artifact = {
    parent: undefined as unknown as FakeWindow,
    addEventListener: (_type: 'message', fn: (event: MessageEvent) => void) => {
      listeners = [...listeners, fn];
    },
    removeEventListener: (_type: 'message', fn: (event: MessageEvent) => void) => {
      listeners = listeners.filter((entry) => entry !== fn);
    },
    postMessage: (message: unknown) => toArtifact.push(message),
    deliver: (data: unknown, source: FakeWindow) => {
      for (const fn of listeners) fn({ data, source } as unknown as MessageEvent);
    },
  } as unknown as FakeWindow & { deliver(data: unknown, source: FakeWindow): void };

  const chrome = {
    parent: undefined as unknown as FakeWindow,
    addEventListener: () => {},
    removeEventListener: () => {},
    postMessage: (message: unknown) => toHost.push(message),
  } as unknown as FakeWindow;

  artifact.parent = chrome;
  chrome.parent = chrome;
  return { artifact, chrome, toHost, toArtifact };
}

/**
 * Wire a host to the artifact frame and pump one round trip.
 *
 * The frame is a stable proxy, because `host.onMessage` compares `event.source` against `frame()` by
 * identity: a fresh object per call would reject every real message.
 */
function wireHost(windows: ReturnType<typeof fakeWindows>, call: (request: StorageRequest) => Promise<unknown>) {
  const frameProxy = { postMessage: (message: unknown) => windows.toArtifact.push(message) };
  const host = createStorageHost({ frame: () => frameProxy, call });
  const pump = async () => {
    const requests = windows.toHost.splice(0);
    for (const request of requests) {
      host.onMessage({ data: request, source: frameProxy } as unknown as MessageEvent);
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const reply of windows.toArtifact.splice(0)) {
      // Replies arrive from the parent window — the only source the bridge accepts.
      windows.artifact.deliver(reply, windows.chrome);
    }
  };
  return { host, frameProxy, pump };
}

describe('storage bridge', () => {
  it('round-trips a get through the host', async () => {
    const windows = fakeWindows();
    const seen: StorageRequest[] = [];
    const { pump } = wireHost(windows, async (request) => {
      seen.push(request);
      return { value: '{"q":1}', rev: 3, updatedAt: '2026-11-27T12:00:00.000Z' };
    });

    const bridge = installStorageBridge({ view: windows.artifact as unknown as Window & typeof globalThis, token: 'tok-A', timeoutMs: 50 });
    const pending = bridge.storage.get('quiz:state');
    await pump();

    assert.deepEqual(await pending, { value: '{"q":1}', rev: 3, updatedAt: '2026-11-27T12:00:00.000Z' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.channel, STORAGE_CHANNEL);
    assert.equal(seen[0]?.op, 'get');
    assert.equal(seen[0]?.key, 'quiz:state');
    bridge.dispose();
  });

  it('carries shared and expectRev through to the host', async () => {
    const windows = fakeWindows();
    let seen: StorageRequest | undefined;
    const { pump } = wireHost(windows, async (request) => {
      seen = request;
      return { rev: 4 };
    });

    const bridge = installStorageBridge({ view: windows.artifact as unknown as Window & typeof globalThis, token: 'tok-A', timeoutMs: 50 });
    const pending = bridge.storage.set('board', 'x', { shared: true, expectRev: 3 });
    await pump();

    assert.deepEqual(await pending, { rev: 4 });
    assert.equal(seen?.shared, true);
    assert.equal(seen?.expectRev, 3);
    bridge.dispose();
  });

  it('relays a host error with its code, instead of a generic failure', async () => {
    const windows = fakeWindows();
    const { pump } = wireHost(windows, async () => {
      throw Object.assign(new Error('This key changed since you read it'), { code: 'conflict' });
    });

    const bridge = installStorageBridge({ view: windows.artifact as unknown as Window & typeof globalThis, token: 'tok-A', timeoutMs: 50 });
    const pending = bridge.storage.set('k', 'v', { expectRev: 1 });
    await pump();

    await assert.rejects(pending, (error: { code?: string; message?: string }) => {
      return error.code === 'conflict' && /changed since you read it/.test(error.message ?? '');
    });
    bridge.dispose();
  });

  it('ignores a reply from any window other than the parent', async () => {
    const windows = fakeWindows();
    const bridge = installStorageBridge({ view: windows.artifact as unknown as Window & typeof globalThis, token: 'tok-A', timeoutMs: 60 });
    const pending = bridge.storage.get('k');

    // A sibling frame answering with the right id, token and shape: the source check is the only
    // thing standing between the page and a spoofed answer.
    const rogue = { postMessage: () => {} } as unknown as FakeWindow;
    windows.artifact.deliver(
      { channel: STORAGE_REPLY_CHANNEL, token: 'tok-A', id: 'r1', ok: true, result: { value: 'forged', rev: 9, updatedAt: '' } },
      rogue,
    );

    await assert.rejects(pending, /did not answer/);
    bridge.dispose();
  });

  it('ignores a reply carrying another install’s token', async () => {
    const windows = fakeWindows();
    const bridge = installStorageBridge({ view: windows.artifact as unknown as Window & typeof globalThis, token: 'tok-A', timeoutMs: 60 });
    const pending = bridge.storage.list('');

    windows.artifact.deliver(
      { channel: STORAGE_REPLY_CHANNEL, token: 'tok-B', id: 'r1', ok: true, result: [] },
      windows.chrome,
    );

    await assert.rejects(pending, /did not answer/);
    bridge.dispose();
  });

  it('rejects rather than hanging when the chrome never answers', async () => {
    const windows = fakeWindows();
    const bridge = installStorageBridge({ view: windows.artifact as unknown as Window & typeof globalThis, token: 'tok-A', timeoutMs: 10 });
    await assert.rejects(bridge.storage.get('k'), (error: { code?: string }) => error.code === 'timeout');
    bridge.dispose();
  });

  it('ignores a message that is not a bridge request, and one from another frame', async () => {
    const windows = fakeWindows();
    let calls = 0;
    const host = createStorageHost({
      frame: () => windows.chrome,
      call: async () => {
        calls += 1;
        return null;
      },
    });

    host.onMessage({ data: { hello: 'world' }, source: windows.artifact } as unknown as MessageEvent);
    host.onMessage({
      data: { channel: STORAGE_CHANNEL, token: 't', id: 'r1', op: 'get', key: 'k' },
      source: { postMessage: () => {} },
    } as unknown as MessageEvent);

    assert.equal(calls, 0);
  });
});
