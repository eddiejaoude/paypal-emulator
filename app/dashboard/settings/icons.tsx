/**
 * The Settings page's two glyphs — assets, moved out of the page that holds
 * its logic (#188/#189).
 *
 * Neither is a duplicate, measured before moving: this tick sits inside a
 * circle where the setup wizard's `IconCheck` is a bare tick at a different
 * size and on different coordinates, so components/ui/icons keeps neither —
 * that file is for the glyphs more than one feature draws.
 */

export function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5 8l2 2 4-4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconWizard() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1l1.5 3.5L13 6l-3.5 1.5L8 11l-1.5-3.5L3 6l3.5-1.5L8 1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M3 11l.75 1.75L5.5 13l-1.75.75L3 15l-.75-1.75L.5 13l1.75-.75L3 11Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}
