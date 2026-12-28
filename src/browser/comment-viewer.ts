import { bindAnchor } from '../domain/anchor/binding.ts';
import { readOrigin, type CommentOrigin } from '../domain/comment/origin.ts';
import type { ThreadView } from '../application/comments.ts';
import { createCommentHost } from './comment-host.ts';
import type { AnchorRect, CommentAnchor } from './comment-protocol.ts';
import { CommentRequestError, type CommentClient } from './comment-client.ts';
import { suggestionCard, type CommentSuggestionOptions, type PreviewState } from './comment-suggestions.ts';
import { suggestionOf } from '../domain/comment/suggestion.ts';
import { COMMENT_VIEWER_CSS } from './comment-styles.ts';
import { placeCard as placeCardBox, type Box } from './comment-placement.ts';
import { mountViewerControls, type ViewerControlActions } from './viewer-controls.ts';

export const COMMENT_EXPERIENCES = {
  document: { title: 'Discussion', selection: true },
  mockup: { title: 'Feedback', selection: true },
  presentation: { title: 'Questions', selection: false },
  'sales-room': { title: 'Questions', selection: true },
} as const;
/** Options for margin widgets: small markers beside each block that has comments. Opt-in with `widgets`. */
export interface CommentWidgetOptions {
  /** Margin the markers sit toward. Default 'right'. */
  side?: 'right' | 'left';
  /** Whether widgets are visible when mounted. Default true. Change later with show(), hide() or toggle(). */
  shown?: boolean;
}
/** What `onChange` reports: whether the comments layer is shown, and how many threads are open. */
export interface CommentViewerState { shown: boolean; openCount: number }
export interface CommentViewerOptions {
  frame: HTMLIFrameElement;
  version: number;
  client: CommentClient;
  canComment: boolean;
  canResolve?: (thread: ThreadView['thread']) => boolean;
  experience?: keyof typeof COMMENT_EXPERIENCES;
  title?: string;
  selection?: boolean;
  container?: HTMLElement;
  /** Host nonce for strict style CSPs. Or set styles:false and supply your own shadow stylesheet. */
  styleNonce?: string;
  styles?: boolean;
  /** Host-owned actions added to the floating viewer menu. The comments action is managed here. */
  viewerActions?: Omit<ViewerControlActions, 'comments'>;
  /**
   * Show a compact marker beside each block that has a thread, a page card for document threads, and a
   * "Not on this version" card for threads whose block is gone. The Discussion panel stays available.
   * Off unless set. Under 700px wide the panel is the only surface (a bottom sheet).
   */
  widgets?: boolean | CommentWidgetOptions;
  /**
   * Suggested edits (ADR 0016). A suggestion in a thread is always shown, as text; this adds the actions, and only when
   * the client has `suggestions` too. Off unless set.
   */
  suggestions?: CommentSuggestionOptions;
  /** Called when `shown` or the open-thread count changes, so a host can drive its own header button. */
  onChange?: (state: CommentViewerState) => void;
}
const WIDGET_SIZE = 28, WIDGET_GAP = 4, WIDGET_MARGIN = 6;
/** Imperative, framework-independent chrome. Call destroy before replacing the artifact/version. */
export function mountCommentViewer(options: CommentViewerOptions) {
  if (!Number.isSafeInteger(options.version) || options.version < 1) throw new Error('A displayed artifact version is required');
  const doc = options.frame.ownerDocument;
  const win = doc.defaultView!;
  const preset = COMMENT_EXPERIENCES[options.experience ?? 'document'];
  const root = doc.createElement('div');
  root.dataset.artifactkitComments = '';
  const shadow = root.attachShadow({ mode: 'open' });
  if (options.styles !== false) {
    const style = doc.createElement('style');
    if (options.styleNonce) style.nonce = options.styleNonce;
    style.textContent = COMMENT_VIEWER_CSS; shadow.append(style);
  }
  const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
    const el = doc.createElement(tag); el.textContent = text; el.className = className; return el;
  };
  const button = (text: string, action: () => void, className = '') => {
    const el = element('button', text, className); el.type = 'button'; el.addEventListener('click', action); return el;
  };
  const icon = (path: string) => {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const shape = doc.createElementNS(svg.namespaceURI, 'path'); shape.setAttribute('d', path); svg.append(shape); return svg;
  };
  let alive = true, opened = false, picking = false, busy = false, loading = true, error = '';
  let canComment = options.canComment, anchors: readonly CommentAnchor[] = [], threads: readonly ThreadView[] = [];
  let target: CommentAnchor | null = null, targetRect: AnchorRect | null = null, replyId: string | null = null, generation = 0, anchorSignature = '';
  const drafts = new Map<string, string>();
  const suggesting = options.suggestions && options.client.suggestions ? { ...options.suggestions, client: options.client.suggestions } : null;
  /** What accepting each suggestion would do now. Dropped on every refresh, because the page may have moved. */
  const previews = new Map<string, Exclude<PreviewState, undefined>>();
  let rejecting: string | null = null;
  let rects: ReadonlyMap<string, AnchorRect> = new Map();
  let anchorsReady = false, resetting = false;
  const wasInert = options.frame.inert;
  const widgetOptions = options.widgets === true ? {} : options.widgets || null;
  const widgetsOn = widgetOptions !== null;
  const side = widgetOptions?.side === 'left' ? 'left' : 'right';
  let shown = widgetsOn && widgetOptions.shown !== false;
  // With widgets on, the panel becomes a bottom sheet at the same width the markers give way.
  const mobile = win.matchMedia?.(widgetsOn ? '(max-width: 700px)' : '(max-width: 600px)');
  if (widgetsOn) root.dataset.widgets = '';
  const key = () => replyId ? `reply:${replyId}` : target?.id ?? 'document';
  const badge = element('span', '', 'badge');
  const trigger = button('', () => { if (picking) cancelSelection(); else setOpen(!opened); }, 'trigger icon');
  trigger.setAttribute('part', 'trigger'); trigger.setAttribute('aria-label', 'Comments'); trigger.setAttribute('aria-expanded', 'false');
  trigger.append(icon('M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-3 2V11.5A8.5 8.5 0 0 1 9.5 3h3a8.5 8.5 0 0 1 8.5 8.5Z'), badge);
  const usePill = options.viewerActions !== undefined;
  let controls: ReturnType<typeof mountViewerControls> | undefined;
  const panel = element('aside', '', 'panel'); panel.hidden = true; panel.setAttribute('part', 'panel'); panel.setAttribute('aria-label', options.title ?? preset.title);
  const header = element('div', '', 'header'); const title = element('h2', options.title ?? preset.title);
  const close = button('', () => setOpen(false), 'icon'); close.setAttribute('aria-label', 'Close comments'); close.append(icon('M6 6l12 12M18 6 6 18'));
  header.append(title, close);
  const tools = element('div', '', 'tools');
  const pageComment = button('Comment on page', () => { saveDraft(); target = null; replyId = null; renderComposer(); textarea.focus(); });
  pageComment.setAttribute('aria-keyshortcuts', 'm');
  pageComment.title = 'Comment on the whole page (m)';
  const pick = button('Select element', () => startSelection());
  pick.setAttribute('aria-keyshortcuts', 'c');
  pick.title = 'Select an element to comment on (c)';
  tools.append(pageComment);
  if (options.selection ?? preset.selection) tools.append(pick);
  const filterLabel = element('div', '', 'filter');
  const filterText = element('label', 'Show');
  const filter = element('select'); filter.id = `ak-filter-${crypto.randomUUID()}`; filterText.htmlFor = filter.id; filterLabel.append(filterText);
  for (const [value, label] of [['open','Open threads'],['all','All threads'],['resolved','Resolved']]) { const option = element('option', label); option.value = value!; filter.append(option); }
  filter.addEventListener('change', renderThreads); filterLabel.append(filter);
  const refreshButton = button('Refresh', () => { void refresh(); }); filterLabel.append(refreshButton);
  const errorBox = element('p', '', 'error'); errorBox.setAttribute('role', 'alert'); errorBox.hidden = true;
  const stream = element('div', '', 'stream'); stream.setAttribute('part', 'stream'); stream.setAttribute('aria-label', 'Comment threads');
  const form = element('form', '', 'composer'); form.setAttribute('part', 'composer');
  const targetBox = element('div', '', 'target');
  const label = element('label', 'Add a comment'); const inputId = `ak-comment-${crypto.randomUUID()}`; label.htmlFor = inputId;
  const textarea = element('textarea'); textarea.id = inputId; textarea.maxLength = 4000; textarea.setAttribute('part', 'input');
  textarea.addEventListener('input', () => { saveDraft(); submit.disabled = busy || !textarea.value.trim(); });
  const submit = element('button', 'Post comment', 'submit'); submit.type = 'submit'; submit.setAttribute('part', 'submit');
  form.append(targetBox, label, textarea, submit);
  const readOnly = element('p', 'You have read-only access. Sign in with comment access to join the discussion.', 'hint');
  const live = element('p', '', 'sr-only'); live.setAttribute('role', 'status'); live.setAttribute('aria-live', 'polite');
  // Shortcuts, stated where a reader will see them. c selects an element, m comments on the page.
  const shortcuts = element('p', '', 'hint shortcuts');
  shortcuts.append(element('kbd', 'c'), element('span', 'select element'), element('kbd', 'm'), element('span', 'comment on page'), element('kbd', 'Esc'), element('span', 'close'));
  // Inline composer: a thin, mostly-textarea card anchored to the picked element. The card in the
  // corner is for reading threads; starting one should happen where the reader is looking.
  const inline = element('form', '', 'pop'); inline.hidden = true; inline.setAttribute('part', 'inline-composer');
  const inlineTarget = element('p', '', 'pop-target');
  const inlineInput = element('textarea'); inlineInput.maxLength = 4000; inlineInput.rows = 3;
  inlineInput.setAttribute('aria-label', 'Comment on the selected element');
  const inlineRow = element('div', '', 'pop-row');
  const inlinePost = element('button', 'Post', 'submit'); inlinePost.type = 'submit';
  const inlineCancel = button('Cancel', () => closeInline());
  const inlineSuggest = button('Suggest edit', () => { if (target) void openSuggest(target, targetRect); });
  inlineRow.append(inlineCancel, ...(suggesting?.propose ? [inlineSuggest] : []), inlinePost);
  const inlineError = element('p', '', 'error'); inlineError.hidden = true;
  inline.append(inlineTarget, inlineInput, inlineError, inlineRow);
  // "This block should say …": the block's own words, ready to rewrite, and why.
  const suggest = element('form', '', 'pop'); suggest.hidden = true; suggest.setAttribute('part', 'suggest-composer');
  suggest.setAttribute('aria-label', 'Suggest an edit');
  const suggestTarget = element('p', '', 'pop-target');
  const suggestText = element('textarea', '', 'sg-text'); suggestText.rows = 4; suggestText.setAttribute('aria-label', 'New text for this element');
  const suggestWhy = element('textarea', '', 'sg-why'); suggestWhy.rows = 1; suggestWhy.maxLength = 4000;
  suggestWhy.setAttribute('aria-label', 'Why? Optional'); suggestWhy.placeholder = 'Why? (optional)';
  const suggestError = element('p', '', 'error'); suggestError.hidden = true; suggestError.setAttribute('role', 'alert');
  const suggestSend = element('button', 'Suggest', 'submit'); suggestSend.type = 'submit';
  const suggestRow = element('div', '', 'pop-row'); suggestRow.append(button('Cancel', () => closeSuggest()), suggestSend);
  suggest.append(suggestTarget, suggestText, suggestWhy, suggestError, suggestRow);
  let suggestFor: { anchor: CommentAnchor; original: string } | null = null;
  panel.append(header, tools, filterLabel, errorBox, stream, form, shortcuts, readOnly);
  const layer = element('div', '', 'widget-layer'); layer.setAttribute('part', 'widget-layer'); layer.hidden = true;
  shadow.append(...(widgetsOn ? [layer] : []), panel, inline, ...(suggesting?.propose ? [suggest] : []), live);
  if (usePill) {
    controls = mountViewerControls({
      container: shadow, label: 'View',
      ...(options.styleNonce !== undefined ? { styleNonce: options.styleNonce } : {}),
      ...(options.styles !== undefined ? { styles: options.styles } : {}),
      actions: { ...options.viewerActions, comments: { label: 'Comments', onClick: () => { if (picking) cancelSelection(); else setOpen(true); } } },
    });
  } else shadow.append(trigger);
  (options.container ?? doc.body).append(root);
  const host = createCommentHost({
    frame: () => options.frame.contentWindow,
    onAnchors(next) {
      const signature = JSON.stringify(next), wasReady = anchorsReady;
      anchors = next;
      // The host also calls this with [] when it resets for a new document; only a message from the picker counts.
      if (!resetting) anchorsReady = true;
      if (signature !== anchorSignature || wasReady !== anchorsReady) { anchorSignature = signature; renderThreads(); renderComposer(); }
    },
    onRects(next) { rects = next; placeWidgets(); },
    onSelect(anchor, rect) {
      saveDraft(); target = anchor; targetRect = rect ?? null; replyId = null; picking = false;
      if (controls) { controls.setLauncherAction(undefined); controls.setLabel('View'); }
      else { trigger.setAttribute('aria-pressed', 'false'); trigger.setAttribute('aria-label', 'Comments'); }
      renderThreads();
      live.textContent = `Selected ${anchor.kind}: ${anchor.text}`;
      if (targetRect && canComment) openInline(anchor, targetRect);
      else { setOpen(true); renderComposer(); textarea.focus(); }
    },
    onCancel() { picking = false; if (controls) { controls.setLauncherAction(undefined); controls.setLabel('View'); } else { trigger.setAttribute('aria-pressed', 'false'); trigger.setAttribute('aria-label', 'Comments'); } setOpen(true); renderThreads(); pick.focus(); },
  });
  function saveDraft() { drafts.set(key(), textarea.value); }
  function renderComposer() {
    targetBox.replaceChildren();
    if (target || replyId) {
      const text = element('span', replyId ? 'Replying to thread' : `On ${target!.kind}: ${target!.text}`);
      const clear = button('Clear', () => { saveDraft(); target = null; replyId = null; renderComposer(); });
      const chosen = target;
      targetBox.append(text, ...(suggesting?.propose && chosen ? [button('Suggest edit', () => { void openSuggest(chosen, targetRect); })] : []), clear);
    }
    label.textContent = replyId ? 'Reply to thread' : 'Add a comment';
    const nextDraft = drafts.get(key()) ?? '';
    if (textarea.value !== nextDraft) textarea.value = nextDraft; submit.textContent = busy ? 'Posting…' : replyId ? 'Post reply' : 'Post comment';
    form.hidden = !canComment; readOnly.hidden = canComment; tools.hidden = !canComment;
    textarea.disabled = busy; submit.disabled = busy || !textarea.value.trim(); pageComment.disabled = busy; pick.disabled = busy || anchors.length === 0;
    pick.title = anchors.length ? 'Choose an element inside the artifact' : 'Element selection is unavailable until the host-installed picker connects';
  }
  function setOpen(value: boolean) {
    if (!alive) return;
    opened = value; panel.hidden = !value;
    if (controls) controls.setVisible(!value);
    else { trigger.hidden = value; trigger.setAttribute('aria-expanded', String(value)); }
    syncModal();
    if (value) { close.focus(); if (loading) void refresh(); else if (suggesting) renderThreads(); }
    else if (controls) controls.focus();
    else trigger.focus();
    emitChange();
  }
  function syncModal() {
    const modal = opened && mobile?.matches === true;
    panel.setAttribute('role', modal ? 'dialog' : 'complementary');
    if (modal) panel.setAttribute('aria-modal', 'true'); else panel.removeAttribute('aria-modal');
    options.frame.inert = wasInert || modal;
  }
  function cancelSelection() { host.setMode(false); picking = false; if (controls) { controls.setLauncherAction(undefined); controls.setLabel('View'); } else { trigger.setAttribute('aria-pressed', 'false'); trigger.setAttribute('aria-label', 'Comments'); } setOpen(true); renderThreads(); }
  function startSelection() {
    if (!canComment || !(options.selection ?? preset.selection) || busy || anchors.length === 0) return;
    saveDraft(); picking = true; setOpen(false);
    if (controls) { controls.setLabel('Cancel selection'); controls.setLauncherAction(cancelSelection); }
    else { trigger.setAttribute('aria-pressed', 'true'); trigger.setAttribute('aria-label', 'Cancel element selection'); }
    host.setMode(true);
    live.textContent = 'Select an element inside the artifact. Escape cancels.';
  }
  function placeInline(rect: AnchorRect, inline: HTMLElement) {
    const box = options.frame.getBoundingClientRect();
    const width = Math.min(340, win.innerWidth - 24);
    inline.style.width = `${width}px`;
    inline.hidden = false; inline.style.visibility = 'hidden';
    const height = inline.offsetHeight || 160;
    const below = box.top + rect.y + rect.height + 8;
    const top = below + height > win.innerHeight - 12 ? Math.max(12, box.top + rect.y - height - 8) : below;
    const left = Math.min(Math.max(12, box.left + rect.x), win.innerWidth - width - 12);
    inline.style.left = `${left}px`; inline.style.top = `${top}px`; inline.style.visibility = '';
  }
  function openInline(anchor: CommentAnchor, rect: AnchorRect) {
    target = anchor; targetRect = rect; replyId = null;
    const draft = drafts.get(`inline:${anchor.id}`) ?? '';
    inlineInput.value = draft; inlineError.hidden = true;
    inlineTarget.textContent = `On ${anchor.kind}: ${anchor.text}`;
    inlinePost.disabled = !draft.trim();
    setOpen(false);
    placeInline(rect, inline);
    inlineInput.focus();
  }
  function closeInline() {
    if (inline.hidden) return;
    drafts.set(`inline:${target?.id ?? 'document'}`, inlineInput.value);
    inline.hidden = true;
  }
  async function openSuggest(anchor: CommentAnchor, rect: AnchorRect | null) {
    if (!suggesting?.propose || !canComment || busy) return;
    closeInline(); setOpen(false);
    suggestFor = null; suggestText.value = ''; suggestText.disabled = true; suggestSend.disabled = true; suggestError.hidden = true;
    suggestTarget.textContent = `Suggest an edit to ${anchor.kind}: ${anchor.text}`;
    placeInline(rect ?? { x: 12, y: 12, width: 0, height: 0 }, suggest);
    suggestWhy.value = drafts.get(`suggest-why:${anchor.id}`) ?? '';
    const mine = suggestFor = { anchor, original: '' };
    try {
      const block = await suggesting.client.block({ version: options.version, anchorId: anchor.id });
      if (!alive || suggestFor !== mine) return;
      if (!block.editable) throw new Error(block.reason ?? 'This element cannot be edited as text.');
      mine.original = block.text;
      suggestText.value = drafts.get(`suggest:${anchor.id}`) ?? block.text;
      suggestText.disabled = false; syncSuggest(); suggestText.focus();
    } catch (e) {
      if (!alive || suggestFor !== mine) return;
      suggestError.textContent = e instanceof Error ? e.message : 'Could not read this element.'; suggestError.hidden = false;
      suggest.querySelector('button')?.focus();
    }
  }
  function syncSuggest() {
    const text = suggestText.value.trim();
    suggestSend.disabled = busy || suggestText.disabled || !text || text === suggestFor?.original;
  }
  function closeSuggest() {
    if (suggest.hidden) return;
    suggestFor = null; suggest.hidden = true;
    if (controls) controls.focus(); else trigger.focus();
  }
  suggest.addEventListener('input', () => {
    if (!suggestFor) return;
    // Unchanged text is not a draft, so opening and closing the form does not make the host warn about unsaved work.
    const { anchor, original } = suggestFor;
    if (suggestText.value === original) drafts.delete(`suggest:${anchor.id}`); else drafts.set(`suggest:${anchor.id}`, suggestText.value);
    drafts.set(`suggest-why:${anchor.id}`, suggestWhy.value);
    syncSuggest();
  });
  suggest.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSuggest(); }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); suggest.requestSubmit(); }
  });
  suggest.addEventListener('submit', event => {
    event.preventDefault(); syncSuggest();
    if (!suggesting || !suggestFor || suggestSend.disabled || !canComment) return;
    const { anchor } = suggestFor;
    busy = true; syncSuggest(); suggestError.hidden = true;
    void suggesting.client.propose({ version: options.version, anchorId: anchor.id, text: suggestText.value.trim(), body: suggestWhy.value.trim() || 'Suggested edit' })
      .then(async () => {
        drafts.delete(`suggest:${anchor.id}`); drafts.delete(`suggest-why:${anchor.id}`); suggest.hidden = true; suggestFor = null; target = null;
        busy = false; await refresh(); if (!alive) return;
        renderComposer(); setOpen(true); live.textContent = 'Suggestion sent. The page changes only if somebody accepts it.';
      })
      .catch((e: unknown) => { suggestError.textContent = e instanceof Error ? e.message : 'Could not send. Your draft is kept.'; suggestError.hidden = false; })
      .finally(() => { if (alive) { busy = false; syncSuggest(); } });
  });
  /** Work out the diff against the current page, once per refresh and only while somebody can see it. */
  function previewOf(id: string): PreviewState {
    if (!suggesting) return undefined;
    const known = previews.get(id);
    if (known || !(opened || (widgetsOn && shown))) return known;
    previews.set(id, 'loading');
    const asked = generation;
    const settle = (value: Exclude<PreviewState, undefined>) => { if (alive && asked === generation) { previews.set(id, value); renderThreads(); } };
    suggesting.client.preview(id).then(settle, () => settle('failed'));
    return 'loading';
  }
  function cardFor(comment: ThreadView['thread']['comments'][number]): HTMLElement | null {
    const suggestion = suggestionOf(comment);
    if (!suggestion) return null;
    const own = suggesting?.isOwn?.(comment) === true;
    return suggestionCard({ element, button }, comment, {
      preview: suggestion.status === 'pending' || suggestion.status === 'stale' ? previewOf(suggestion.id) : undefined, busy,
      may: { decide: suggesting?.decide === true && !own, withdraw: suggesting !== null && own },
      rejecting: rejecting === suggestion.id ? drafts.get(`reject:${suggestion.id}`) ?? '' : null,
    }, {
      accept: ({ id }, version) => { void decide(() => suggesting!.client.accept(id, version), 'Suggestion accepted. The page has a new version.', suggesting?.onAccepted); },
      startReject: ({ id }) => {
        rejecting = id; renderThreads();
        const fields = Array.from(shadow.querySelectorAll('textarea')).filter(el => el.dataset.thread === `reject:${id}`);
        (fields.find(el => !el.closest('[hidden]')) ?? fields[0])?.focus();
      },
      draftReason: ({ id }, reason) => { drafts.set(`reject:${id}`, reason); },
      cancelReject: () => { if (rejecting) drafts.delete(`reject:${rejecting}`); rejecting = null; renderThreads(); },
      reject: ({ id }) => {
        const reason = drafts.get(`reject:${id}`)?.trim() || null;
        void decide(() => suggesting!.client.reject(id, reason), 'Suggestion rejected.', () => { drafts.delete(`reject:${id}`); rejecting = null; });
      },
      withdraw: ({ id }) => { void decide(() => suggesting!.client.withdraw(id), 'Suggestion withdrawn.'); },
    });
  }
  /** Like `mutate`, but it looks again after a refusal too: "the page changed" is only useful with the new diff beside it. */
  async function decide(task: () => Promise<unknown>, done: string, after?: () => void) {
    if (busy || !alive) return;
    busy = true; error = ''; renderComposer(); renderThreads();
    let problem = '';
    try { await task(); if (alive) after?.(); }
    catch (e) { problem = e instanceof Error ? e.message : 'Could not save the decision. Try again.'; }
    if (!alive) return;
    await refresh();
    if (!alive) return;
    busy = false; if (problem) error = problem; else live.textContent = done;
    renderComposer(); renderThreads();
    if (opened && !shadow.activeElement) close.focus(); // the button that was pressed is gone
  }
  // Agent badge (ADR 0010). The origin is declared by the agent, not verified; the card says so. Every field is set
  // as text content, never as markup, and a card closes on Escape, blur, an outside press, or leaving with the pointer.
  let closeOrigin: (() => void) | null = null;
  function dismissOrigin(): boolean { const close = closeOrigin; if (!close) return false; close(); return true; }
  function originBadge(origin: CommentOrigin): HTMLElement {
    const wrap = element('span', '', 'byline-origin');
    const badgeButton = element('button', 'Agent', 'agent-badge'); badgeButton.type = 'button';
    badgeButton.setAttribute('part', 'agent-badge');
    const cardId = `ak-origin-${crypto.randomUUID()}`, titleId = `${cardId}-title`;
    badgeButton.setAttribute('aria-describedby', cardId); badgeButton.setAttribute('aria-expanded', 'false');
    badgeButton.setAttribute('aria-haspopup', 'true');
    const card = element('div', '', 'origin-card'); card.id = cardId; card.hidden = true; card.setAttribute('role', 'tooltip');
    card.setAttribute('part', 'origin-card'); card.setAttribute('aria-labelledby', titleId);
    const cardTitle = element('div', 'Reported by the agent', 'origin-title'); cardTitle.id = titleId;
    const list = element('dl', '', 'origin-fields');
    for (const [name, value] of [['Agent', origin.agent], ['Client', origin.client], ['Session', origin.session], ['Context', origin.context]] as const) {
      if (value === undefined) continue;
      list.append(element('dt', name), element('dd', value));
    }
    card.append(cardTitle, list, element('div', 'Declared by the agent, not verified.', 'origin-note'));
    wrap.append(badgeButton, card);
    let hovering = false, focused = false, pinned = false;
    const shown = () => !card.hidden;
    const place = () => {
      const box = badgeButton.getBoundingClientRect();
      const width = Math.min(260, win.innerWidth - 24);
      card.style.width = `${width}px`; card.style.visibility = 'hidden'; card.hidden = false;
      const height = card.offsetHeight || 120;
      const below = box.bottom;
      card.style.top = `${below + height > win.innerHeight - 12 ? Math.max(12, box.top - height) : below}px`;
      card.style.left = `${Math.min(Math.max(12, box.left), win.innerWidth - width - 12)}px`; card.style.visibility = '';
    };
    const sync = () => {
      const want = hovering || focused || pinned;
      if (want === shown()) return;
      if (want) { if (closeOrigin !== close) dismissOrigin(); place(); closeOrigin = close; }
      else { card.hidden = true; if (closeOrigin === close) closeOrigin = null; }
      badgeButton.setAttribute('aria-expanded', String(want));
    };
    function close() { hovering = focused = pinned = false; sync(); }
    badgeButton.addEventListener('pointerenter', (event: PointerEvent) => { if (event.pointerType !== 'touch') { hovering = true; sync(); } });
    badgeButton.addEventListener('pointerleave', () => { hovering = false; sync(); });
    card.addEventListener('pointerenter', () => { hovering = true; sync(); });
    card.addEventListener('pointerleave', () => { hovering = false; sync(); });
    badgeButton.addEventListener('focus', () => { focused = true; sync(); });
    badgeButton.addEventListener('blur', () => { focused = false; pinned = false; sync(); });
    badgeButton.addEventListener('click', () => { pinned = !pinned; if (!pinned) { hovering = false; focused = false; } sync(); });
    return wrap;
  }
  /** Every field is text content. Shared by the panel and the margin widgets. */
  function commentNodes(thread: ThreadView['thread']): HTMLElement[] {
    const nodes: HTMLElement[] = [];
    for (const comment of thread.comments) {
      const byline = element('div', '', 'byline'); byline.append(element('strong', comment.authorName));
      const origin = readOrigin(comment.origin);
      if (origin) byline.append(originBadge(origin));
      const card = cardFor(comment);
      nodes.push(byline, element('p', comment.body), ...(card ? [card] : []));
    }
    return nodes;
  }
  function renderThreads() {
    if (!alive) return;
    dismissOrigin();
    // The only text field inside the stream is a reject reason; a live refresh must not take it from under the typist.
    const held = shadow.activeElement;
    const typing = held instanceof win.HTMLTextAreaElement && stream.contains(held) ? { thread: held.dataset.thread, start: held.selectionStart, end: held.selectionEnd } : null;
    stream.replaceChildren(); errorBox.textContent = error; errorBox.hidden = !error;
    badge.textContent = threads.filter(t => t.thread.status === 'open').length.toString();
    if (controls) controls.setActionLabel('comments', `Comments${badge.textContent ? ` (${badge.textContent})` : ''}`);
    else trigger.setAttribute('aria-label', picking ? 'Cancel element selection' : `Comments (${badge.textContent} open)`);
    const shown = threads.filter(row => filter.value === 'all' || row.thread.status === filter.value);
    if (loading) stream.append(element('p', 'Loading comments…', 'hint'));
    else if (!shown.length) stream.append(element('p', 'No threads here yet.', 'hint'));
    for (const row of shown) {
      const thread = row.thread, binding = bindAnchor(thread.anchor, anchors);
      const article = element('article', '', 'thread'); article.setAttribute('part', 'thread');
      article.append(element('span', `${thread.status === 'resolved' ? 'Resolved' : 'Open'} · Version ${thread.anchor.version}`, 'meta'));
      if (thread.anchor.anchorId) {
        const quote = button(thread.anchor.anchorText || 'Selected element', () => {
          if (binding.status === 'bound' || binding.status === 'rebound') host.focus(binding.anchorId);
        }, 'quote');
        quote.disabled = binding.status === 'orphaned'; article.append(quote);
        if (binding.status === 'orphaned') article.append(element('p', 'Element no longer found. Original comment kept.', 'meta'));
        else if (binding.status === 'rebound') article.append(element('p', 'Matched to an updated element.', 'meta'));
      }
      article.append(...commentNodes(thread));
      const actions = element('div', '', 'actions');
      if (canComment && thread.status === 'open') actions.append(button('Reply', () => { saveDraft(); replyId = thread.id; target = null; renderComposer(); textarea.focus(); }));
      if (canComment && options.canResolve?.(thread)) actions.append(button(thread.status === 'open' ? 'Resolve' : 'Reopen', () => {
        void mutate(() => options.client.setStatus(thread.id, thread.status === 'open' ? 'resolved' : 'open'));
      }));
      for (const control of Array.from(actions.querySelectorAll('button'))) control.disabled = busy;
      article.append(actions); stream.append(article);
    }
    if (typing) {
      const field = Array.from(stream.querySelectorAll('textarea')).find(el => el.dataset.thread === typing.thread);
      if (field && !field.disabled) { field.focus({ preventScroll: true }); field.setSelectionRange(typing.start, typing.end); }
    }
    renderWidgets(); emitChange();
  }

  // ---- Margin widgets (opt-in) -------------------------------------------------------------------------------
  // A marker per block that has threads, placed from rectangles the picker reports for the ids passed to host.track.
  // Markers, cards and every comment field live in this shadow root as text content; the frame only supplies numbers.
  interface WidgetItem {
    key: string; kind: 'block' | 'page' | 'orphan'; anchorId: string | null;
    wrap: HTMLElement; marker: HTMLButtonElement; card: HTMLElement; bridge: HTMLElement; x: number; y: number; block: Box | null;
  }
  let items: WidgetItem[] = [], placeFrame = 0, highlightId: string | null = null, lastState = '';
  const active = { key: '', hover: false, focus: false, pinned: false, suppressed: false };
  const narrow = () => mobile?.matches === true;
  const isActive = (key: string) => active.key === key && (active.pinned || (!active.suppressed && (active.hover || active.focus)));
  function engage(key: string) {
    if (active.key !== key) Object.assign(active, { key, hover: false, focus: false, pinned: false, suppressed: false });
  }
  function emitChange() {
    if (!options.onChange || !alive) return;
    const state = { shown: widgetsOn ? shown : opened, openCount: threads.filter(t => t.thread.status === 'open').length };
    const signature = `${state.shown}:${state.openCount}`;
    if (signature !== lastState) { lastState = signature; options.onChange(state); }
  }
  function frameBox() {
    const box = options.frame.getBoundingClientRect();
    return box.width > 0 && box.height > 0 ? box : { left: 0, top: 0, width: win.innerWidth, height: win.innerHeight };
  }
  function widgetThread(row: ThreadView): HTMLElement {
    const thread = row.thread;
    const article = element('article', '', 'wthread');
    article.append(element('span', `${thread.status === 'resolved' ? 'Resolved' : 'Open'} · Version ${thread.anchor.version}`, 'meta'));
    article.append(...commentNodes(thread));
    const actions = element('div', '', 'actions');
    if (canComment && options.canResolve?.(thread)) actions.append(button(thread.status === 'open' ? 'Resolve' : 'Reopen', () => {
      void mutate(() => options.client.setStatus(thread.id, thread.status === 'open' ? 'resolved' : 'open'));
    }));
    if (canComment && thread.status === 'open') {
      const replyKey = `widget:${thread.id}`;
      const reply = element('form', '', 'wreply');
      const input = element('textarea'); input.maxLength = 4000; input.rows = 2; input.value = drafts.get(replyKey) ?? ''; input.disabled = busy;
      input.setAttribute('aria-label', 'Reply to thread'); input.setAttribute('part', 'input'); input.dataset.thread = thread.id;
      const post = element('button', busy ? 'Posting…' : 'Reply', 'submit'); post.type = 'submit'; post.disabled = busy || !input.value.trim();
      input.addEventListener('input', () => { drafts.set(replyKey, input.value); post.disabled = busy || !input.value.trim(); });
      reply.addEventListener('submit', event => {
        event.preventDefault(); const body = input.value.trim(); if (!body || body.length > 4000) return;
        drafts.set(replyKey, input.value);
        void mutate(() => options.client.reply(thread.id, body), () => { drafts.delete(replyKey); });
      });
      input.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); reply.requestSubmit(); } });
      reply.append(input, post); article.append(actions, reply);
    } else article.append(actions);
    for (const control of Array.from(actions.querySelectorAll('button'))) control.disabled = busy;
    return article;
  }
  function buildWidget(kind: WidgetItem['kind'], key: string, anchorId: string | null, quote: string, rows: ThreadView[]): WidgetItem {
    const wrap = element('div', '', 'wg'); wrap.dataset.kind = kind;
    const count = rows.length, noun = count === 1 ? 'thread' : 'threads';
    const title = kind === 'page' ? 'Page comments' : kind === 'orphan' ? 'Not on this version' : quote || 'Selected element';
    const cardId = `ak-widget-${crypto.randomUUID()}`;
    const marker = element('button', '', 'marker'); marker.type = 'button'; marker.setAttribute('part', 'marker');
    marker.append(element('span', String(count)));
    const waiting = rows.reduce((sum, { thread }) => sum + thread.comments.filter(c => suggestionOf(c)?.status === 'pending').length, 0);
    if (waiting) marker.dataset.suggestions = String(waiting);
    marker.setAttribute('aria-expanded', 'false'); marker.setAttribute('aria-controls', cardId);
    marker.setAttribute('aria-label', kind === 'block' ? `${count} comment ${noun} on ${title}` : `${count} ${kind === 'page' ? 'page comment' : 'comment'} ${noun}${kind === 'orphan' ? ', not on this version' : ''}`);
    if (waiting) marker.setAttribute('aria-label', `${marker.getAttribute('aria-label')}, ${waiting} suggested ${waiting === 1 ? 'edit' : 'edits'} waiting`);
    const card = element('section', '', 'wcard'); card.id = cardId; card.hidden = true; card.tabIndex = -1; card.setAttribute('part', 'widget');
    card.setAttribute('aria-label', kind === 'block' ? `Comments on ${title}` : title);
    const head = element('div', '', 'wcard-head'); const heading = element('h3', title); heading.title = title; head.append(heading);
    const closeCard = button('', () => dismissWidget(), 'icon'); closeCard.setAttribute('aria-label', 'Close comments'); closeCard.append(icon('M6 6l12 12M18 6 6 18'));
    head.append(closeCard); card.append(head);
    const body = element('div', '', 'wcard-body'); body.setAttribute('part', 'widget-body');
    // A failed reply or status change must be visible where it was made, even with the panel closed.
    if (error) { const failure = element('p', error, 'error'); failure.setAttribute('role', 'alert'); failure.setAttribute('part', 'widget-error'); body.append(failure); }
    for (const row of rows) body.append(widgetThread(row));
    // The head and this footer stay put; only the threads between them scroll.
    const foot = element('div', '', 'wcard-foot'); foot.append(button('Open in discussion', () => { dismissWidget(false); setOpen(true); }, 'wlink'));
    card.append(body, foot);
    // Invisible strip that joins the marker to a card placed below or above its block, so a hover can cross the gap.
    const bridge = element('span', '', 'wbridge'); bridge.hidden = true; bridge.setAttribute('aria-hidden', 'true');
    wrap.append(marker, card, bridge);
    const item: WidgetItem = { key, kind, anchorId, wrap, marker, card, bridge, x: 0, y: 0, block: null };
    wrap.addEventListener('pointerenter', (event: PointerEvent) => { if (event.pointerType === 'touch') return; engage(key); active.hover = true; applyExpansion(); });
    // A dismissed card stays dismissed until both the pointer and focus have left, or the marker is pressed again.
    const settle = () => { if (!active.hover && !active.focus) active.suppressed = false; };
    wrap.addEventListener('pointerleave', () => { if (active.key !== key) return; active.hover = false; settle(); applyExpansion(); });
    wrap.addEventListener('focusin', () => { engage(key); active.focus = true; applyExpansion(); });
    wrap.addEventListener('focusout', (event: FocusEvent) => {
      if (event.relatedTarget instanceof win.Node && wrap.contains(event.relatedTarget)) return;
      if (active.key !== key) return;
      active.focus = false; active.pinned = false; settle(); applyExpansion();
    });
    marker.addEventListener('click', () => {
      engage(key); active.pinned = !active.pinned; active.suppressed = !active.pinned; applyExpansion();
      if (active.pinned) card.focus({ preventScroll: true });
    });
    return item;
  }
  function renderWidgets() {
    if (!widgetsOn || !alive) return;
    const focused = items.find(item => item.wrap.contains(shadow.activeElement));
    const focusKey = focused?.key, inCard = focused?.card.contains(shadow.activeElement) === true;
    const field = inCard && shadow.activeElement instanceof win.HTMLTextAreaElement ? shadow.activeElement : null;
    const typing = field ? { thread: field.dataset.thread, start: field.selectionStart, end: field.selectionEnd } : null;
    layer.replaceChildren(); items = [];
    if (!shown || narrow() || loading) { layer.hidden = true; host.track([]); setHighlight(null); return; }
    const page: ThreadView[] = [], orphans: ThreadView[] = [], blocks = new Map<string, ThreadView[]>();
    for (const row of threads.filter(t => filter.value === 'all' || t.thread.status === filter.value)) {
      const binding = bindAnchor(row.thread.anchor, anchors);
      // Until the picker has reported (an empty inventory counts), an anchored thread can be neither placed nor
      // judged gone: leave it to the panel.
      if (binding.status !== 'document' && !anchorsReady) continue;
      if (binding.status === 'document') page.push(row);
      else if (binding.status === 'orphaned') orphans.push(row);
      else blocks.set(binding.anchorId, [...(blocks.get(binding.anchorId) ?? []), row]);
    }
    if (page.length) items.push(buildWidget('page', 'page', null, '', page));
    if (orphans.length) items.push(buildWidget('orphan', 'orphan', null, '', orphans));
    for (const anchor of anchors) { const rows = blocks.get(anchor.id); if (rows) items.push(buildWidget('block', anchor.id, anchor.id, anchor.text, rows)); }
    layer.append(...items.map(item => item.wrap)); layer.hidden = !items.length;
    host.track(items.flatMap(item => item.anchorId ? [item.anchorId] : []));
    applyExpansion(); placeWidgets();
    const again = focusKey ? items.find(item => item.key === focusKey) : undefined;
    if (again && typing) {
      // Same thread, same caret: a refresh must not move what the reader is typing into another reply box.
      const next = Array.from(again.card.querySelectorAll('textarea')).find(el => el.dataset.thread === typing.thread);
      if (next && !next.disabled) { next.focus({ preventScroll: true }); try { next.setSelectionRange(typing.start ?? next.value.length, typing.end ?? next.value.length); } catch { /* not selectable */ } }
      else again.card.focus({ preventScroll: true });
    } else if (again) (inCard ? again.card : again.marker).focus({ preventScroll: true });
  }
  function setHighlight(id: string | null) { if (id !== highlightId) { highlightId = id; host.highlight(id); } }
  function applyExpansion() {
    let open: WidgetItem | undefined;
    for (const item of items) {
      const on = isActive(item.key); item.marker.setAttribute('aria-expanded', String(on));
      item.wrap.dataset.open = on ? 'true' : 'false';
      if (on) open = item;
      if (item.card.hidden === on) item.card.hidden = !on;
      if (!on) item.bridge.hidden = true;
    }
    if (open) placeCard(open);
    setHighlight(open?.anchorId ?? null);
  }
  /**
   * Open the card in the margin on the side away from its block, inside the viewer (the frame, within the window),
   * sized to its content up to the viewer height. Flips or moves below the block only when the margin has no room.
   */
  function placeCard(item: WidgetItem) {
    const frame = frameBox(), pad = 8;
    const bounds: Box = {
      left: Math.max(frame.left, 0) + pad, top: Math.max(frame.top, 0) + pad,
      right: Math.min(frame.left + frame.width, win.innerWidth) - pad, bottom: Math.min(frame.top + frame.height, win.innerHeight) - pad,
    };
    const marker: Box = { left: item.x, top: item.y, right: item.x + WIDGET_SIZE, bottom: item.y + WIDGET_SIZE };
    // Wrapping depends on width, so measure the content height at the width the placement picks, then place again with it.
    let width = Math.max(0, Math.min(320, bounds.right - bounds.left)), spot = null as ReturnType<typeof placeCardBox> | null;
    for (let pass = 0; pass < 3; pass++) {
      item.card.style.width = `${width}px`; item.card.style.maxHeight = 'none';
      const next = placeCardBox({ marker, block: item.block, bounds, side, width: 320, naturalHeight: item.card.offsetHeight || 180 });
      const settled = spot !== null && next.width === width;
      spot = next; width = next.width;
      if (settled) break;
    }
    spot = spot!;
    item.card.style.width = `${spot.width}px`; item.card.style.maxHeight = `${spot.maxHeight}px`;
    item.card.style.left = `${spot.left}px`; item.card.style.top = `${spot.top}px`;
    item.card.dataset.placement = spot.placement;
    const vertical = spot.placement === 'below' || spot.placement === 'above';
    const from = Math.max(marker.left, spot.left), to = Math.min(marker.right, spot.left + spot.width);
    const span = spot.placement === 'below' ? [marker.bottom, spot.top] : [spot.top + spot.height, marker.top];
    item.bridge.hidden = !(vertical && to > from && span[1]! > span[0]!);
    if (!item.bridge.hidden) {
      Object.assign(item.bridge.style, { left: `${from}px`, width: `${to - from}px`, top: `${span[0]}px`, height: `${span[1]! - span[0]!}px` });
    }
  }
  /** Position only: runs on every rectangle update, scroll and resize, and never rebuilds the DOM. */
  function placeWidgets() {
    if (!widgetsOn || !alive || layer.hidden || !items.length) return;
    const box = frameBox(), step = WIDGET_SIZE + WIDGET_GAP;
    const minX = box.left + WIDGET_MARGIN, maxX = box.left + box.width - WIDGET_SIZE - WIDGET_MARGIN;
    const placed: { item: WidgetItem; x: number; y: number }[] = [];
    let fixedTop = box.top + WIDGET_MARGIN;
    for (const item of items) {
      if (item.kind === 'block') continue;
      placed.push({ item, x: side === 'right' ? maxX : minX, y: fixedTop }); fixedTop += step;
    }
    const wanted: { item: WidgetItem; x: number; y: number }[] = [];
    for (const item of items) {
      const rect = item.kind === 'block' && item.anchorId ? rects.get(item.anchorId) : undefined;
      if (item.kind === 'block') {
        if (!rect || rect.y + rect.height < 0 || rect.y > box.height) { item.wrap.hidden = true; continue; }
        const x = side === 'right' ? box.left + rect.x + rect.width + WIDGET_GAP : box.left + rect.x - WIDGET_SIZE - WIDGET_GAP;
        item.block = { left: box.left + rect.x, top: box.top + rect.y, right: box.left + rect.x + rect.width, bottom: box.top + rect.y + rect.height };
        wanted.push({ item, x: Math.min(Math.max(minX, x), Math.max(minX, maxX)), y: box.top + rect.y });
      }
    }
    // Reading order, then push each marker below any it overlaps. Positions only move down, so this settles.
    wanted.sort((a, b) => a.y - b.y);
    for (const entry of wanted) {
      for (let pass = 0, moved = true; moved && pass < 400; pass++) {
        moved = false;
        for (const other of placed) {
          if (Math.abs(entry.x - other.x) < step && entry.y < other.y + step && entry.y + step > other.y) { entry.y = other.y + step; moved = true; }
        }
      }
      placed.push(entry);
    }
    for (const { item, x, y } of placed) {
      const visible = item.kind !== 'block' || (y + WIDGET_SIZE >= box.top && y <= box.top + box.height - WIDGET_SIZE && y <= win.innerHeight);
      item.wrap.hidden = !visible; item.x = x; item.y = y;
      item.marker.style.left = `${Math.round(x)}px`; item.marker.style.top = `${Math.round(y)}px`;
    }
    const open = items.find(item => isActive(item.key) && !item.wrap.hidden);
    if (open) placeCard(open);
  }
  function schedulePlace() {
    if (!widgetsOn || placeFrame || !alive) return;
    const run = () => { placeFrame = 0; placeWidgets(); };
    placeFrame = win.requestAnimationFrame ? win.requestAnimationFrame(run) : win.setTimeout(run, 16);
  }
  /** Escape or the card's close button. Returns focus to the marker when it was inside the card. */
  function dismissWidget(refocus = true): boolean {
    const item = items.find(entry => isActive(entry.key));
    if (!item) return false;
    const inside = item.wrap.contains(shadow.activeElement);
    active.pinned = false; active.suppressed = true; applyExpansion();
    if (inside && refocus) item.marker.focus({ preventScroll: true });
    return true;
  }
  function setShown(value: boolean) {
    if (!alive) return;
    if (!widgetsOn) { setOpen(value); return; }
    if (shown === value) return;
    shown = value;
    if (!value) { dismissOrigin(); Object.assign(active, { key: '', hover: false, focus: false, pinned: false, suppressed: false }); }
    renderWidgets(); emitChange();
  }
  const isShownNow = () => widgetsOn ? shown : opened;
  async function refresh() {
    const request = ++generation;
    try { const next = await options.client.list(); if (!alive || request !== generation) return; threads = next; error = ''; }
    catch (e) {
      if (!alive || request !== generation) return;
      if (e instanceof CommentRequestError && [401, 403, 404].includes(e.status)) threads = [];
      error = e instanceof Error ? e.message : 'Could not load comments. Try Refresh.';
    }
    finally { if (alive && request === generation) { loading = false; previews.clear(); renderThreads(); } }
  }
  async function mutate(task: () => Promise<unknown>, after?: () => void) {
    if (busy || !canComment || !alive) return;
    busy = true; error = ''; renderComposer(); renderThreads();
    try { await task(); if (!alive) return; after?.(); await refresh(); live.textContent = 'Comment saved.'; }
    catch (e) { if (alive) { error = e instanceof Error ? e.message : 'Could not save. Your draft is kept.'; renderThreads(); } }
    finally { if (alive) { busy = false; renderComposer(); renderThreads(); } }
  }
  inlineInput.addEventListener('input', () => {
    drafts.set(`inline:${target?.id ?? 'document'}`, inlineInput.value);
    inlinePost.disabled = busy || !inlineInput.value.trim();
  });
  inline.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); closeInline(); }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); inline.requestSubmit(); }
  });
  inline.addEventListener('submit', event => {
    event.preventDefault();
    const body = inlineInput.value.trim(); const anchor = target;
    if (!body || !anchor || !canComment) return;
    busy = true; inlinePost.disabled = true; inlineError.hidden = true;
    void options.client.create({ body, version: options.version, anchorId: anchor.id, anchorText: anchor.text })
      .then(async () => {
        drafts.delete(`inline:${anchor.id}`); inlineInput.value = ''; inline.hidden = true;
        await refresh(); live.textContent = 'Comment posted.'; setOpen(true);
      })
      .catch((e: unknown) => { inlineError.textContent = e instanceof Error ? e.message : 'Could not post. Your draft is kept.'; inlineError.hidden = false; })
      .finally(() => { busy = false; inlinePost.disabled = !inlineInput.value.trim(); });
  });
  form.addEventListener('submit', event => {
    event.preventDefault(); const body = textarea.value.trim(); if (!body || body.length > 4000 || !canComment) return;
    saveDraft(); const draftKey = key(); const threadId = replyId; const selected = target;
    void mutate(() => threadId ? options.client.reply(threadId, body) : options.client.create({
      body, version: options.version, anchorId: selected?.id ?? null, anchorText: selected?.text ?? null,
    }), () => { drafts.delete(draftKey); textarea.value = ''; target = null; replyId = null; });
  });
  const onKey = (event: KeyboardEvent) => {
    // Escape closes an open agent card first and nothing else, so one press never closes both card and panel.
    if (event.key === 'Escape' && dismissOrigin()) { event.preventDefault(); event.stopPropagation(); return; }
    if (event.key === 'Escape' && dismissWidget()) { event.preventDefault(); event.stopPropagation(); return; }
    if (event.key === 'Escape' && opened) { event.preventDefault(); setOpen(false); }
    if (event.key === 'Tab' && opened && mobile?.matches) {
      const controls = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled),textarea:not(:disabled),select')).filter(el => !el.closest('[hidden]'));
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && shadow.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && shadow.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  };
  const isTyping = (event: KeyboardEvent) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path.some(node => node instanceof win.HTMLElement && (
      node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' || node.tagName === 'SELECT' || node.isContentEditable
    ));
  };
  const onShortcut = (event: KeyboardEvent) => {
    const modalInPath = event.composedPath().some(node => node !== panel && node instanceof win.HTMLElement && node.getAttribute('role') === 'dialog' && node.getAttribute('aria-modal') === 'true');
    if (modalInPath || !canComment || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTyping(event)) return;
    const key = event.key.toLowerCase();
    if (key === 'c') {
      event.preventDefault();
      if (picking) cancelSelection(); else startSelection();
    } else if (key === 'm') {
      event.preventDefault();
      saveDraft(); target = null; replyId = null; setOpen(true); renderComposer(); textarea.focus();
    } else if (event.key === 'Escape' && picking) {
      event.preventDefault(); cancelSelection();
    }
  };
  const onLoad = () => { anchorsReady = false; resetting = true; try { host.reset(); } finally { resetting = false; } if (picking) cancelSelection(); };
  win.addEventListener('message', host.onMessage); shadow.addEventListener('keydown', onKey as EventListener); options.frame.addEventListener('load', onLoad);
  doc.addEventListener('keydown', onShortcut as EventListener, true);
  // A press anywhere outside the badge and its card closes the card (Safari does not focus a button on click).
  const onPress = (event: Event) => {
    const path = event.composedPath();
    if (!path.some(node => node instanceof win.HTMLElement && (node.classList.contains('agent-badge') || node.classList.contains('origin-card')))) dismissOrigin();
    // A pinned widget closes on a press anywhere outside it.
    const pinned = items.find(item => item.key === active.key && active.pinned);
    if (pinned && !path.includes(pinned.wrap)) { active.pinned = false; active.suppressed = false; applyExpansion(); }
  };
  doc.addEventListener('pointerdown', onPress, true);
  const onEscape = (event: KeyboardEvent) => { if (event.key === 'Escape' && (dismissOrigin() || dismissWidget())) event.preventDefault(); };
  doc.addEventListener('keydown', onEscape);
  const onNarrow = () => { syncModal(); renderWidgets(); };
  mobile?.addEventListener('change', onNarrow);
  if (widgetsOn) { win.addEventListener('resize', schedulePlace); win.addEventListener('scroll', schedulePlace, true); }
  host.connect(); renderComposer(); void refresh();
  const unsubscribe = options.client.subscribe?.(() => { void refresh(); });
  return {
    element: root, open: () => setOpen(true), close: () => setOpen(false), refresh, startSelection,
    /** Show or hide the margin widgets. Without `widgets`, these open and close the Discussion panel. */
    show: () => setShown(true), hide: () => setShown(false), toggle: () => setShown(!isShownNow()),
    /** Whether the comments layer is visible: the widgets, or the panel when `widgets` is off. */
    isShown: isShownNow,
    /** Whether the Discussion panel is open. */
    isOpen: () => opened,
    /** Open the inline composer at a known anchor and rectangle; used by hosts that draw their own picker. */
    commentInline(anchor: CommentAnchor, rect: AnchorRect) { openInline(anchor, rect); },
    hasDraft: () => [...drafts.values()].some(value => value.trim().length > 0),
    setPermissions(value: boolean) { canComment = value; if (!value && picking) cancelSelection(); renderComposer(); renderThreads(); },
    destroy() { if (!alive) return; saveDraft(); host.destroy(); unsubscribe?.(); alive = false; generation++; win.removeEventListener('message', host.onMessage); doc.removeEventListener('keydown', onShortcut as EventListener, true); doc.removeEventListener('pointerdown', onPress, true); doc.removeEventListener('keydown', onEscape); options.frame.removeEventListener('load', onLoad); mobile?.removeEventListener('change', onNarrow); win.removeEventListener('resize', schedulePlace); win.removeEventListener('scroll', schedulePlace, true); if (placeFrame) { win.cancelAnimationFrame?.(placeFrame); placeFrame = 0; } controls?.destroy(); options.frame.inert = wasInert; root.remove(); },
  };
}
