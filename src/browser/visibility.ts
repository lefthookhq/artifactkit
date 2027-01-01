/** Where "the page is hidden" comes from. Injectable so tests and non-DOM hosts can drive it. */
export interface Visibility {
  hidden(): boolean;
  onChange(fn: () => void): () => void;
}

/** The document's own visibility; without a `document`, always visible. */
export const documentVisibility = (): Visibility => ({
  hidden: () => typeof document !== 'undefined' && document.hidden === true,
  onChange: (fn) => {
    if (typeof document === 'undefined') return () => undefined;
    document.addEventListener('visibilitychange', fn);
    return () => document.removeEventListener('visibilitychange', fn);
  },
});
