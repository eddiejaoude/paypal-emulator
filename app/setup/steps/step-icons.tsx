/**
 * The setup wizard's two glyphs — assets, out of the file that runs the
 * wizard (#189).
 *
 * Both were measured against components/ui/icons before moving, because #188
 * read them as duplicates and they are not: this external-link mark is a
 * single path where the shared one is two and a different frame (the note in
 * components/ui/icons has always said so), and this tick is bare where the
 * Settings page's is inside a circle.
 *
 * A third glyph, a copy mark, lived here for the .env snippet step. Phase 2
 * replaced that step with a real credential save, so there is nothing left to
 * copy and the mark went with it.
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
