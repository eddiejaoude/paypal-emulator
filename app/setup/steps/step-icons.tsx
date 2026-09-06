/**
 * The setup wizard's three glyphs — assets, out of the file that runs the
 * wizard (#189).
 *
 * All three were measured against components/ui/icons before moving, because
 * #188 read them as duplicates and they are not: this external-link mark is a
 * single path where the shared one is two and a different frame (the note in
 * components/ui/icons has always said so); this copy mark shares the shared
 * one's rect but draws the back sheet with 1-unit corners over 7 units rather
 * than 1.5 over 6; and this tick is bare where the Settings page's is inside
 * a circle. Three shapes, three homes.
 */

export function IconExternal() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6 2H2v12h12V10M14 2H9m5 0v5m-6-4 6 6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function IconCopy() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect
        x="5"
        y="5"
        width="9"
        height="9"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M11 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function IconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 8l4 4 6-7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
