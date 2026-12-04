/**
 * A local demo host that runs a page written for Claude's runtime (the Application Queue is the first)
 * on artifactkit: memory adapters, the real API handler, and a chrome page that frames the artifact and
 * speaks the capability channel to it. Used by `scripts/demo-queue-browser.py`; also handy by hand.
 *
 *   ARTIFACTKIT_QUEUE_PAGE=/path/to/page.html node --import tsx scripts/demo-queue-host.ts
 *
 * The page is READ from the path you give and held in memory only. It is personal data: this script
 * never copies it into the repo, and nothing here writes it to disk.
 *
 * What is real: the page, the esbuild-bundled shim and capability host (the same source the package
 * exports), the API handler, the stores. What is stubbed: identity (one demo user, a fixed bearer
 * token) and persistence (memory).
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { createMemoryAdapter } from '../src/adapters/memory/index.ts';
import { createMemoryDirectory } from '../src/adapters/memory/directory.ts';
import { nodeRuntime } from '../src/adapters/runtime/node.ts';
import { createEventService } from '../src/application/events.ts';
import { getArtifact, publishArtifact, type Deps } from '../src/application/artifacts.ts';
import { artifactCsp } from '../src/domain/policy/csp.ts';
import { DEFAULT_LIMITS } from '../src/domain/policy/contract.ts';
import { anonymousAuth } from '../src/mcp/auth.ts';
import { createApiHandler } from '../src/http/api.ts';

const pagePath = process.env.ARTIFACTKIT_QUEUE_PAGE;
if (!pagePath) {
  console.error('Set ARTIFACTKIT_QUEUE_PAGE to the path of the page to run.');
  process.exit(2);
}
// The page template has data placeholders; a half-built local copy can still carry one. Blank it in
// memory rather than fail, so the demo exercises the runtime and not the page's own build.
const raw = (await readFile(pagePath, 'utf8')).replace(/\b__CONTACTS__\b/g, '[]');
// Claude publishes HTML fragments and wraps them; artifactkit's page contract is one complete document
// (ADR 0005 known gap), so the demo host does the wrapping the publisher would.
const html = /<html[\s>]|<!doctype\s+html/i.test(raw) ? raw : `<!doctype html><html><head><meta charset="utf-8"></head><body>${raw}</body></html>`;

const bundle = async (entry: string, name: string): Promise<string> => {
  const out = await build({ entryPoints: [entry], bundle: true, format: 'iife', globalName: name, write: false, platform: 'browser', target: 'es2022' });
  return out.outputFiles[0]?.text ?? '';
};
const [compat, chrome] = await Promise.all([
  bundle(new URL('../src/browser/compat.ts', import.meta.url).pathname, 'AKCompat'),
  bundle(new URL('./demo-chrome.ts', import.meta.url).pathname, 'AKChrome'),
]);

const adapter = createMemoryAdapter();
const log = createEventService({ log: adapter.events, clock: { now: () => new Date() } });
const directory = createMemoryDirectory({ people: [{ id: 'u_demo', name: 'Demo User' }], tokens: { tok_demo: 'u_demo' } });
const deps: Deps = {
  store: adapter.store, bodies: adapter.bodies, comments: adapter.comments, state: adapter.state, events: log,
  caps: { grants: adapter.grants, docs: adapter.docs, directory },
  runtime: nodeRuntime({ secret: 'demo-secret-value-0123456789', events: log }),
};
const { meta } = await publishArtifact(deps, {
  title: 'Application queue (demo)', html, owner: 'u_demo', capabilities: { user: {}, db: {} },
});
const api = createApiHandler({ deps, auth: anonymousAuth('u_demo') });

const frameDoc = async (): Promise<string> => {
  const { html: body } = await getArtifact(deps, meta.id);
  const inject = `<script>${compat}\nAKCompat.installClaudeCompat();</script>`;
  return body.includes('<head>') ? body.replace('<head>', `<head>${inject}`) : inject + body;
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><meta charset=utf-8><title>demo chrome</title><body style="margin:0"><iframe id="frame" src="/frame" sandbox="allow-scripts" style="width:100vw;height:100vh;border:0"></iframe><script>${chrome}\nAKChrome.mount({artifactId:${JSON.stringify(meta.id)}, token:'tok_demo', frame: document.getElementById('frame')});</script>`);
    } else if (url.pathname === '/frame') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('content-security-policy', artifactCsp({ limits: DEFAULT_LIMITS, frameAncestors: ["'self'"] }));
      res.end(await frameDoc());
    } else if (url.pathname === '/__state') {
      const docs = await adapter.docs.list(meta.id, 'roles');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(docs.map((d) => ({ path: d.path, data: d.data, version: d.version }))));
    } else if (url.pathname.startsWith('/api/')) {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await new Promise<string>((resolve) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => resolve(s)); });
      const response = await api(new Request(`http://localhost${req.url}`, { method: req.method ?? 'GET', headers: req.headers as Record<string, string>, ...(body ? { body } : {}) }));
      res.statusCode = response.status;
      response.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(await response.text());
    } else {
      res.statusCode = 404;
      res.end('not found');
    }
  } catch (error) {
    res.statusCode = 500;
    res.end(String(error));
  }
});
server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  const address = server.address();
  console.log(`READY http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`);
});
