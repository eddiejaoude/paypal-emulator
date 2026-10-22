/**
 * The Settings page's glyph — an asset, moved out of the page that holds its
 * logic (#188/#189). The circled tick that lived beside it went with the
 * read-only environment row it drew the "Set" chip for (#1015).
 */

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
