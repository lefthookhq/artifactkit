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
    view.cancelAnimationFrame(queued); queued = 0; collect();paint();
    parent.postMessage({channel:COMMENT_CHANNEL,type:'anchors',anchors:Array.from(nodes,([id,el])=>anchor(id,el))},'*');
  }
  function send() {
    if (queued || disposed) return;
    queued = view.requestAnimationFrame(scanNow);
  }
  // A sibling of the artifact body intercepts hit testing as well as DOM events:
  // capture-only listeners cannot suppress CSS :hover or native tooltips.
  const shield = doc.createElement('div');
  shield.dataset.artifactCommentUi=''; shield.dataset.artifactCommentShield='';
  shield.tabIndex=-1; shield.setAttribute('role','region');
  shield.setAttribute('aria-label','Comment selection. Click a highlighted component. Press Escape to cancel.');
  shield.style.cssText='position:fixed;inset:0;z-index:2147483647;display:none;cursor:crosshair;touch-action:pan-x pan-y;background:transparent';
  const highlight = doc.createElement('div');
  highlight.dataset.artifactCommentHighlight=''; highlight.setAttribute('aria-hidden','true');
  highlight.style.cssText='position:fixed;pointer-events:none;display:none;box-sizing:border-box';
  shield.appendChild(highlight); doc.documentElement.appendChild(shield);
  let hover: HTMLElement | undefined;
  function paint() {
    const r=hover?.getBoundingClientRect();
    highlight.style.display=mode && r && r.width>0 && r.height>0?'block':'none';
    if(r) Object.assign(highlight.style,{left:`${r.left}px`,top:`${r.top}px`,width:`${r.width}px`,height:`${r.height}px`});
  }
  const clear = () => { hover?.removeAttribute('data-artifact-comment-hover'); hover=undefined;paint(); };
  function target(event: Event): [string,HTMLElement] | undefined {
    const hits=event instanceof view.MouseEvent && event.target instanceof view.Node && shield.contains(event.target)
      ? doc.elementsFromPoint(event.clientX,event.clientY).filter(el=>!el.closest('[data-artifact-comment-ui]'))
      : event.target instanceof view.Element?[event.target]:[];
    for(const hit of hits) {
      // An excluded subtree must never fall through to its commentable ancestor.
      if(hit.closest('[data-commentable=false]')) return;
      let el: Element | null=hit;
      while(el) {for(const entry of nodes) if(entry[1]===el)return entry;el=el.parentElement;}
    }
  }
  function setMode(enabled: boolean) {
    mode=enabled;clear();doc.documentElement.toggleAttribute('data-artifact-comment-mode',mode);
    shield.style.display=mode?'block':'none';
    if(mode)shield.focus({preventScroll:true});
  }
  const interact = (e: Event) => {
    if(!mode)return;
    if(e.type==='keydown') {
      const key=(e as KeyboardEvent).key;
      if(key==='Escape') {e.preventDefault();e.stopImmediatePropagation();setMode(false);parent.postMessage({channel:COMMENT_CHANNEL,type:'cancel'},'*');return;}
      // Keep native scrolling and Tab out to the host available, without letting
      // artifact keyboard handlers activate controls or shortcuts.
      if(!['Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','PageUp','PageDown','Home','End',' '].includes(key))e.preventDefault();
    }
    const entry=target(e);
    if(['pointermove','pointerover','mousemove','mouseover'].includes(e.type)) {
      const next=entry?.[1];if(next!==hover){clear();hover=next;hover?.setAttribute('data-artifact-comment-hover','');}paint();
    }
    if(e.type==='pointerleave' && e.target===shield)clear();
    if(e.type==='click' && entry)parent.postMessage({channel:COMMENT_CHANNEL,type:'select',anchor:anchor(...entry),...(e instanceof view.MouseEvent?{point:{x:e.clientX,y:e.clientY}}:{})},'*');
    if(['click','dblclick','auxclick','contextmenu','pointerdown','mousedown','dragstart','drop'].includes(e.type))e.preventDefault();
    e.stopImmediatePropagation();
  };
  const events=['keydown','keyup','keypress','pointerover','pointerenter','pointerout','pointerleave','pointermove','pointerdown','pointerup','pointercancel','mouseover','mouseenter','mouseout','mouseleave','mousemove','mousedown','mouseup','click','dblclick','auxclick','contextmenu','dragstart','dragover','drop','touchstart','touchmove','touchend','wheel'];
  const message = (e: MessageEvent) => {
    if(e.source !== parent || !e.data || e.data.channel !== COMMENT_HOST_CHANNEL) return;
    if(e.data.type === 'mode') {setMode(e.data.enabled===true);scanNow();}
    if(e.data.type === 'rescan') scanNow();
    if(e.data.type === 'focus' && typeof e.data.id === 'string') {const el=nodes.get(e.data.id);if(el){clear();hover=el;el.setAttribute('data-artifact-comment-hover','');el.scrollIntoView({block:'center',behavior:'smooth'});paint();}}
  };
  const style = doc.createElement('style');style.dataset.artifactCommentUi='';style.textContent=`[data-artifact-comment-mode] :is(${selector}){cursor:crosshair!important}[data-artifact-comment-highlight]{border:2px solid var(--artifactkit-comment-accent,#3b82f6);background:var(--artifactkit-comment-fill,rgba(59,130,246,.16))}[data-artifact-comment-hover]{scroll-margin:80px}:root:not([data-artifact-comment-mode]) [data-artifact-comment-hover]{outline:3px solid var(--artifactkit-comment-accent,#3b82f6)!important;outline-offset:3px}`;
  (doc.head??doc.documentElement).appendChild(style);
  for(const type of events)view.addEventListener(type,interact,{capture:true,passive:false});
  view.addEventListener('message',message);view.addEventListener('scroll',send,true);view.addEventListener('resize',send);
  const observer=new view.MutationObserver(send);observer.observe(doc.documentElement,{childList:true,subtree:true,characterData:true});
  if(doc.readyState==='loading')doc.addEventListener('DOMContentLoaded',scanNow,{once:true});else scanNow();
  return {dispose(){disposed=true;view.cancelAnimationFrame(queued);observer.disconnect();clear();style.remove();shield.remove();doc.documentElement.removeAttribute('data-artifact-comment-mode');doc.removeEventListener('DOMContentLoaded',scanNow);for(const type of events)view.removeEventListener(type,interact,true);view.removeEventListener('message',message);view.removeEventListener('scroll',send,true);view.removeEventListener('resize',send);}};
}
