/**
 * Override these inherited --ak-comment-* properties or style exposed shadow parts.
 *
 * The chrome is deliberately small: a floating card in the corner rather than a full-height
 * sidebar, because the artifact is the thing being read and the comments are a layer over it.
 * Defaults are tuned for a 320px card, 13px type and 32-38px controls; a deployment that wants the
 * old full-height panel can raise --ak-comment-width and override .panel.
 */
export const COMMENT_VIEWER_CSS = `
:host{--ak-comment-ink:#32132d;--ak-comment-paper:#fdfafd;--ak-comment-muted:#655767;--ak-comment-line:#e1d5e2;--ak-comment-accent:#81184f;--ak-comment-width:320px;font:13px/1.5 system-ui,sans-serif;color:var(--ak-comment-ink)}
[hidden]{display:none!important}*{box-sizing:border-box}button,textarea,select{font:inherit;color:inherit}
button{cursor:pointer;min-height:32px;border:1px solid var(--ak-comment-line);border-radius:7px;background:var(--ak-comment-paper);padding:4px 9px;font-size:12.5px}
button:hover{background:color-mix(in srgb,var(--ak-comment-ink) 6%,var(--ak-comment-paper))}button:disabled{opacity:.55;cursor:default}
button:focus-visible,textarea:focus-visible,select:focus-visible{outline:2px solid var(--ak-comment-accent);outline-offset:2px}
svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
button.icon{display:inline-flex;align-items:center;justify-content:center;padding:6px;min-width:32px;min-height:32px}
.trigger{position:fixed;right:14px;bottom:14px;z-index:1000;display:inline-flex;align-items:center;gap:4px;min-width:36px;min-height:36px;padding:6px 8px;border-radius:999px;box-shadow:0 2px 10px rgba(20,20,30,.16);opacity:.88}
.trigger:hover,.trigger:focus-visible{opacity:1}
.trigger[aria-pressed=true]{color:var(--ak-comment-accent);border-color:var(--ak-comment-accent)}
.badge:empty{display:none}.badge{font-size:11px;font-variant-numeric:tabular-nums;font-weight:600}
.panel{position:fixed;right:14px;bottom:58px;width:min(var(--ak-comment-width),calc(100vw - 28px));max-height:min(460px,calc(100% - 80px));z-index:1001;background:var(--ak-comment-paper);border:1px solid var(--ak-comment-line);border-radius:12px;box-shadow:0 12px 40px rgba(20,20,30,.18);display:flex;flex-direction:column;overflow:hidden}
.panel[hidden]{display:none}
.header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-bottom:1px solid var(--ak-comment-line)}
h2{min-width:0;overflow-wrap:anywhere;font-size:13.5px;line-height:1.3;margin:0;font-weight:600}
.tools{display:flex;gap:6px;padding:7px 12px;flex-wrap:wrap}.tools button{flex:1}
.filter{display:flex;gap:6px;align-items:center;padding:0 12px 8px}
.filter select{flex:1;min-height:28px;font-size:12px;background:transparent;border:1px solid var(--ak-comment-line);padding:3px 5px;border-radius:6px}
.stream{overflow:auto;overscroll-behavior:contain;flex:0 1 auto;padding:0 12px;min-height:0;max-height:280px;scrollbar-color:var(--ak-comment-line) transparent}
.thread{overflow-wrap:anywhere;padding:10px 0;border-top:1px solid var(--ak-comment-line)}
.thread p{white-space:pre-wrap;overflow-wrap:anywhere;margin:2px 0 8px;font-size:13px}
.thread strong{display:block;font-size:12px}
.byline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.byline strong{display:inline;min-width:0;overflow-wrap:anywhere}
.byline-origin{display:inline-flex}
.agent-badge{min-height:24px;min-width:24px;padding:0 7px;border-radius:999px;border-color:var(--ak-comment-line);background:transparent;color:var(--ak-comment-muted);font-size:10.5px;line-height:1;letter-spacing:.02em}
.agent-badge:hover,.agent-badge[aria-expanded=true]{color:var(--ak-comment-accent);border-color:var(--ak-comment-accent);background:transparent}
.origin-card{position:fixed;z-index:1003;padding:8px 10px;background:var(--ak-comment-paper);border:1px solid var(--ak-comment-line);border-radius:10px;box-shadow:0 8px 24px rgba(20,20,30,.18);font-size:12px;line-height:1.45}
.origin-title{font-weight:600;font-size:12px;margin-bottom:4px}
.origin-fields{display:grid;grid-template-columns:auto 1fr;gap:1px 8px;margin:0}
.origin-fields dt{color:var(--ak-comment-muted);font-size:11px}.origin-fields dd{margin:0;overflow-wrap:anywhere}
.origin-note{margin-top:5px;color:var(--ak-comment-muted);font-size:11px}
.meta{display:block;margin-bottom:5px;font-size:11px;color:var(--ak-comment-muted)}
.quote{display:block;width:100%;text-align:left;margin:6px 0;overflow-wrap:anywhere;font-size:12px;padding:5px 7px}
.actions{display:flex;gap:6px;flex-wrap:wrap}
.composer{padding:8px 12px;border-top:1px solid var(--ak-comment-line)}
label{display:block;margin-bottom:4px;font-size:12px}
textarea{width:100%;resize:vertical;min-height:54px;max-height:160px;padding:7px 8px;font-size:13px;background:var(--ak-comment-paper);border:1px solid var(--ak-comment-line);border-radius:6px;caret-color:var(--ak-comment-accent)}
.submit{background:var(--ak-comment-ink);color:var(--ak-comment-paper);margin-top:6px;min-height:30px}
.submit:hover{background:var(--ak-comment-accent)}
.error{overflow-wrap:anywhere;padding:4px 12px;color:#9a2525;font-size:12px}
.hint{color:var(--ak-comment-muted);padding:8px 12px;font-size:12px}
.shortcuts{display:flex;flex-wrap:nowrap;align-items:center;gap:4px;padding:5px 12px;border-top:1px solid var(--ak-comment-line);font-size:10.5px;white-space:nowrap;overflow:hidden}
.shortcuts kbd{font:inherit;font-size:10.5px;padding:1px 4px;border:1px solid var(--ak-comment-line);border-radius:4px;background:color-mix(in srgb,var(--ak-comment-ink) 4%,var(--ak-comment-paper))}
.shortcuts span{color:var(--ak-comment-muted);margin-right:5px;overflow:hidden;text-overflow:ellipsis}
.target{display:flex;gap:6px;align-items:center;margin-bottom:6px;font-size:12px}.target span{overflow-wrap:anywhere;flex:1}
.pop{position:fixed;z-index:1002;display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--ak-comment-line);border-radius:10px;background:color-mix(in srgb,var(--ak-comment-paper) 92%,transparent);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);box-shadow:0 10px 30px rgba(20,20,30,.22)}
.pop-target{margin:0;font-size:11px;color:var(--ak-comment-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pop textarea{min-height:84px;max-height:40vh;border:0;background:transparent;padding:2px;font-size:13.5px;line-height:1.45;resize:vertical}
.pop textarea:focus-visible{outline:none}
.pop-row{display:flex;justify-content:flex-end;gap:6px}
.pop .submit{background:var(--ak-comment-ink);color:var(--ak-comment-paper);border-color:transparent;padding:4px 14px}
.pop .submit:hover{background:var(--ak-comment-accent)}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}
::selection{background:#f7c3d7;color:#32132d}
@media(max-width:600px){
  .trigger{right:12px;bottom:12px;min-width:40px;min-height:40px}
  .panel{right:0;left:0;bottom:0;width:100%;max-height:78svh;border-radius:14px 14px 0 0;padding-bottom:env(safe-area-inset-bottom)}
  .shortcuts{display:none}
}
`;
