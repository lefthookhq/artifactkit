import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactTools, registerArtifactTools, TOOL_GROUPS } from '../src/mcp/tools.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createMemoryTicketLedger } from '../src/adapters/memory/tickets.ts';
import type { Deps } from '../src/application/artifacts.ts';
import { memoryHarness } from './helpers.ts';

const auth = anonymousAuth('alex');
const ALL_ON = { auth, restore: true, resolveComments: true, agentComments: true, usage: { billingUrl: 'https://host.example/billing', read: async () => ({}) } } as never;

async function wired(): Promise<Deps> {
  const { deps } = await memoryHarness();
  return { ...deps, suggestions: {}, caps: { ...deps.caps, tickets: createMemoryTicketLedger() } };
}
async function unwired(): Promise<Deps> {
  const { deps } = await memoryHarness();
  const { webhooks: _w, state: _s, caps: _c, ...rest } = deps;
  return rest as Deps;
}

const names = (t: { specs: readonly { name: string }[] }) => t.specs.map((s) => s.name).sort();
const refusal = async (t: ReturnType<typeof createArtifactTools>, name: string) =>
  JSON.parse((await t.call(name, {})).content[0]!.text) as { error: string; message: string };

test('default listing is unchanged: every option is additive', async () => {
  const deps = await wired();
  const plain = createArtifactTools(deps, { auth });
  const explicit = createArtifactTools(deps, { auth, hideUnwired: false });
  assert.deepEqual(names(explicit), names(plain));
  // An unwired deployment still lists webhook/state/data/upload tools by default (they answer `unsupported`).
  const bare = createArtifactTools(await unwired(), { auth });
  for (const n of ['webhook_list', 'artifact_state_get', 'artifact_data', 'artifact_upload_url']) assert.ok(names(bare).includes(n), n);
});

test('TOOL_GROUPS name only real tools, never overlap, and cover every tool but the allowance pair', async () => {
  // `artifact_visibility` is opt-in by selection: a mount lists it only when `only` names it.
  const all = [
    ...names(createArtifactTools(await wired(), ALL_ON as never)),
    ...names(createArtifactTools(await wired(), { ...(ALL_ON as object), auth, only: TOOL_GROUPS.visibility } as never)),
  ].sort();
  const grouped = Object.values(TOOL_GROUPS).flat();
  assert.equal(new Set(grouped).size, grouped.length, 'a tool is in two groups');
  for (const n of grouped) assert.ok(all.includes(n), `${n} is not a tool`);
  assert.deepEqual([...all.filter((n) => !grouped.includes(n))].sort(), ['artifact_upgrade', 'artifact_usage']);
  assert.deepEqual(Object.keys(TOOL_GROUPS).sort(), ['comment', 'read', 'share', 'state', 'suggestion', 'visibility', 'webhook', 'write']);
});

for (const [group, members] of Object.entries(TOOL_GROUPS)) {
  test(`group "${group}": only lists exactly it, except removes exactly it, and call agrees`, async () => {
    const deps = await wired();
    const full = createArtifactTools(deps, ALL_ON as never);
    const only = createArtifactTools(deps, { ...(ALL_ON as object), auth, only: members } as never);
    assert.deepEqual(names(only), [...members].sort());

    const except = createArtifactTools(deps, { ...(ALL_ON as object), auth, except: members } as never);
    assert.deepEqual(names(except), names(full).filter((n) => !members.includes(n)));

    // call() agrees with specs in both directions.
    for (const n of names(full)) {
      const listed = names(only).includes(n);
      const answer = (await only.call(n, {})).content[0]!.text;
      assert.equal(/Unknown tool/.test(answer), !listed, `${n} listed=${listed}`);
    }
  });
}

test('an unlisted tool and an unknown name are indistinguishable in call()', async () => {
  const deps = await wired();
  const t = createArtifactTools(deps, { auth, only: ['artifact_list'] });
  const unlisted = await t.call('artifact_publish', { title: 'x', html: '<p>x</p>' });
  const unknown = await t.call('artifact_publish_nope', { title: 'x', html: '<p>x</p>' });
  assert.equal(unlisted.isError, true);
  assert.deepEqual(JSON.parse(unlisted.content[0]!.text).error, 'invalid');
  assert.equal(JSON.parse(unlisted.content[0]!.text).message, 'Unknown tool: artifact_publish');
  assert.equal(JSON.parse(unknown.content[0]!.text).message, 'Unknown tool: artifact_publish_nope');
  // Same shape and code; only the echoed name differs. And nothing ran: the artifact was not created.
  assert.deepEqual(
    { ...unlisted, content: undefined, text: JSON.parse(unlisted.content[0]!.text).error },
    { ...unknown, content: undefined, text: JSON.parse(unknown.content[0]!.text).error },
  );
  assert.equal((await deps.store.list('local', { limit: 10 })).length, 0);
});

test('a refused tool is refused before authentication runs', async () => {
  const deps = await wired();
  let authenticated = 0;
  const counting = { name: 'counting', authenticate: async () => { authenticated += 1; return { id: 'u' }; } };
  const t = createArtifactTools(deps, { auth: counting as never, except: ['artifact_delete'] });
  await t.call('artifact_delete', { id: 'art_x' });
  await t.call('no_such_tool', {});
  assert.equal(authenticated, 0);
});

test('only wins over except; unknown names throw at construction', async () => {
  const deps = await wired();
  const t = createArtifactTools(deps, { auth, only: ['artifact_get', 'artifact_list'], except: ['artifact_get'] });
  assert.deepEqual(names(t), ['artifact_get', 'artifact_list']);
  assert.throws(() => createArtifactTools(deps, { auth, only: ['nope'] }), /Unknown artifact tool\(s\) in only: nope/);
  assert.throws(() => createArtifactTools(deps, { auth, except: ['artifact_get', 'nope'] }), /Unknown artifact tool\(s\) in except: nope/);
  // Opt-in tools are known names even while the mount has not opted in; they simply are not listed.
  assert.deepEqual(names(createArtifactTools(deps, { auth, only: ['artifact_restore', 'artifact_comment_add', 'artifact_get'] })), ['artifact_get']);
});

test('hideUnwired hides each tool whose dependency is missing, in specs and in call()', async () => {
  const bare = createArtifactTools(await unwired(), { auth, hideUnwired: true });
  const hidden = ['webhook_subscribe', 'webhook_list', 'webhook_delete', 'artifact_state_get', 'artifact_state_set', 'artifact_state_list', 'artifact_data', 'artifact_upload_url'];
  for (const n of hidden) {
    assert.ok(!names(bare).includes(n), `${n} still listed`);
    assert.equal((await refusal(bare, n)).message, `Unknown tool: ${n}`);
  }
  for (const n of ['artifact_publish', 'artifact_get', 'artifact_share', 'artifact_comments']) assert.ok(names(bare).includes(n), n);
});

test('hideUnwired checks each dependency on its own', async () => {
  const base = await unwired();
  const listed = (deps: Deps) => names(createArtifactTools(deps, { auth, hideUnwired: true }));
  const full = await wired();
  assert.ok(listed({ ...base, webhooks: full.webhooks! }).includes('webhook_list'));
  assert.ok(!listed({ ...base, webhooks: full.webhooks! }).includes('artifact_state_get'));
  assert.ok(listed({ ...base, state: full.state! }).includes('artifact_state_set'));
  assert.ok(!listed({ ...base, state: full.state! }).includes('webhook_list'));
  const docsOnly = listed({ ...base, caps: { docs: full.caps!.docs! } });
  assert.ok(docsOnly.includes('artifact_data') && !docsOnly.includes('artifact_upload_url'));
  const ticketsOnly = listed({ ...base, caps: { tickets: full.caps!.tickets! } });
  assert.ok(ticketsOnly.includes('artifact_upload_url') && !ticketsOnly.includes('artifact_data'));
});

test('hideUnwired changes nothing on a fully wired deployment', async () => {
  const deps = await wired();
  assert.deepEqual(names(createArtifactTools(deps, { auth, hideUnwired: true })), names(createArtifactTools(deps, { auth })));
});

test('only, except and hideUnwired compose', async () => {
  const t = createArtifactTools(await unwired(), { auth, only: [...TOOL_GROUPS.state, 'artifact_get'], hideUnwired: true });
  assert.deepEqual(names(t), ['artifact_get']);
});

test('registerArtifactTools mounts the same selection, and still rejects a name that is not listed', async () => {
  const deps = await wired();
  const seen: string[] = [];
  registerArtifactTools({ registerTool: (name: string) => void seen.push(name) }, deps, { auth, except: [...TOOL_GROUPS.webhook, ...TOOL_GROUPS.state] });
  assert.ok(seen.length > 0);
  assert.ok(![...TOOL_GROUPS.webhook, ...TOOL_GROUPS.state].some((n) => seen.includes(n)));
  assert.throws(() => registerArtifactTools({ registerTool: () => undefined }, deps, { auth, only: ['artifact_restore'] }), /Unknown artifact tool/);
});
