export type ViewerActionName = 'comments' | 'history' | 'share' | 'download' | 'open' | 'close';

export interface ViewerAction {
  /** Accessible and visible action name. */
  label?: string;
  onClick: () => void;
}

export type ViewerControlActions = Partial<Record<ViewerActionName, ViewerAction>>;

export interface ViewerControlsOptions {
  container?: HTMLElement | ShadowRoot;
  document?: Document;
  actions?: ViewerControlActions;
  label?: string;
  styleNonce?: string;
  /** A stylesheet URL can be used with strict style CSPs instead of an inline style element. */
  styleHref?: string;
  styles?: boolean;
}

export const VIEWER_CONTROLS_CSS = `
:host{--ak-viewer-ink:#32132d;--ak-viewer-paper:#fdfafd;--ak-viewer-muted:#655767;--ak-viewer-line:#e1d5e2;--ak-viewer-accent:#81184f;font:13px/1.4 system-ui,sans-serif;color:var(--ak-viewer-ink)}
[hidden]{display:none!important}*{box-sizing:border-box}button{font:inherit;color:inherit;cursor:pointer}
.ak-viewer-launcher{position:fixed;right:16px;bottom:16px;z-index:1010;display:inline-flex;align-items:center;gap:8px;min-height:42px;padding:0 14px;border:1px solid color-mix(in srgb,var(--ak-viewer-line) 70%,white);border-radius:999px;background:color-mix(in srgb,var(--ak-viewer-paper) 94%,transparent);box-shadow:0 5px 20px rgba(35,18,33,.14);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);font-size:12.5px;font-weight:600;transition:box-shadow .18s ease,transform .18s ease,background .18s ease}
.ak-viewer-launcher:hover{transform:translateY(-1px);box-shadow:0 8px 24px rgba(35,18,33,.18)}.ak-viewer-launcher:active{transform:translateY(0)}
.ak-viewer-launcher:focus-visible,.ak-viewer-action:focus-visible{outline:2px solid var(--ak-viewer-accent);outline-offset:3px}
.ak-viewer-launcher-icon{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.ak-viewer-caret{width:11px;height:11px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;transition:transform .18s ease}.ak-viewer-launcher[aria-expanded=true] .ak-viewer-caret{transform:rotate(180deg)}
.ak-viewer-actions{position:fixed;right:16px;bottom:68px;z-index:1009;display:flex;align-items:center;gap:5px;padding:5px;border:1px solid var(--ak-viewer-line);border-radius:999px;background:color-mix(in srgb,var(--ak-viewer-paper) 96%,transparent);box-shadow:0 8px 26px rgba(35,18,33,.16);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);animation:ak-viewer-in .16s ease-out both}
.ak-viewer-action{display:inline-flex;align-items:center;justify-content:center;min-height:34px;padding:0 11px;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--ak-viewer-ink);font-size:12px;font-weight:550;white-space:nowrap}
.ak-viewer-action:hover{border-color:var(--ak-viewer-line);background:color-mix(in srgb,var(--ak-viewer-ink) 5%,var(--ak-viewer-paper))}.ak-viewer-action:active{background:color-mix(in srgb,var(--ak-viewer-accent) 10%,var(--ak-viewer-paper))}
@keyframes ak-viewer-in{from{opacity:0;transform:translateY(4px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
@media(max-width:600px){.ak-viewer-launcher{right:12px;bottom:calc(12px + env(safe-area-inset-bottom));min-height:44px}.ak-viewer-actions{left:0;right:0;bottom:0;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px;max-height:55svh;overflow:auto;padding:8px 8px calc(8px + env(safe-area-inset-bottom));border-radius:16px 16px 0 0;border-width:1px 0 0;box-shadow:0 -6px 24px rgba(35,18,33,.12)}.ak-viewer-action{min-width:0;min-height:42px;padding:3px 4px;font-size:12px;white-space:normal;overflow-wrap:anywhere}.ak-viewer-actions .ak-viewer-action{flex:initial}:host([data-expanded=true]) .ak-viewer-launcher{visibility:hidden;pointer-events:none}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important;transition-duration:.01ms!important}}
`;

const ACTION_LABELS: Record<ViewerActionName, string> = {
  comments: 'Comments', history: 'History', share: 'Share', download: 'Download', open: 'Open', close: 'Close',
};

/** A small expandable launcher for host-owned viewer actions. Only supplied callbacks are shown. */
export function mountViewerControls(options: ViewerControlsOptions = {}) {
  const doc = options.document ?? options.container?.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('A document or container is required to mount viewer controls');
  const root = doc.createElement('div');
  root.dataset.artifactkitViewerControls = '';
  const shadow = root.attachShadow({ mode: 'open' });
  if (options.styles !== false) {
    if (options.styleHref) {
      const link = doc.createElement('link'); link.rel = 'stylesheet'; link.href = options.styleHref;
      if (options.styleNonce) link.nonce = options.styleNonce;
      shadow.append(link);
    } else {
      const style = doc.createElement('style');
      if (options.styleNonce) style.nonce = options.styleNonce;
      style.textContent = VIEWER_CONTROLS_CSS; shadow.append(style);
    }
  }
  const svg = (path: string, className: string) => {
    const node = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    node.setAttribute('viewBox', '0 0 24 24'); node.setAttribute('aria-hidden', 'true'); node.setAttribute('class', className);
    const shape = doc.createElementNS(node.namespaceURI, 'path'); shape.setAttribute('d', path); node.append(shape); return node;
  };
  const launcher = doc.createElement('button'); launcher.type = 'button'; launcher.className = 'ak-viewer-launcher';
  launcher.setAttribute('aria-expanded', 'false');
  launcher.append(svg('M4 6.5h16M4 12h16M4 17.5h16', 'ak-viewer-launcher-icon'));
  const launcherText = doc.createElement('span'); launcherText.textContent = options.label ?? 'View';
  launcher.append(launcherText, svg('m7 10 5 5 5-5', 'ak-viewer-caret'));
  launcher.setAttribute('aria-label', `${options.label ?? 'View'} actions`);
  const menu = doc.createElement('div'); menu.className = 'ak-viewer-actions'; menu.hidden = true; menu.id = `ak-viewer-actions-${crypto.randomUUID()}`;
  launcher.setAttribute('aria-controls', menu.id);
  menu.setAttribute('role', 'group'); menu.setAttribute('aria-label', `${options.label ?? 'Viewer'} actions`);
  const actionButtons = new Map<ViewerActionName, HTMLButtonElement>();
  for (const name of Object.keys(ACTION_LABELS) as ViewerActionName[]) {
    const action = options.actions?.[name];
    if (!action) continue;
    const button = doc.createElement('button'); button.type = 'button'; button.className = 'ak-viewer-action';
    button.dataset.action = name; button.textContent = action.label ?? ACTION_LABELS[name];
    button.addEventListener('click', () => { if (!alive) return; collapse(true); action.onClick(); });
    menu.append(button); actionButtons.set(name, button);
  }
  let launcherAction: (() => void) | undefined;
  const dismiss = doc.createElement('button'); dismiss.type = 'button'; dismiss.className = 'ak-viewer-action'; dismiss.textContent = 'Done'; dismiss.setAttribute('aria-label', 'Close viewer actions'); dismiss.addEventListener('click', () => collapse(true));
  menu.append(dismiss);
  launcher.addEventListener('click', () => { if (launcherAction) launcherAction(); else expanded ? collapse(true) : expand(); });
  shadow.append(launcher, menu);
  (options.container ?? doc.body).append(root);
  let alive = true, expanded = false;
  function expand() {
    if (!alive || actionButtons.size === 0) return;
    expanded = true; root.dataset.expanded = 'true'; menu.hidden = false; launcher.setAttribute('aria-expanded', 'true');
    (actionButtons.values().next().value as HTMLButtonElement | undefined ?? dismiss).focus();
  }
  function collapse(returnFocus = false) {
    if (!expanded) return;
    expanded = false; delete root.dataset.expanded; menu.hidden = true; launcher.setAttribute('aria-expanded', 'false');
    if (returnFocus) launcher.focus();
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && expanded) { event.preventDefault(); event.stopPropagation(); collapse(true); }
  };
  const onOutside = (event: Event) => { if (!event.composedPath().includes(root)) collapse(); };
  shadow.addEventListener('keydown', onKey as EventListener);
  doc.addEventListener('pointerdown', onOutside, true);
  return {
    element: root,
    expand,
    collapse,
    focus: () => launcher.focus(),
    setVisible(value: boolean) { root.hidden = !value; if (!value) collapse(); },
    setActionLabel(name: ViewerActionName, label: string) { const button = actionButtons.get(name); if (button) button.textContent = label; },
    setLabel(label: string) { launcherText.textContent = label; launcher.setAttribute('aria-label', `${label} actions`); },
    setLauncherAction(action?: () => void) { launcherAction = action; if (action) collapse(); },
    destroy() { if (!alive) return; alive = false; doc.removeEventListener('pointerdown', onOutside, true); shadow.removeEventListener('keydown', onKey as EventListener); root.remove(); },
  };
}
