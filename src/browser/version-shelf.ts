export interface VersionShelfAuthor {
  name: string;
  /** Only verified host identity should be marked confirmed. */
  confirmed: boolean;
}

/** Safe inputs for a generated preview; the shelf never renders stored artifact HTML. */
export interface VersionShelfMiniature {
  accent?: string;
  blocks?: number;
}

export interface VersionShelfEntry {
  id: string;
  version: number;
  createdAt: string;
  author?: VersionShelfAuthor;
  summary?: string;
  miniature?: VersionShelfMiniature;
}

export interface VersionShelfOptions {
  /** The currently displayed document element. It recedes while the shelf is open. */
  frame: HTMLElement;
  currentVersion: number;
  /** Earlier versions, newest first. */
  versions: readonly VersionShelfEntry[];
  /** Called with a selected version so the host can load it for inspection. */
  onSelect: (version: VersionShelfEntry) => void;
  container?: HTMLElement;
  /** Set false when the host supplies its own trigger. */
  trigger?: boolean;
  styleNonce?: string;
  /** Load a host-served stylesheet inside the scoped shadow root. */
  styleHref?: string;
  /** Set false when the host supplies styles through styleHref or another mechanism. */
  styles?: boolean;
}

export interface VersionShelfController {
  open(): void;
  close(): void;
  destroy(): void;
  updateVersions(versions: readonly VersionShelfEntry[]): void;
}

export const VERSION_SHELF_CSS = `
:host{--ak-vs-ink:#211b28;--ak-vs-muted:#77717f;--ak-vs-paper:#fbf9fc;--ak-vs-line:#e7e1ea;--ak-vs-accent:#7645aa;font:14px/1.45 system-ui,-apple-system,sans-serif;color:var(--ak-vs-ink)}
[hidden]{display:none!important}*{box-sizing:border-box}button{font:inherit;color:inherit;cursor:pointer}
button:focus-visible{outline:3px solid color-mix(in srgb,var(--ak-vs-accent) 70%,white);outline-offset:3px}
.trigger{position:fixed;right:16px;top:16px;z-index:1;border:1px solid var(--ak-vs-line);border-radius:999px;background:var(--ak-vs-paper);padding:9px 14px;box-shadow:0 5px 20px #211b2822;font-size:13px}
.veil{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:28px;background:rgba(29,23,35,.35);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);opacity:1;transition:opacity .32s ease}
.veil[hidden]{display:none}.shelf{position:relative;width:min(920px,100%);max-height:min(760px,calc(100vh - 56px));overflow:auto;overscroll-behavior:contain;padding:26px;border:1px solid #ffffffa8;border-radius:24px;background:color-mix(in srgb,var(--ak-vs-paper) 94%,transparent);box-shadow:0 32px 100px #17101f45;transform:translateY(0) scale(1);animation:ak-vs-enter .48s cubic-bezier(.2,.8,.2,1) both}
@keyframes ak-vs-enter{from{opacity:0;transform:translateY(38px) scale(.96)}to{opacity:1;transform:translateY(0) scale(1)}}
.top{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;margin-bottom:20px}.eyebrow{margin:0 0 4px;color:var(--ak-vs-muted);font-size:11px;text-transform:uppercase;letter-spacing:.12em}.heading{margin:0;font-size:clamp(22px,4vw,34px);letter-spacing:-.04em;line-height:1.1}.subheading{margin:7px 0 0;color:var(--ak-vs-muted);font-size:13px}.close{flex:none;border:1px solid var(--ak-vs-line);border-radius:999px;background:#fff;padding:8px 13px;font-size:12px}
.versions{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,248px),1fr));gap:14px;align-items:start;padding:8px 2px 10px}
.card{position:relative;display:flex;flex-direction:column;gap:11px;width:100%;min-height:230px;padding:12px;text-align:left;border:1px solid var(--ak-vs-line);border-radius:16px;background:white;box-shadow:0 6px 20px #211b280d;transition:transform .22s ease,box-shadow .22s ease,border-color .22s ease;animation:ak-vs-card .42s both;animation-delay:calc(var(--index,0) * 45ms)}
@keyframes ak-vs-card{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
.card:hover{transform:translateY(-4px);border-color:color-mix(in srgb,var(--ak-vs-accent) 45%,var(--ak-vs-line));box-shadow:0 14px 32px #211b281a}.mini{height:112px;width:100%;display:flex;flex-direction:column;gap:7px;overflow:hidden;padding:13px;border-radius:10px;background:linear-gradient(145deg,color-mix(in srgb,var(--mini-accent,#d8c7e8) 20%,white),#f4f0f7)}
.mini-bar{height:8px;border-radius:9px;background:var(--mini-accent,#a587bd);opacity:.75}.mini-bar:nth-child(1){width:43%;height:10px}.mini-bar:nth-child(2){width:82%;margin-top:8px;opacity:.32}.mini-bar:nth-child(3){width:67%;opacity:.25}.mini-bar:nth-child(4){width:74%;opacity:.22}.mini-bar:nth-child(5){width:49%;opacity:.2}.mini-bar:nth-child(6){width:62%;opacity:.18}.mini-bar:nth-child(7){width:56%;opacity:.16}.mini-bar:nth-child(8){width:38%;opacity:.14}
.card-meta{display:flex;align-items:center;justify-content:space-between;gap:8px}.version{font-size:15px;font-weight:650;letter-spacing:-.02em}.date{font-size:11px;color:var(--ak-vs-muted);font-variant-numeric:tabular-nums}.summary{margin:0;color:#514b58;font-size:12px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.author{margin-top:auto;color:var(--ak-vs-muted);font-size:11px}.author strong{color:var(--ak-vs-ink);font-weight:550}.verified{display:inline-block;margin-left:4px;color:#287353;font-size:10px}
.empty{padding:40px 16px;text-align:center;color:var(--ak-vs-muted);border:1px dashed var(--ak-vs-line);border-radius:14px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}
@media(max-width:620px){.veil{display:block;padding:0;backdrop-filter:blur(7px)}.shelf{position:absolute;inset:auto 0 0;max-height:88vh;max-height:88svh;padding:20px 16px calc(20px + env(safe-area-inset-bottom));border-radius:22px 22px 0 0;animation:ak-vs-mobile .42s cubic-bezier(.2,.8,.2,1) both}.versions{grid-template-columns:1fr;gap:10px}.card{min-height:0;display:grid;grid-template-columns:100px 1fr;gap:8px 12px;align-items:center}.mini{grid-row:span 3;height:84px}.card-meta{align-self:end}.summary{grid-column:2}.author{grid-column:2;align-self:start}.top{margin-bottom:14px}.close{padding:7px 10px}}
@keyframes ak-vs-mobile{from{opacity:0;transform:translateY(28px)}to{opacity:1;transform:translateY(0)}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important;transition-duration:.01ms!important}}
`;

const identity = (entry: VersionShelfEntry) => `${entry.id}:${entry.version}:${entry.createdAt}`;

function validateEntries(entries: readonly VersionShelfEntry[], currentVersion: number): VersionShelfEntry[] {
  const seen = new Set<string>();
  return entries.filter(entry => {
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || !Number.isSafeInteger(entry.version) || entry.version < 1 || entry.version >= currentVersion || typeof entry.createdAt !== 'string') return false;
    const key = identity(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(entry => {
    // Host-supplied display fields are text only; a malformed one is dropped rather than breaking the whole shelf.
    const { author, summary, ...rest } = entry;
    const authorOk = author === undefined || (!!author && typeof author.name === 'string' && typeof author.confirmed === 'boolean');
    if (authorOk && (summary === undefined || typeof summary === 'string')) return entry;
    const safe: VersionShelfEntry = { ...rest };
    if (typeof summary === 'string') safe.summary = summary;
    if (author && typeof author.name === 'string' && typeof author.confirmed === 'boolean') safe.author = author;
    return safe;
  }).sort((a, b) => b.version - a.version);
}

/** Mounts accessible, dependency-free version history chrome in a scoped shadow root. */
export function mountVersionShelf(options: VersionShelfOptions): VersionShelfController {
  if (!Number.isSafeInteger(options.currentVersion) || options.currentVersion < 1) throw new Error('A current artifact version is required');
  const doc = options.frame.ownerDocument;
  const win = doc.defaultView as Window & typeof globalThis;
  if (!win) throw new Error('The frame must belong to a live document');
  const root = doc.createElement('div');
  root.dataset.artifactkitVersionShelf = '';
  const shadow = root.attachShadow({ mode: 'open' });
  if (options.styleHref) {
    const link = doc.createElement('link'); link.rel = 'stylesheet'; link.href = options.styleHref;
    if (options.styleNonce) link.nonce = options.styleNonce;
    shadow.append(link);
  } else if (options.styles !== false) {
    const style = doc.createElement('style');
    if (options.styleNonce) style.nonce = options.styleNonce;
    style.textContent = VERSION_SHELF_CSS; shadow.append(style);
  }
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
    const element = doc.createElement(tag); element.textContent = text; element.className = className; return element;
  };
  const button = (text: string, className: string, action: () => void) => {
    const element = make('button', text, className); element.type = 'button'; element.addEventListener('click', action); return element;
  };
  let entries = validateEntries(options.versions, options.currentVersion);
  let open = false, destroyed = false;
  let restoreTarget: HTMLElement | null = null;
  type FrameState = {
    transform: string;
    transition: string;
    opacity: string;
    filter: string;
    transformOrigin: string;
    inert: boolean;
    inertAttribute: boolean;
    ariaHidden: string | null;
  };
  let frameState: FrameState | null = null;
  // The transition the shelf itself wrote while closing; only that value is ours to clear later.
  let closingTransition: string | null = null;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  const live = make('span', '', 'sr-only'); live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
  const trigger = button('Version history', 'trigger', () => show());
  trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
  trigger.hidden = options.trigger === false;
  const veil = make('div', '', 'veil'); veil.hidden = true;
  veil.addEventListener('click', event => { if (event.target === veil) hide(); });
  const shelf = make('section', '', 'shelf'); shelf.setAttribute('role', 'dialog'); shelf.setAttribute('aria-modal', 'true'); shelf.setAttribute('aria-labelledby', 'ak-vs-title');
  const top = make('header', '', 'top');
  const headingGroup = make('div'); headingGroup.append(make('p', 'DOCUMENT HISTORY', 'eyebrow'));
  const heading = make('h2', 'Earlier versions', 'heading'); heading.id = 'ak-vs-title'; headingGroup.append(heading);
  headingGroup.append(make('p', `Choose a version to inspect · current is v${options.currentVersion}`, 'subheading'));
  const closeButton = button('Close', 'close', () => hide()); closeButton.setAttribute('aria-label', 'Close version history');
  top.append(headingGroup, closeButton);
  const list = make('div', '', 'versions'); list.setAttribute('aria-label', 'Earlier document versions');
  shelf.append(top, list); veil.append(shelf);
  shadow.append(trigger, veil, live);
  (options.container ?? doc.body).append(root);

  function render() {
    list.replaceChildren();
    if (!entries.length) { list.append(make('p', 'No earlier versions are available.', 'empty')); return; }
    entries.forEach((entry, index) => {
      const card = button('', 'card', () => {
        options.onSelect(entry);
        live.textContent = `Selected version ${entry.version} for inspection.`;
        hide();
      });
      card.style.setProperty('--index', String(Math.min(index, 6)));
      card.setAttribute('aria-label', `Inspect version ${entry.version}, ${formatDate(entry.createdAt)}${entry.author?.confirmed ? `, by ${entry.author.name}` : ''}`);
      const mini = make('span', '', 'mini'); mini.setAttribute('aria-hidden', 'true');
      const color = entry.miniature?.accent;
      if (typeof color === 'string' && /^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(color)) mini.style.setProperty('--mini-accent', color);
      const blocks = Number.isInteger(entry.miniature?.blocks) ? Math.max(2, Math.min(8, entry.miniature!.blocks!)) : 5;
      for (let i = 0; i < blocks; i++) mini.append(make('span', '', 'mini-bar'));
      const meta = make('span', '', 'card-meta');
      meta.append(make('span', `Version ${entry.version}`, 'version'));
      const time = make('time', formatDate(entry.createdAt), 'date'); time.dateTime = entry.createdAt; meta.append(time);
      const summary = make('span', entry.summary ?? 'Open this saved version to review its contents.', 'summary');
      if (entry.author?.confirmed && entry.author.name.trim()) {
        const author = make('span', '', 'author');
        author.append(doc.createTextNode('By '), make('strong', entry.author.name));
        author.append(make('span', '✓ verified', 'verified'));
        card.append(mini, meta, summary, author);
      } else card.append(mini, meta, summary);
      list.append(card);
    });
  }
  function formatDate(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  }
  function deepActiveElement(): HTMLElement | null {
    let active: Element | null = doc.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active instanceof win.HTMLElement ? active : null;
  }
  function onKey(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === 'Escape') {
      // This shelf can live inside a native host dialog; consume Escape before it reaches that dialog.
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); hide(); return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(shelf.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])'));
    if (!focusable.length) { event.preventDefault(); shelf.focus(); return; }
    const first = focusable[0]!, last = focusable[focusable.length - 1]!;
    const active = shadow.activeElement ?? doc.activeElement;
    if (event.shiftKey && (active === first || active === root)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || active === root)) { event.preventDefault(); first.focus(); }
  }
  /** Hand inert and aria-hidden back, once, and only where the shelf's own value is still in place. */
  function restoreAccessibility(original: FrameState) {
    const frame = options.frame;
    // Another component (for example a modal comments panel) may own these by now. Leave its changes alone.
    if (frame.inert === true) frame.inert = original.inert;
    if (frame.getAttribute('inert') === '') {
      if (original.inertAttribute) frame.setAttribute('inert', ''); else frame.removeAttribute('inert');
    }
    if (frame.getAttribute('aria-hidden') === 'true') {
      if (original.ariaHidden === null) frame.removeAttribute('aria-hidden'); else frame.setAttribute('aria-hidden', original.ariaHidden);
    }
  }
  /** Clear the close animation. Never touches inert or aria-hidden, which are restored at close time. */
  function finishClose() {
    if (restoreTimer !== undefined) { clearTimeout(restoreTimer); restoreTimer = undefined; }
    const original = frameState;
    if (original && closingTransition !== null && options.frame.style.transition === closingTransition) options.frame.style.transition = original.transition;
    closingTransition = null;
    frameState = null;
  }
  function restoreStyles(original: FrameState) {
    const style = options.frame.style;
    style.transform = original.transform; style.opacity = original.opacity; style.filter = original.filter; style.transformOrigin = original.transformOrigin;
  }
  function show() {
    if (destroyed || open) return;
    // A second open during the close animation starts from the last host-owned baseline.
    if (restoreTimer !== undefined) finishClose();
    const style = options.frame.style;
    frameState = {
      transform: style.transform, transition: style.transition, opacity: style.opacity,
      filter: style.filter, transformOrigin: style.transformOrigin, inert: Boolean(options.frame.inert),
      inertAttribute: options.frame.hasAttribute('inert'), ariaHidden: options.frame.getAttribute('aria-hidden'),
    };
    open = true; restoreTarget = deepActiveElement();
    render(); veil.hidden = false; trigger.setAttribute('aria-expanded', 'true');
    options.frame.style.transition = win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'none' : 'transform .44s cubic-bezier(.2,.8,.2,1), opacity .36s ease, filter .36s ease';
    options.frame.style.transformOrigin = 'top center';
    options.frame.style.transform = 'translateY(13vh) scale(.88)'; options.frame.style.opacity = '.35'; options.frame.style.filter = 'blur(1px)';
    options.frame.inert = true; options.frame.setAttribute('inert', ''); options.frame.setAttribute('aria-hidden', 'true');
    doc.addEventListener('keydown', onKey, true);
    closeButton.focus();
  }
  function hide() {
    if (!open) return;
    open = false; veil.hidden = true; trigger.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('keydown', onKey, true);
    const reduceMotion = win.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    const original = frameState!;
    restoreAccessibility(original);
    restoreStyles(original);
    if (reduceMotion) { options.frame.style.transition = original.transition; frameState = null; }
    else {
      options.frame.style.transition = 'transform .44s cubic-bezier(.2,.8,.2,1), opacity .36s ease, filter .36s ease';
      closingTransition = options.frame.style.transition; // read back: the engine normalises the value
      restoreTimer = setTimeout(finishClose, 460);
    }
    const target = restoreTarget?.isConnected ? restoreTarget : options.trigger !== false ? trigger : null;
    target?.focus();
    restoreTarget = null;
  }
  render();
  return {
    open: show,
    close: hide,
    updateVersions(next) {
      const selected = entries[Array.from(list.children).findIndex(el => el === shadow.activeElement)];
      entries = validateEntries(next, options.currentVersion);
      render();
      if (open && selected) {
        const index = entries.findIndex(entry => identity(entry) === identity(selected));
        (list.querySelectorAll('button')[index] ?? closeButton).focus();
      }
    },
    destroy() {
      if (destroyed) return;
      hide(); destroyed = true; doc.removeEventListener('keydown', onKey, true);
      if (frameState) finishClose();
      root.remove();
    },
  };
}
