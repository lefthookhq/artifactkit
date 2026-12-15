/**
 * Self-contained runtime installed by the host at serve time, never authored by an agent.
 * A literal script avoids runtime bundlers, filesystem access and CSP changes in Worker hosts.
 * Keep all communication bounded and verify the parent WindowProxy, since origin is opaque.
 */
export const COMMENT_PICKER_SCRIPT = String.raw`(() => {
  if (window.__artifactkitCommentPicker || window.parent === window) return;
  window.__artifactkitCommentPicker = true;
  const CHANNEL = 'artifactkit.comments';
  const HOST = 'artifactkit.comments.host';
  let session = '', mode = false, selected = null, targets = new Map(), anchors = [], originals = new Map();
  let overlay, notice, scheduled = false, previousCursor = '';
  // Opt-in tracking: the host names anchor ids and receives their viewport rectangles, nothing else.
  let tracked = new Set(), highlightEl = null, rectFrame = false, lastRects = '';
  const MAX = 1500, num = (v, min) => Number.isFinite(v) ? Math.max(min, Math.min(99999, Math.round(v))) : 0;
  const send = (data) => window.parent.postMessage({channel: CHANNEL, v: 1, session, ...data}, '*');
  const label = el => {
    const named = el.getAttribute('aria-label') || el.getAttribute('alt');
    if (named) return named.replace(/\s+/g,' ').trim().slice(0,160);
    if (el.matches('input,textarea,select,[contenteditable]')) return el.tagName.toLowerCase();
    const walker = document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
    let text = '', node;
    while ((node = walker.nextNode()) && text.length < 320) {
      const parent = node.parentElement;
      if (!parent || parent.closest('script,style,textarea,select,input,[contenteditable],[hidden],[aria-hidden="true"]')) continue;
      if (getComputedStyle(parent).display === 'none' || getComputedStyle(parent).visibility === 'hidden') continue;
      text += ' ' + node.textContent;
    }
    return text.replace(/\s+/g,' ').trim().slice(0,160) || el.tagName.toLowerCase();
  };
  const usable = el => el instanceof Element && !el.closest('[data-artifactkit-picker]') &&
    !['HTML','BODY','SCRIPT','STYLE','HEAD','META','LINK','TEMPLATE','NOSCRIPT','OPTION','BR','IFRAME'].includes(el.tagName) &&
    !el.closest('[hidden],[aria-hidden="true"]') && !['password','hidden'].includes(el.getAttribute('type')) &&
    getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden' &&
    (el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
  const hash = text => { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619); return (h >>> 0).toString(36); };
  const scan = () => {
    targets.clear(); anchors = []; const counts = new Map();
    for (const el of document.body.querySelectorAll('*')) {
      if (anchors.length >= 1500) break;
      if (!usable(el)) continue;
      const kind = el.tagName.toLowerCase(), text = label(el), key = kind + ':' + hash(text.slice(0,80));
      const n = (counts.get(key) || 0) + 1; counts.set(key,n);
      const anchor = {id: key + ':' + n, kind, text};
      anchors.push(anchor); targets.set(anchor.id, el);
    }
    send({type:'anchors', anchors});
    scheduleRects();
  };
  // A block scrolled out of an overflow container keeps a rectangle inside the viewport but is not visible.
  const clipped = (el, b) => {
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const r = p.getBoundingClientRect();
      if (b.right <= r.left || b.left >= r.right || b.bottom <= r.top || b.top >= r.bottom) return true;
    }
    return false;
  };
  const measure = force => {
    rectFrame = false;
    if (highlightEl) paint(highlightEl);
    if (!session || !tracked.size) return;
    const rects = Object.create(null); let n = 0;
    for (const id of tracked) {
      const el = targets.get(id);
      if (!el || !el.isConnected) continue;
      const b = el.getBoundingClientRect();
      if (!(b.width > 0 && b.height > 0) || clipped(el, b)) continue;
      rects[id] = {x:num(b.left,-99999), y:num(b.top,-99999), width:num(b.width,0), height:num(b.height,0)};
      if (++n >= MAX) break;
    }
    const signature = JSON.stringify(rects);
    if (!force && signature === lastRects) return;
    lastRects = signature; send({type:'anchor-rects', rects});
  };
  const scheduleRects = () => {
    if (rectFrame || !session || (!tracked.size && !highlightEl)) return;
    rectFrame = true; requestAnimationFrame(() => measure(false));
  };
  const hide = () => { if (overlay) overlay.hidden = true; };
  const draw = el => { selected = el; paint(el); };
  const paint = el => {
    if (!overlay) return;
    if (!el || !usable(el)) { hide(); return; }
    const r = el.getBoundingClientRect();
    overlay.hidden = false; Object.assign(overlay.style,{top:r.top+'px',left:r.left+'px',width:r.width+'px',height:r.height+'px'});
  };
  const setMode = enabled => {
    const wasMode = mode;
    if (enabled && !mode) previousCursor = document.documentElement.style.cursor;
    mode = enabled; hide(); selected = null; highlightEl = null;
    if (notice) notice.hidden = !mode;
    if (mode || wasMode) document.documentElement.style.cursor = mode ? 'crosshair' : previousCursor;
    for (const [el, old] of originals) { if (old === null) el.removeAttribute('tabindex'); else el.setAttribute('tabindex',old); }
    originals.clear();
    if (mode) {
      scan();
      for (const el of targets.values()) { originals.set(el,el.getAttribute('tabindex')); el.setAttribute('tabindex','0'); }
      const first = targets.values().next().value; if (first) first.focus({preventScroll:true});
    }
  };
  const pick = el => {
    if (!mode || !usable(el)) return;
    scan();
    const entry = [...targets.entries()].find(([,target]) => target === el);
    if (!entry) return;
    const anchor = anchors.find(a => a.id === entry[0]);
    const box = el.getBoundingClientRect();
    const rect = { x: box.left, y: box.top, width: box.width, height: box.height };
    setMode(false); send({type:'selected', anchor, rect});
  };
  const move = event => { if (mode) draw(event.target); };
  const click = event => { if (!mode) return; event.preventDefault(); event.stopImmediatePropagation(); pick(event.target); };
  const keydown = event => {
    if (!mode) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); setMode(false); send({type:'cancelled'}); }
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopImmediatePropagation(); pick(document.activeElement); }
  };
  const schedule = () => {
    if (scheduled || !session) return; scheduled = true;
    setTimeout(() => { scheduled = false; scan(); if (mode) draw(selected); },200);
  };
  const message = event => {
    const m = event.data;
    if (event.source !== window.parent || !m || m.channel !== HOST || m.v !== 1 || typeof m.session !== 'string' || !m.session || m.session.length > 64) return;
    if (m.type === 'connect') { session = m.session; tracked = new Set(); highlightEl = null; lastRects = ''; scan(); return; }
    if (m.session !== session) return;
    if (m.type === 'mode' && typeof m.enabled === 'boolean') setMode(m.enabled);
    if (m.type === 'rescan') scan();
    if (m.type === 'track' && Array.isArray(m.ids) && m.ids.length <= MAX && m.ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200)) { tracked = new Set(m.ids); lastRects = ''; measure(true); }
    if (m.type === 'highlight' && !mode && (m.id === null || typeof m.id === 'string')) { highlightEl = m.id === null ? null : targets.get(m.id) || null; paint(highlightEl); }
    if (m.type === 'focus' && typeof m.id === 'string') { const el = targets.get(m.id); if (el) { el.scrollIntoView({block:'center',behavior:'auto'}); draw(el); setTimeout(hide,1600); } }
  };
  const start = () => {
    overlay = document.createElement('div'); overlay.dataset.artifactkitPicker = ''; overlay.hidden = true;
    Object.assign(overlay.style,{position:'fixed',pointerEvents:'none',zIndex:'2147483647',outline:'2px solid #81184f',outlineOffset:'2px',background:'rgba(129,24,79,.08)'});
    notice = document.createElement('div'); notice.dataset.artifactkitPicker = ''; notice.hidden = true;
    notice.setAttribute('role','status'); notice.textContent = 'Select an element to comment · Esc to cancel';
    Object.assign(notice.style,{position:'fixed',bottom:'20px',left:'20px',right:'20px',width:'fit-content',maxWidth:'calc(100% - 40px)',padding:'10px 14px',background:'#32132d',color:'#fdfafd',borderRadius:'8px',font:'14px/1.4 system-ui',pointerEvents:'none',zIndex:'2147483647'});
    document.body.append(overlay,notice);
    document.addEventListener('pointermove',move,true); document.addEventListener('focusin',move,true);
    document.addEventListener('click',click,true); document.addEventListener('keydown',keydown,true);
    window.addEventListener('message',message); window.addEventListener('scroll',() => { if (mode) draw(selected); scheduleRects(); },true); window.addEventListener('resize',() => { schedule(); scheduleRects(); });
    // Layout can change with no DOM mutation, scroll or window resize: images and fonts arriving, content resizing, animations.
    for (const type of ['load','transitionend','animationend']) document.addEventListener(type,scheduleRects,true);
    window.addEventListener('load',scheduleRects);
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone',scheduleRects);
    if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleRects).observe(document.body);
    const observer = new MutationObserver(records => { if (records.some(r => !r.target.closest?.('[data-artifactkit-picker]'))) { schedule(); scheduleRects(); } });
    observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden','aria-hidden','aria-label','alt']});
    send({type:'ready'});
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded',start,{once:true}); else start();
})();`;

/** Stored HTML remains unchanged. Existing runtime is not duplicated in composed views. */
export function withCommentPicker(html: string): string {
  const marker = 'id="artifactkit-comment-picker"';
  if (html.includes(marker)) return html;
  const script = `<script ${marker}>${COMMENT_PICKER_SCRIPT}</script>`;
  // Browsers process a trailing script in the body, without regex-rewriting authored scripts/comments.
  return html + '\n' + script;
}
