/**
 * Profile presentation for the `user` capability: a stable colour and an always-renderable avatar.
 * Deterministic from the id, so the same person looks the same on every page and for every viewer.
 */

export function colorFor(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  const hue = (h >>> 0) % 360;
  // Mid lightness and moderate saturation keep contrast on both light and dark surfaces.
  return `hsl(${hue} 55% 45%)`;
}

const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] ?? c);

/** An initials-on-colour SVG as a data: URL, or a generic mark when there is no name. */
export function avatarFor(name: string, color: string): string {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => [...part][0] ?? '')
    .join('')
    .toUpperCase();
  const body = initials
    ? `<text x="50" y="50" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-size="40" fill="#fff">${escapeXml(initials)}</text>`
    : '<circle cx="50" cy="40" r="16" fill="#fff" opacity=".85"/><path d="M20 86c4-20 16-28 30-28s26 8 30 28z" fill="#fff" opacity=".85"/>';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="${escapeXml(color)}"/>${body}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
