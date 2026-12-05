const SNAPSHOT_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";
const OMIT = 'base,meta,link,script,iframe,frame,frameset,object,embed,portal,svg,math,template,noscript';
const ATTRIBUTES = /^(?:class|id|style|lang|dir|role|aria-[a-z-]+|alt|width|height|rowspan|colspan|scope|open)$/i;
const IMAGE = /^data:image\/(?:png|gif|jpeg|webp|avif);base64,[a-z0-9+/=\s]+$/i;

/** Parse in an inert template. The output is only for a sandboxed srcdoc frame. */
export function snapshotDocument(document: Document, html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const node of Array.from(template.content.querySelectorAll(OMIT))) node.remove();
  for (const node of Array.from(template.content.querySelectorAll('*'))) {
    for (const name of node.getAttributeNames()) {
      if (ATTRIBUTES.test(name)) continue;
      if (node.localName === 'img' && name === 'src' && IMAGE.test(node.getAttribute(name) ?? '')) continue;
      node.removeAttribute(name);
    }
  }
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_POLICY}">${template.innerHTML}`;
}
