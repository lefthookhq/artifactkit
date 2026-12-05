export { ARTIFACT_REVIEW_URI } from './review-uri.ts';
import { ARTIFACT_REVIEW_URI } from './review-uri.ts';
import { REVIEW_APP_SCRIPT } from './review-app.generated.ts';

export const ARTIFACT_REVIEW_MIME_TYPE = 'text/html;profile=mcp-app';

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ArtifactKit Review</title>
<style>
  :root { color-scheme: light; font: 15px/1.5 system-ui,sans-serif; color: #141413; background: #faf9f5; accent-color: #a53c00; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: clamp(12px, 2.5vw, 24px); }
  h1,h2,h3,p { margin: 0; overflow-wrap: anywhere; }
  h1 { font-size: clamp(1.2rem, 3vw, 1.6rem); letter-spacing: -.025em; }
  h2 { font-size: 1.05rem; }
  h3 { font-size: .9rem; font-weight: 600; }
  small,#version,#status,blockquote { color: #625f58; }
  header { margin-bottom: 12px; }
  main { display: grid; gap: 20px; grid-template-columns: minmax(0, 1fr); }
  @media (min-width: 760px) { main { grid-template-columns: minmax(0, 1fr) minmax(250px, 32%); } }
  iframe { display: block; width: 100%; height: clamp(240px, 50vh, 440px); border: 1px solid #dedbd2; border-radius: 8px; background: white; }
  #unavailable { padding: 16px; border: 1px solid #dedbd2; border-radius: 8px; }
  article { border-bottom: 1px solid #dedbd2; padding: 12px 0; }
  blockquote { margin: 8px 0 0; overflow-wrap: anywhere; }
  .comment { margin: 12px 0; overflow-wrap: anywhere; }
  .comment p { white-space: pre-wrap; }
  .reply { display: grid; justify-items: start; gap: 8px; }
  label { width: 100%; }
  textarea { display: block; width: 100%; margin-top: 4px; resize: vertical; background: white; color: inherit; padding: 8px; border: 1px solid #81796a; border-radius: 6px; font: inherit; }
  button { background: #fffdf8; color: #8d3200; border: 1px solid #a53c00; border-radius: 8px; min-height: 40px; padding: 6px 12px; font: inherit; cursor: pointer; }
  button:hover:not(:disabled) { background: #fff0e4; }
  button:disabled { opacity: .65; cursor: default; }
  .reply button { background: #a53c00; color: white; }
  .reply button:hover:not(:disabled) { background: #8d3200; }
  :focus-visible { outline: 2px solid #a53c00; outline-offset: 3px; }
  #more { margin-top: 12px; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<header><h1>Loading artifact…</h1><p id="version"></p></header>
<main>
  <section aria-label="Artifact preview">
    <iframe sandbox="" title="Static artifact snapshot" hidden></iframe>
    <p id="unavailable" hidden>This version is too large to preview inline.</p>
  </section>
  <section aria-labelledby="comments">
    <h2 id="comments">Comments</h2>
    <p id="status" role="status"></p>
    <div id="threads"></div>
    <button id="more" type="button" hidden>Load more threads</button>
  </section>
</main>
<script>${REVIEW_APP_SCRIPT}</script>
</body>
</html>`;

export function artifactReviewResource() {
  return {
    contents: [{
      uri: ARTIFACT_REVIEW_URI,
      mimeType: ARTIFACT_REVIEW_MIME_TYPE,
      text: html,
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } },
    }],
  };
}
