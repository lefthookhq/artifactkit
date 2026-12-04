/**
 * Driving adapter: `GET /_blob/<id>`, the one root-relative path the artifacts host serves for an
 * artifact's uploaded assets (ADR 0007, `assets`).
 *
 * WHO may fetch is decided by a token in the query, because an `<img>` cannot send a header and a
 * sandboxed frame's cookies are not dependable across sites: `?b=` (the artifact-scoped blob token the
 * host put in the `url` it returned) or `?t=` (the page's own view token). Every failure is the same
 * bare 404, so nothing can be probed. The artifact must still declare `assets`, and a declaring page
 * can never have a public share link, so there is no share-token path here at all.
 *
 * HOW it is served is what keeps an uploaded file from becoming a page:
 *  - `Content-Type` is the recorded type, `X-Content-Type-Options: nosniff`, always.
 *  - `Content-Security-Policy: default-src 'none'; sandbox` on every response, so a file opened as a
 *    document has no script, no frames and an opaque origin whatever its bytes say.
 *  - SVG is for images only: a request whose `Sec-Fetch-Dest` is a document, frame, embed or object
 *    (or `Sec-Fetch-Mode: navigate`) is refused. The sanitiser is the first defence, this is the second.
 *  - `Cross-Origin-Resource-Policy: cross-origin` and `Access-Control-Allow-Origin: *`: the page is an
 *    opaque origin and so is cross-origin to its own host; fonts need CORS. There is no ambient
 *    credential on the request (no cookie is read), so the token in the URL is the only authority.
 *  - `ETag` is the asset id (bytes are immutable per id), `Cache-Control: private, max-age=300`, and a
 *    matching `If-None-Match` gets a 304 after the same authorisation. A deleted asset stops being
 *    served at once; at worst a viewer's cache keeps showing it for five minutes.
 *  - A single `Range` is honoured (video seeking); anything unsatisfiable is 416.
 */

import { createAssetService } from '../application/assets.ts';
import type { Deps } from '../application/artifacts.ts';
import { toCode } from '../application/artifacts.ts';

const PATH = /^\/_blob\/([a-f0-9]{32})$/;

export const isBlobPath = (path: string): boolean => PATH.test(path);

const SECURITY: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Access-Control-Allow-Origin': '*',
};

const NOT_FOUND = (): Response =>
  new Response('Not found\n', { status: 404, headers: { ...SECURITY, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' } });

const DOCUMENT_DESTINATIONS = new Set(['document', 'iframe', 'frame', 'embed', 'object']);

/** `bytes=a-b`, `bytes=a-`, `bytes=-n` against a known size; null when absent, 'bad' when unsatisfiable. */
function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null; // not a form we honour: serve the whole body
  if (m[1] === '') {
    const n = Number(m[2]);
    return n === 0 ? 'bad' : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || start > end ? 'bad' : { start, end };
}

export function createBlobHandler(deps: Deps): (request: Request, path: string) => Promise<Response | null> {
  const assets = createAssetService(deps);
  return async (request, path) => {
    const match = PATH.exec(path);
    if (!match?.[1]) return null;
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return new Response('Method not allowed\n', { status: 405, headers: { ...SECURITY, Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' } });
    const url = new URL(request.url);
    try {
      const { artifactId, asset } = await assets.resolveBlob({ assetId: match[1], blobToken: url.searchParams.get('b'), viewToken: url.searchParams.get('t') });

      if (asset.contentType === 'image/svg+xml') {
        const dest = request.headers.get('sec-fetch-dest');
        if ((dest && DOCUMENT_DESTINATIONS.has(dest)) || request.headers.get('sec-fetch-mode') === 'navigate') return NOT_FOUND();
      }

      const etag = `"${asset.id}"`;
      const headers: Record<string, string> = {
        ...SECURITY,
        'Content-Type': asset.contentType,
        ETag: etag,
        'Cache-Control': 'private, max-age=300',
        'Accept-Ranges': 'bytes',
        // An SVG that is somehow navigated to still cannot script: the CSP above has no script-src.
        'Content-Disposition': asset.contentType === 'image/svg+xml' || asset.contentType.startsWith('image/') || asset.contentType.startsWith('video/') || asset.contentType.startsWith('font/') ? 'inline' : 'attachment',
      };
      if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });

      const range = parseRange(request.headers.get('range'), asset.sizeBytes);
      if (range === 'bad') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${asset.sizeBytes}` } });
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(asset.sizeBytes) } });

      const { bytes } = await assets.open(artifactId, asset.id);
      if (range) {
        const part = bytes.slice(range.start, range.end + 1);
        return new Response(part, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}`, 'Content-Length': String(part.length) } });
      }
      return new Response(bytes.slice(), { status: 200, headers: { ...headers, 'Content-Length': String(bytes.length) } });
    } catch (error) {
      if (toCode(error) === 'not_found' || toCode(error) === 'invalid') return NOT_FOUND();
      console.error('[artifactkit] blob serve failed', error);
      return new Response('Asset storage is unavailable; try again shortly.\n', { status: 503, headers: { ...SECURITY, 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30', 'Cache-Control': 'private, no-store' } });
    }
  };
}
