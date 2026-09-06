/**
 * The header's own glyphs — assets, kept out of the components that hold the
 * header's logic (#189).
 *
 * Neither is in components/ui/icons, which is for the glyphs more than one
 * feature draws. Measured while moving them (#188): this refresh arc is NOT
 * the webhook page's `IconRefresh` (a 5.5 radius with a polyline arrowhead,
 * against this one's 6 and a separate chevron), and it is not
 * `IconSubscriptions` either — that one adds a third path, the dot at its
 * centre. Three near-identical arcs, no two the same shape.
 *
 * The rest of the header still draws its SVGs inline; this is where they go.
 */

/** A circular arrow: sync now. */
export function IconRefresh({ className }: { className?: string }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className={className}
    >
      <path
        d="M14 8A6 6 0 1 1 8 2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M8 2l2.5 2.5L8 7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** A clock: the sync window's footnote. */
export function IconClock() {
  return (
    <svg width="9" height="9" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 5v3.5l2 1.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
