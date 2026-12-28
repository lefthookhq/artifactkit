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
/* Suggested edits (ADR 0016). Removed and added text differ by label and line as well as colour. */
.suggestion{margin:2px 0 10px;padding:8px 9px;border:1px solid var(--ak-comment-line);border-left:3px solid var(--ak-comment-accent);border-radius:7px}
.suggestion:not([data-status=pending]){border-left-color:var(--ak-comment-line)}
.sg-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.sg-status{font-size:11px;color:var(--ak-comment-muted)}
.sg-diff{max-height:180px;overflow:auto;overscroll-behavior:contain;margin:4px 0 8px;border-radius:5px;scrollbar-color:var(--ak-comment-line) transparent}
.sg-diff:focus-visible{outline:2px solid var(--ak-comment-accent);outline-offset:2px}
.sg-hunk{display:grid;grid-template-columns:auto 1fr;gap:3px 8px;margin:0;font-size:12.5px;line-height:1.45}
.sg-hunk+.sg-hunk{margin-top:7px;padding-top:7px;border-top:1px dashed var(--ak-comment-line)}
.sg-hunk dt{font-size:11px;line-height:1.65;color:var(--ak-comment-muted)}
.sg-hunk dd{margin:0;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:isolate}
.sg-context{color:var(--ak-comment-muted)}
.sg-hunk del{background:#fbe3e3;color:#7d1a1a;text-decoration:line-through}
.sg-hunk ins{background:#dff3e4;color:#12502a;text-decoration:underline;text-underline-offset:2px}
.thread .sg-problem,.wthread .sg-problem{color:#9a2525;font-size:12px;margin:0 0 6px}
.thread .sg-reason,.wthread .sg-reason{font-size:12px;margin:0 0 6px}
.suggestion .submit{margin-top:0}
.pop .sg-why{min-height:32px;border-top:1px solid var(--ak-comment-line);border-radius:0;padding-top:7px;font-size:12.5px}
.marker[data-suggestions]::after{content:"";position:absolute;top:-3px;right:-3px;width:9px;height:9px;border-radius:50%;background:var(--ak-comment-accent);border:1.5px solid var(--ak-comment-paper)}
/* Margin widgets (opt-in): a marker beside each commented block, expanding to a thread card. */
.widget-layer{position:fixed;inset:0;z-index:999;pointer-events:none}
.wg{display:contents}
.marker{position:fixed;pointer-events:auto;z-index:2;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;min-width:28px;min-height:28px;padding:0;border:1.5px solid var(--ak-comment-accent);border-radius:14px 14px 14px 4px;background:var(--ak-comment-paper);color:var(--ak-comment-accent);font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;box-shadow:0 2px 8px rgba(20,20,30,.18)}
.marker:hover,.marker[aria-expanded=true]{background:var(--ak-comment-accent);color:var(--ak-comment-paper)}
.wg[data-kind=orphan] .marker{border-style:dashed}
.wcard{position:fixed;pointer-events:auto;z-index:1002;display:flex;flex-direction:column;max-height:calc(100vh - 16px);overflow:hidden;background:var(--ak-comment-paper);border:1px solid var(--ak-comment-line);border-radius:12px;box-shadow:0 12px 40px rgba(20,20,30,.2)}
.wbridge{position:fixed;pointer-events:auto;z-index:1;background:transparent}
.wcard:focus-visible{outline:2px solid var(--ak-comment-accent);outline-offset:-2px}
.wcard-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px 2px}
.wcard-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:0 12px;scrollbar-color:var(--ak-comment-line) transparent}
.wcard-foot{flex:none;padding:6px 12px 10px;border-top:1px solid var(--ak-comment-line)}
.wcard-head h3{min-width:0;margin:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;font-size:12.5px;line-height:1.35;font-weight:600}
.wcard-body .error{padding-left:0;padding-right:0}
.wthread{overflow-wrap:anywhere;padding:8px 0;border-top:1px solid var(--ak-comment-line)}
.wthread p{white-space:pre-wrap;overflow-wrap:anywhere;margin:2px 0 8px;font-size:13px}
.wreply{display:flex;flex-direction:column;gap:6px;margin-top:6px}
.wreply textarea{min-height:44px;font-size:12.5px}
.wreply .submit{align-self:flex-end;margin-top:0}
.wlink{width:100%;font-size:12px}
@media(prefers-reduced-motion:no-preference){.wcard{animation:ak-widget-in .12s ease-out}@keyframes ak-widget-in{from{opacity:0;transform:translateY(3px)}}}
@media(prefers-reduced-motion:reduce){.marker,.wcard{animation:none;transition:none}}
::selection{background:#f7c3d7;color:#32132d}
@media(max-width:600px){
  .trigger{right:12px;bottom:12px;min-width:40px;min-height:40px}
  .panel{right:0;left:0;bottom:0;width:100%;max-height:78svh;border-radius:14px 14px 0 0;padding-bottom:env(safe-area-inset-bottom)}
  .shortcuts{display:none}
}
/* With widgets on, the panel is a bottom sheet and the markers step aside below 700px. */
@media(max-width:700px){
  :host([data-widgets]) .widget-layer{display:none}
  :host([data-widgets]) .trigger{right:12px;bottom:12px;min-width:40px;min-height:40px}
  :host([data-widgets]) .panel{right:0;left:0;bottom:0;width:100%;max-height:78svh;border-radius:14px 14px 0 0;padding-bottom:env(safe-area-inset-bottom)}
  :host([data-widgets]) .shortcuts{display:none}
}
`;
