/** Run npm run demo:comments. Local-only demo, with no production identity service. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { publishArtifact, getArtifact, mintViewToken } from '../src/application/artifacts.ts';
import { createEventService } from '../src/application/events.ts';
import { openThread } from '../src/application/comments.ts';
import { proposeSuggestion } from '../src/application/suggestions.ts';
import { createApp } from '../src/http/app.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { COMMENT_EXPERIENCES } from '../src/browser/comment-viewer.ts';

const port = Number(process.env.PORT ?? 8791), base = `http://localhost:${port}`;
const adapter = createMemoryAdapter();
const events = createEventService({ log: adapter.events, clock: { now: () => new Date() } });
const deps = { store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, state: adapter.state, events,
  // Suggestions on, with one made-up colleague who may propose and not publish. You are the owner, so you decide.
  suggestions: {}, policy: { authorize: async ({ principal, action }: { principal: { id: string }; action: string }) => principal.id === 'colleague' && (action === 'read' || action === 'suggest') },
  runtime: nodeRuntime({ secret: 'local-comments-example-not-for-production', events }) };
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Launch review</title><style>
body{font:17px/1.65 system-ui,sans-serif;color:#32132d;background:#fdfafd;margin:0;padding:80px 28px 120px}main{max-width:780px;margin:auto}h1{font-size:clamp(36px,6vw,56px);line-height:1.08;letter-spacing:-.03em;max-width:12ch;margin:0 0 28px}h2{font-size:23px;margin:44px 0 12px}p{max-width:64ch}table{border-collapse:collapse;width:100%;margin:24px 0}td,th{text-align:left;padding:14px 12px 14px 0;border-bottom:1px solid #e1d5e2}button{font:inherit;padding:10px 16px;min-height:44px;border:1px solid #e1d5e2;border-radius:6px;background:transparent}button:hover{background:#f3ebf5}button:focus-visible{outline:2px solid #81184f;outline-offset:3px}.note{color:#655767;font-size:14px}::selection{background:#f7c3d7}</style></head><body><main>
<h1>A launch worth reviewing.</h1><p>One agent drafted the plan. Another can pick it up after you leave feedback. Select a heading, a table row, an illustration or a button to start a thread.</p>
<h2>What we are shipping</h2><p>A shared home for reports, prototypes and useful little tools. Every update adds a version, so the conversation can follow the work.</p>
<table><thead><tr><th>Milestone</th><th>Owner</th><th>Target</th></tr></thead><tbody><tr><td>Review the prototype</td><td>Design</td><td>Friday</td></tr><tr><td>Publish the guide</td><td>Engineering</td><td>Monday</td></tr></tbody></table>
<h2>Try the interaction</h2><p>The button below works normally while reading. In selection mode, clicking it attaches a comment instead.</p><button onclick="this.textContent='Interaction works'">Try the prototype</button>
<h2>Keep the conversation</h2><p>Comments stay attached to a version and a content anchor. When an element changes, its thread can be rebound or shown with its original quote.</p>
<svg role="img" aria-label="Three connected artifact versions" viewBox="0 0 320 72" width="320" height="72" style="max-width:100%;margin-top:20px"><rect x="2" y="2" width="88" height="68" rx="6" fill="none" stroke="#655767"/><rect x="116" y="2" width="88" height="68" rx="6" fill="none" stroke="#655767"/><rect x="230" y="2" width="88" height="68" rx="6" fill="none" stroke="#81184f"/><path d="M90 36h26m88 0h26" stroke="#655767"/><text x="30" y="42" fill="#32132d">v1</text><text x="145" y="42" fill="#32132d">v2</text><text x="260" y="42" fill="#81184f">v3</text></svg>
</main></body></html>`;
const { meta } = await publishArtifact(deps, { title: 'Launch review', owner: 'reviewer', html });
await openThread(deps, { artifactId: meta.id, version: 1, anchorId: null, anchorText: null, authorId: 'reviewer', authorName: 'Reviewer', body: 'Can we confirm the rollout date before this goes out?' });
await proposeSuggestion(deps, {
  artifactId: meta.id, principal: { id: 'colleague', label: 'Colleague' }, baseVersion: 1, body: 'Friday is a holiday for the design team.',
  edits: [{ oldStr: '<td>Friday</td>', newStr: '<td>Thursday</td>' }],
});
const app = createApp({ deps, auth: anonymousAuth('reviewer'), comments: true, artifactsHost: 'localhost', frameAncestors: [base], baseUrl: base });
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', base);
    let response: Response;
    if (req.method === 'GET' && url.pathname === '/') {
      const experience = Object.hasOwn(COMMENT_EXPERIENCES, url.searchParams.get('experience') ?? '') ? url.searchParams.get('experience')! : 'document';
      const read = await getArtifact(deps, meta.id);
      const token = await mintViewToken(deps, { id: meta.id, exp: Math.floor(Date.now() / 1000) + 900 });
      response = new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>artifactkit comment viewer</title><style>body{margin:0;background:#fdfafd}iframe{display:block;width:100%;height:calc(100svh - 56px);border:0}.preset{display:flex;align-items:center;gap:8px;box-sizing:border-box;height:56px;background:#fdfafd;border:1px solid #e1d5e2;border-radius:6px;padding:6px 10px;font:12px/1.4 system-ui}select{font:inherit;min-height:32px;background:transparent;border:0;color:#32132d}</style></head><body><iframe title="Launch review" sandbox="allow-scripts" referrerpolicy="no-referrer" src="/v/${meta.id}?t=${encodeURIComponent(token)}&v=${read.meta.version}"></iframe><label class="preset">Experience <select aria-label="Experience">${Object.keys(COMMENT_EXPERIENCES).map(name => `<option ${name === experience ? 'selected' : ''}>${name}</option>`).join('')}</select></label><script type="module">
import {mountCommentViewer,createCommentClient} from '/kit/browser/comments.js';
const viewer=mountCommentViewer({frame:document.querySelector('iframe'),version:${read.meta.version},client:createCommentClient({live:true,artifactId:${JSON.stringify(meta.id)}}),canComment:true,canResolve:()=>true,suggestions:{propose:true,decide:true,isOwn:c=>c.authorId==='reviewer',onAccepted:()=>location.reload()},experience:${JSON.stringify(experience)}});
if(new URLSearchParams(location.search).get('panel')==='open')viewer.open();
document.querySelector('select').onchange=e=>{if(viewer.hasDraft()&&!confirm('Discard your comment draft and change experience?')){e.target.value=${JSON.stringify(experience)};return;}location.href='/?experience='+encodeURIComponent(e.target.value)};
</script></body></html>`, { headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } });
    } else if (req.method === 'GET' && /^\/kit\/(browser|domain)\/(?:[a-z-]+\/)*[a-z-]+\.js$/.test(url.pathname)) {
      response = await readFile(new URL(`../dist/${url.pathname.slice(5)}`, import.meta.url)).then(body => new Response(body, { headers: { 'content-type': 'text/javascript' } })).catch(() => new Response('Not found', { status: 404 }));
    } else {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer);
      response = await app(new Request(url, { method: req.method ?? 'GET', headers: req.headers as Record<string,string>, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
    }
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) { console.error(e); res.writeHead(500); res.end('Local example failed'); }
});
server.listen(port, 'localhost', () => console.log(`Comment viewer: ${base}\nLocal-only memory/auth demo. Restarting resets comments. Artifact ${meta.id}`));
