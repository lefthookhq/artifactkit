export { bindAnchor, type ThreadAnchor } from '../domain/anchor/binding.ts';
/** Optional, network-free comment targeting for sandboxed HTML. The host owns identity and writes. */
export const COMMENT_CHANNEL = 'artifactkit.comments';
export const COMMENT_HOST_CHANNEL = 'artifactkit.comments.host';
export interface CommentAnchor { id: string; kind: string; text: string; top: number; left: number; width: number; height: number; visible: boolean }
export interface CommentPoint { x: number; y: number }
export type CommentMessage = { channel: typeof COMMENT_CHANNEL; type: 'cancel' } | { channel: typeof COMMENT_CHANNEL; type: 'anchors'; anchors: CommentAnchor[] } | { channel: typeof COMMENT_CHANNEL; type: 'select'; anchor: CommentAnchor; point?: CommentPoint };
export function isCommentAnchor(value: unknown): value is CommentAnchor {
  if (!value || typeof value !== 'object') return false;
  const a = value as CommentAnchor;
  return typeof a.id === 'string' && a.id.length > 0 && a.id.length <= 256 && typeof a.kind === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(a.kind) && typeof a.text === 'string' && a.text.length <= 500 && ['top','left','width','height'].every(k => typeof a[k as keyof CommentAnchor] === 'number' && Number.isFinite(a[k as keyof CommentAnchor])) && a.width >= 0 && a.height >= 0 && typeof a.visible === 'boolean';
}
export function isCommentMessage(value: unknown): value is CommentMessage {
  if (!value || typeof value !== 'object') return false;
  const m = value as CommentMessage;
  return m.channel === COMMENT_CHANNEL && (m.type === 'cancel' || (m.type === 'anchors' ? Array.isArray(m.anchors) && m.anchors.length <= 1000 && m.anchors.every(isCommentAnchor) : m.type === 'select' && isCommentAnchor(m.anchor) && (m.point === undefined || !!m.point && ['x','y'].every(k => typeof m.point![k as keyof CommentPoint] === 'number' && Number.isFinite(m.point![k as keyof CommentPoint]) && Math.abs(m.point![k as keyof CommentPoint]) < 1e6))));
}
export function commentAnchorId(kind: string, text: string, ordinal: number, key?: string): string {
  if (key) return `${kind}:key:${encodeURIComponent(key).slice(0,200)}:${ordinal}`;
  let hash = 5381;
  for (const ch of text.slice(0,80)) hash = ((hash << 5) + hash + ch.charCodeAt(0)) | 0;
  return `${kind}:${(hash >>> 0).toString(36)}:${ordinal}`;
}
export function installCommentBridge(view: Window & typeof globalThis = window) {
  const doc = view.document, parent = view.parent;
  let mode = false, queued = 0, disposed = false;
  const nodes = new Map<string, HTMLElement>();
  const controls = 'button,a[href],input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=switch],[role=radio],[role=slider],[role=tab],[role=menuitem]';
  const selector = `[data-commentable],[data-artifact-key],h1,h2,h3,h4,h5,h6,p,li,table,figure,blockquote,pre,section,article,img,${controls}`;
  const normalize = (value: string) => value.replace(/\s+/g,' ').trim().slice(0,500);
  // Describe controls without reading entered values or selected options.
  function text(el: HTMLElement): string {
    const labelled = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => doc.getElementById(id)?.textContent ?? '').join(' ');
    const label = normalize(labelled) || el.getAttribute('aria-label') || Array.from((el as HTMLInputElement).labels ?? [], label => label.textContent ?? '').join(' ');
    if (label) return normalize(label);
    if (el.matches('input,textarea,select')) return normalize(el.getAttribute('placeholder') || el.getAttribute('title') || (el.matches('input[type=submit],input[type=button],input[type=reset]') ? el.getAttribute('value') : '') || `${el.getAttribute('type') ?? el.tagName.toLowerCase()} field`);
    return normalize(el.innerText ?? el.textContent ?? '') || normalize(el.getAttribute('alt') || el.getAttribute('title') || (el.matches(controls) ? 'Unlabeled control' : ''));
  }
  function collect() {
    nodes.clear();
    const seen = new Map<string,number>();
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(selector))) {
      if (nodes.size >= 1000 || el.closest('[data-artifact-comment-ui],[data-commentable=false],script,style,[hidden],input[type=hidden]') || !text(el)) continue;
      const key = el.getAttribute('data-artifact-key') ?? el.getAttribute('data-anchor-key') ?? (el.matches(controls) ? el.id || undefined : undefined);
      const kind = el.tagName.toLowerCase(), base = commentAnchorId(kind,text(el),0,key);
      const ordinal = (seen.get(base) ?? 0) + 1; seen.set(base,ordinal);
      nodes.set(commentAnchorId(kind,text(el),ordinal,key),el);
    }
  }
  function anchor(id: string, el: HTMLElement): CommentAnchor {
    const r = el.getBoundingClientRect();
    return { id, kind: el.tagName.toLowerCase(), text: text(el), top:r.top,left:r.left,width:r.width,height:r.height,visible:r.width>0 && r.height>0 && r.bottom>0 && r.top<view.innerHeight && r.right>0 && r.left<view.innerWidth && view.getComputedStyle(el).visibility !== 'hidden' };
  }
  function scanNow() {
    if (disposed) return;
    view.cancelAnimationFrame(queued); queued = 0; collect();
    parent.postMessage({channel:COMMENT_CHANNEL,type:'anchors',anchors:Array.from(nodes,([id,el])=>anchor(id,el))},'*');
  }
  function send() {
    if (queued || disposed) return;
    queued = view.requestAnimationFrame(scanNow);
  }
  function target(event: Event): [string,HTMLElement] | undefined {
    if (!(event.target instanceof view.Element)) return;
    let el: Element | null = event.target;
    while (el) { for (const entry of nodes) if (entry[1] === el) return entry; el = el.parentElement; }
  }
  const keydown = (e: KeyboardEvent) => { if(mode && e.key === 'Escape'){ mode=false;clear();doc.documentElement.removeAttribute('data-artifact-comment-mode');parent.postMessage({channel:COMMENT_CHANNEL,type:'cancel'},'*');} };
  let hover: HTMLElement | undefined;
  const clear = () => { hover?.removeAttribute('data-artifact-comment-hover'); hover = undefined; };
  const move = (e: Event) => { if (!mode) return; const next=target(e)?.[1]; if(next!==hover){clear();hover=next;hover?.setAttribute('data-artifact-comment-hover','');} };
  const click = (e: Event) => { if(!mode)return;const entry=target(e);if(!entry)return;e.preventDefault();e.stopImmediatePropagation();parent.postMessage({channel:COMMENT_CHANNEL,type:'select',anchor:anchor(...entry),...(e instanceof view.MouseEvent?{point:{x:e.clientX,y:e.clientY}}:{})},'*'); };
  // Prevent native menus, focus and drag actions before click in comment mode.
  const pointerdown = (e: Event) => { if(mode && target(e)){e.preventDefault();e.stopImmediatePropagation();} };
  const message = (e: MessageEvent) => {
    if(e.source !== parent || !e.data || e.data.channel !== COMMENT_HOST_CHANNEL) return;
    if(e.data.type === 'mode') {mode=e.data.enabled===true;doc.documentElement.toggleAttribute('data-artifact-comment-mode',mode);if(!mode)clear();scanNow();}
    if(e.data.type === 'rescan') scanNow();
    if(e.data.type === 'focus' && typeof e.data.id === 'string') {const el=nodes.get(e.data.id);if(el){clear();hover=el;el.setAttribute('data-artifact-comment-hover','');el.scrollIntoView({block:'center',behavior:'smooth'});}}
  };
  const style = doc.createElement('style');style.dataset.artifactCommentUi='';style.textContent=`[data-artifact-comment-mode] :is(${selector}){cursor:crosshair!important}[data-artifact-comment-hover]{outline:3px solid var(--artifactkit-comment-accent,var(--ss-primary,#2563eb))!important;outline-offset:3px;scroll-margin:80px}`;
  (doc.head??doc.documentElement).appendChild(style);
  doc.addEventListener('keydown',keydown);doc.addEventListener('pointermove',move);doc.addEventListener('click',click,true);doc.addEventListener('pointerdown',pointerdown,true);view.addEventListener('message',message);view.addEventListener('scroll',send,true);view.addEventListener('resize',send);
  const observer=new view.MutationObserver(send);observer.observe(doc.documentElement,{childList:true,subtree:true,characterData:true});
  if(doc.readyState==='loading')doc.addEventListener('DOMContentLoaded',scanNow,{once:true});else scanNow();
  return {dispose(){disposed=true;view.cancelAnimationFrame(queued);observer.disconnect();clear();style.remove();doc.documentElement.removeAttribute('data-artifact-comment-mode');doc.removeEventListener('DOMContentLoaded',scanNow);doc.removeEventListener('keydown',keydown);doc.removeEventListener('pointermove',move);doc.removeEventListener('click',click,true);doc.removeEventListener('pointerdown',pointerdown,true);view.removeEventListener('message',message);view.removeEventListener('scroll',send,true);view.removeEventListener('resize',send);}};
}
