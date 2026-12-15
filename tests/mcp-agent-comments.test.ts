/**
 * ADR 0010 on the MCP surface: artifact_comment_add, artifact_comment_resolve and `origin` on
 * artifact_comment_reply, all behind the `agentComments` opt-in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactTools, registerArtifactTools, type ToolHost } from '../src/mcp/tools.ts';
import { delegatedAuth } from '../src/mcp/auth.ts';
import { memoryHarness } from './helpers.ts';

const HTML = `<!doctype html><html><body>
<h1 data-artifact-key="title">Q3 plan</h1>
<section data-artifact-key="pricing"><p>Pricing is simple.</p></section>
<ul><li>First item</li></ul>
</body></html>`;

const ORIGIN = { kind: 'agent', agent: 'Claude Fable 5.2', client: 'Claude Code', session: 'sess_1', context: 'Reviewing the Q3 plan' };
const sean = { principal: { id: 'sean', label: 'Sean Matthews' } };
const other = { principal: { id: 'other', label: 'Other' } };
const payload = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text);

async function setup(options: { agentComments?: boolean; resolveComments?: boolean; agentAuthorName?: NonNullable<Parameters<typeof createArtifactTools>[1]['agentAuthorName']> } = { agentComments: true }) {
  const harness = await memoryHarness();
  const tools = createArtifactTools(harness.deps, { auth: delegatedAuth(), ...options });
  const publisher = createArtifactTools(harness.deps, { auth: delegatedAuth() });
  const { id } = payload(await publisher.call('artifact_publish', { title: 'Q3', html: HTML }, sean));
  return { ...harness, tools, id };
}

test('off by default: no add, no resolve, no origin on reply, and every call is refused', async () => {
  const { tools, id } = await setup({});
  const names = tools.specs.map((s) => s.name);
  assert.equal(names.includes('artifact_comment_add'), false);
  assert.equal(names.includes('artifact_comment_resolve'), false);
  const reply = tools.specs.find((s) => s.name === 'artifact_comment_reply')!;
  assert.equal('origin' in (reply.inputSchema as { properties: object }).properties, false);
  assert.equal(payload(await tools.call('artifact_comment_add', { id, body: 'x' }, sean)).error, 'invalid');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId: 'thr_aaaaaaaaaaaaaaaa', status: 'resolved' }, sean)).error, 'invalid');
});

test('a mount that only opted in to resolveComments gets resolve and nothing else new', async () => {
  const { tools, id } = await setup({ resolveComments: true });
  const names = tools.specs.map((s) => s.name);
  assert.ok(names.includes('artifact_comment_resolve'));
  assert.equal(names.includes('artifact_comment_add'), false);
  const reply = payload(await tools.call('artifact_comment_reply', { id, threadId: 'thr_aaaaaaaaaaaaaaaa', body: 'x', origin: ORIGIN }, sean));
  assert.equal(reply.error, 'invalid');
  assert.match(reply.message, /does not accept an origin/);
});

test('agentComments adds add and resolve, and advertises origin on reply and add', async () => {
  const { tools } = await setup();
  const names = tools.specs.map((s) => s.name);
  assert.ok(names.includes('artifact_comment_add') && names.includes('artifact_comment_resolve'));
  for (const name of ['artifact_comment_add', 'artifact_comment_reply']) {
    const schema = tools.specs.find((s) => s.name === name)!.inputSchema as { properties: Record<string, any>; additionalProperties: boolean };
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.origin.required, ['kind', 'agent']);
    assert.equal(schema.properties.origin.properties.session.pattern, '^[A-Za-z0-9._:-]+$');
    assert.equal(schema.properties.origin.properties.context.maxLength, 500);
  }
  const add = tools.specs.find((s) => s.name === 'artifact_comment_add')!;
  assert.deepEqual((add.inputSchema as { required: string[] }).required, ['id', 'body']);
  assert.match(add.description, /anchorKey/);
  for (const spec of tools.specs) assert.equal((spec.inputSchema as { type: string }).type, 'object');
});

test('add pins to a data-artifact-key; the author is the principal, the byline names both, the origin is stored', async () => {
  const { tools, id, events } = await setup();
  const result = await tools.call('artifact_comment_add', {
    id, body: 'Lead with the number.', anchorKey: 'pricing', origin: ORIGIN,
    // Anything identity-shaped in the arguments is ignored, never read.
    authorId: 'someone-else', authorName: 'Spoofed', artifactId: 'art_0000000000000000',
  }, sean);
  assert.equal(result.isError, undefined);
  const added = payload(result);
  assert.equal(added.anchoredBy, 'key');
  assert.match(added.anchor.anchorId, /^section:[a-z0-9]+:1$/);
  assert.equal(added.anchor.anchorText, 'Pricing is simple.');
  assert.equal(added.version, 1);
  assert.equal(added.comment.authorName, 'Claude Fable 5.2 for Sean Matthews');
  assert.deepEqual(added.comment.origin, ORIGIN);
  assert.deepEqual(result.structuredContent, added);

  const read = payload(await tools.call('artifact_comments', { id }, sean));
  assert.equal(read.threads[0].comments[0].authorName, 'Claude Fable 5.2 for Sean Matthews');
  assert.deepEqual(read.threads[0].comments[0].origin, ORIGIN);
  assert.doesNotMatch(JSON.stringify(read), /someone-else|Spoofed/);

  const created = events.seen.find((e) => e.type === 'comment.thread.created') as unknown as { via?: string; by: string };
  assert.equal(created.via, 'agent');
  assert.equal(created.by, 'sean', 'the event names the principal, not the agent');
});

test('the stored author id is the principal, whatever the arguments say', async () => {
  const { tools, id, deps } = await setup();
  const { threadId } = payload(await tools.call('artifact_comment_add', { id, body: 'Note', origin: ORIGIN, authorId: 'mallory' }, sean));
  const thread = await deps.comments.getThread(threadId);
  assert.equal(thread?.comments[0]?.authorId, 'sean');
  assert.equal(thread?.artifactId, id);
});

test('an unknown key is anchor_not_found with the keys that exist, and nothing is written', async () => {
  const { tools, id, deps } = await setup();
  const failure = await tools.call('artifact_comment_add', { id, body: 'Note', anchorKey: 'prcing', origin: ORIGIN }, sean);
  assert.equal(failure.isError, true);
  const body = payload(failure);
  assert.equal(body.error, 'anchor_not_found');
  assert.deepEqual(body.existingKeys, ['title', 'pricing']);
  assert.equal(body.version, 1);
  assert.deepEqual(await deps.comments.listThreads(id), []);
});

test('quote only anchors by text; neither anchors the whole page; version defaults to the latest', async () => {
  const { tools, id } = await setup();
  const quoted = payload(await tools.call('artifact_comment_add', { id, body: 'Which item?', quote: 'first ITEM' }, sean));
  assert.equal(quoted.anchoredBy, 'quote');
  assert.match(quoted.anchor.anchorId, /^li:[a-z0-9]+:1$/);
  assert.equal(quoted.anchor.anchorText, 'First item', 'the picker label of the block, so it binds like a picked one');
  assert.equal(quoted.comment.authorName, 'Sean Matthews', 'no origin declared: the principal speaks as themselves');
  assert.equal('origin' in quoted.comment, false);

  const unmatched = payload(await tools.call('artifact_comment_add', { id, body: 'Gone?', quote: 'text that was never here' }, sean));
  assert.equal(unmatched.anchoredBy, 'quote_unmatched');

  const page = payload(await tools.call('artifact_comment_add', { id, body: 'Overall', origin: ORIGIN }, sean));
  assert.equal(page.anchoredBy, 'document');
  assert.equal(page.anchor.anchorId, null);
});

test('add targets a named version, and defaults to the latest after an update', async () => {
  const { tools, id, deps } = await setup();
  const { updateArtifact } = await import('../src/application/artifacts.ts');
  await updateArtifact(deps, { id, by: 'sean', expectedVersion: 1, html: HTML.replace('"pricing"', '"costs"') });
  assert.equal(payload(await tools.call('artifact_comment_add', { id, body: 'n', anchorKey: 'costs' }, sean)).version, 2);
  assert.equal(payload(await tools.call('artifact_comment_add', { id, body: 'n', anchorKey: 'pricing', version: 1 }, sean)).version, 1);
  assert.equal(payload(await tools.call('artifact_comment_add', { id, body: 'n', anchorKey: 'pricing' }, sean)).error, 'anchor_not_found');
  assert.equal(payload(await tools.call('artifact_comment_add', { id, body: 'n', version: 7 }, sean)).error, 'not_found');
});

test('permission is the owner check of artifact_comment_reply, and another artifact’s thread is not_found', async () => {
  const { tools, id } = await setup();
  const added = payload(await tools.call('artifact_comment_add', { id, body: 'Note', origin: ORIGIN }, sean));
  for (const [name, args] of [
    ['artifact_comment_add', { id, body: 'x', origin: ORIGIN }],
    ['artifact_comment_reply', { id, threadId: added.threadId, body: 'x', origin: ORIGIN }],
    ['artifact_comment_resolve', { id, threadId: added.threadId, status: 'resolved' }],
  ] as const) {
    assert.equal(payload(await tools.call(name, args, other)).error, 'not_found', `${name} by someone else`);
  }
});

test('a thread of another artifact is not_found for reply and resolve', async () => {
  const harness = await memoryHarness();
  const tools = createArtifactTools(harness.deps, { auth: delegatedAuth(), agentComments: true });
  const { id: a } = payload(await tools.call('artifact_publish', { title: 'A', html: HTML }, sean));
  const { id: b } = payload(await tools.call('artifact_publish', { title: 'B', html: HTML }, sean));
  const { threadId } = payload(await tools.call('artifact_comment_add', { id: a, body: 'On A', origin: ORIGIN }, sean));
  assert.equal(payload(await tools.call('artifact_comment_reply', { id: b, threadId, body: 'x', origin: ORIGIN }, sean)).error, 'not_found');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id: b, threadId, status: 'resolved' }, sean)).error, 'not_found');
});

test('invalid origins are refused with invalid and write nothing', async () => {
  const { tools, id, deps } = await setup();
  for (const origin of [
    { kind: 'agent' }, { kind: 'human', agent: 'x' }, { ...ORIGIN, agent: 'a'.repeat(65) },
    { ...ORIGIN, session: 'has space' }, { ...ORIGIN, context: 'c'.repeat(501) }, { ...ORIGIN, extra: 1 }, 'Claude', [],
  ]) {
    const result = await tools.call('artifact_comment_add', { id, body: 'x', origin }, sean);
    assert.equal(payload(result).error, 'invalid', JSON.stringify(origin));
  }
  assert.deepEqual(await deps.comments.listThreads(id), []);
});

test('argument checks: body, anchorKey, quote and version', async () => {
  const { tools, id } = await setup();
  for (const args of [
    { id }, { id, body: '   ' }, { id, body: 'x'.repeat(4001) }, { id, body: 'x', anchorKey: '' }, { id, body: 'x', anchorKey: 7 },
    { id, body: 'x', quote: 'q'.repeat(161) }, { id, body: 'x', quote: 7 }, { id, body: 'x', version: 0 }, { id, body: 'x', version: 1.5 },
  ]) {
    assert.equal(payload(await tools.call('artifact_comment_add', args as never, sean)).error, 'invalid', JSON.stringify(args));
  }
});

test('reply carries origin and the same byline rule; a reply without one is the principal’s', async () => {
  const { tools, id, events } = await setup();
  const { threadId } = payload(await tools.call('artifact_comment_add', { id, body: 'Note', origin: ORIGIN }, sean));
  const agent = payload(await tools.call('artifact_comment_reply', { id, threadId, body: 'Fixed in v2', origin: ORIGIN }, sean));
  assert.equal(agent.comment.authorName, 'Claude Fable 5.2 for Sean Matthews');
  assert.deepEqual(agent.comment.origin, ORIGIN);
  const human = payload(await tools.call('artifact_comment_reply', { id, threadId, body: 'Thanks' }, sean));
  assert.equal(human.comment.authorName, 'Sean Matthews');
  assert.equal('origin' in human.comment, false);
  const created = events.seen.filter((e) => e.type === 'comment.created') as unknown as { via?: string }[];
  assert.deepEqual(created.map((e) => e.via), ['agent', undefined]);
});

test('the host can supply the byline; an empty answer falls back to the default', async () => {
  const supplied = await setup({ agentComments: true, agentAuthorName: ({ origin, principal }) => `${principal.label} (via ${origin.client})` });
  const first = payload(await supplied.tools.call('artifact_comment_add', { id: supplied.id, body: 'n', origin: ORIGIN }, sean));
  assert.equal(first.comment.authorName, 'Sean Matthews (via Claude Code)');
  const empty = await setup({ agentComments: true, agentAuthorName: () => '  ' });
  const second = payload(await empty.tools.call('artifact_comment_add', { id: empty.id, body: 'n', origin: ORIGIN }, sean));
  assert.equal(second.comment.authorName, 'Claude Fable 5.2 for Sean Matthews');
  // A principal with no display name falls back to the same default the reply tool has always used.
  const unnamed = payload(await empty.tools.call('artifact_comment_add', { id: empty.id, body: 'n', origin: { kind: 'agent', agent: 'Bot' } }, { principal: { id: 'sean' } }));
  assert.equal(unnamed.comment.authorName, 'Bot for Artifact owner');
});

test('resolve accepts status or the older boolean, refuses disagreement, and keeps replies', async () => {
  const { tools, id, events } = await setup();
  const { threadId } = payload(await tools.call('artifact_comment_add', { id, body: 'Note', origin: ORIGIN }, sean));
  await tools.call('artifact_comment_reply', { id, threadId, body: 'Fixed', origin: ORIGIN }, sean);
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId, status: 'resolved' }, sean)).status, 'resolved');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId, resolved: true }, sean)).status, 'resolved');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId, status: 'open' }, sean)).status, 'open');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId, resolved: false, status: 'open' }, sean)).status, 'open');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId, resolved: false, status: 'resolved' }, sean)).error, 'invalid');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId, status: 'closed' }, sean)).error, 'invalid');
  assert.equal(payload(await tools.call('artifact_comment_resolve', { id, threadId }, sean)).error, 'invalid');
  const thread = payload(await tools.call('artifact_comments', { id, threadId }, sean)).threads[0];
  assert.equal(thread.commentCount, 2);
  assert.ok(events.seen.some((e) => e.type === 'comment.thread.resolved'));
});

test('artifact_events surfaces via on comment events', async () => {
  const { tools, id } = await setup();
  const { threadId } = payload(await tools.call('artifact_comment_add', { id, body: 'Note', origin: ORIGIN }, sean));
  await tools.call('artifact_comment_reply', { id, threadId, body: 'Human-ish' }, sean);
  const events = payload(await tools.call('artifact_events', { id }, sean)).events as { type: string; via?: string }[];
  assert.deepEqual(events.filter((e) => e.type.startsWith('comment.')).map((e) => [e.type, e.via]), [
    ['comment.thread.created', 'agent'],
    ['comment.created', undefined],
  ]);
});

test('registerArtifactTools forwards the opt-in to the host', async () => {
  const harness = await memoryHarness();
  const registered: string[] = [];
  const host: ToolHost = { registerTool: (name) => { registered.push(name); } };
  registerArtifactTools(host, harness.deps, { auth: delegatedAuth(), agentComments: true });
  assert.ok(registered.includes('artifact_comment_add') && registered.includes('artifact_comment_resolve'));
  const off: string[] = [];
  registerArtifactTools({ registerTool: (name) => { off.push(name); } }, harness.deps, { auth: delegatedAuth() });
  assert.equal(off.includes('artifact_comment_add'), false);
});

test('HTML in an origin is stored and returned as text, untouched', async () => {
  const { tools, id } = await setup();
  const hostile = { kind: 'agent', agent: '<img src=x onerror=alert(1)>', context: '<script>alert(1)</script>' };
  const added = payload(await tools.call('artifact_comment_add', { id, body: 'n', origin: hostile }, sean));
  assert.deepEqual(added.comment.origin, hostile);
  assert.equal(added.comment.authorName, '<img src=x onerror=alert(1)> for Sean Matthews');
});
