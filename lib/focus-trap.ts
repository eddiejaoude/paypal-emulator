/**
 * The two primitives every modal surface in PayPal Emulator needs: keeping Tab inside
 * the dialog, and pinning the page behind it.
 *
 * Both were hand-copied into each dialog, and the copies drifted: the payload
 * drawer's cycle had lost `select`, the command palette's had lost `select`
 * and `a[href]`, so Tab escaped those two dialogs into the page behind the
 * backdrop — the failure a screen-reader user meets first (#172). All seven
 * dialogs now share these: the approval overlay's RouteModal, the webhook
 * payload drawer, the navigation drawer, the shortcut cheat sheet, the
 * command palette, the add-a-sandbox sheet and the JSON viewer's expanded
 * view. They live here as plain functions over plain values so the
 * behaviour is unit-testable — the browser half of a `useEffect` is not.
 */

/**
 * What a dialog's Tab cycle considers focusable: interactive elements plus
 * anything explicitly placed in the tab order, minus whatever is disabled.
 *
 * `:disabled`, not `[disabled]`, because it also matches a control inside a
 * disabled `<fieldset>`. A disabled control can never be the active element,
 * so a cycle that counted one as its first or last entry never saw Tab leave
 * the real end, and focus walked out of the dialog (#806). A hidden input is
 * left out for the same reason: it can never be the active element either.
 * `textarea` is in the list for the same reason `select` is (#172): a dialog
 * that ends on one must still wrap.
 */
export const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  'input:not(:disabled):not([type="hidden"])',
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"]):not(:disabled)',
].join(", ");

/**
 * The element Tab must wrap to, or `null` when the browser's own sequential
 * order already keeps focus inside the dialog.
 *
 * Tab off the last focusable wraps to the first; Shift+Tab off the first wraps
 * to the last. Anywhere in the middle needs no intervention, and an empty
 * dialog has nowhere to send focus.
 */
export function nextTrapFocus<T>(
  focusables: readonly T[],
  active: T | null | undefined,
  shift: boolean,
): T | null {
  // Reading both ends up front IS the empty-list check the length test was,
  // and it leaves nothing indexed for the compiler to doubt.
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (first === undefined || last === undefined) return null;
  if (shift) return active === first ? last : null;
  return active === last ? first : null;
}

/** Just the part of `document.body` this needs — so a test can pass a double. */
export interface ScrollLockTarget {
  style: { overflow: string };
}

/**
 * Stop the page behind a dialog from scrolling, and return the undo.
 *
 * The previous value is captured rather than assumed: restoring to `""` would
 * silently drop an overflow set by something else.
 */
export function lockScroll(target: ScrollLockTarget): () => void {
  const previous = target.style.overflow;
  target.style.overflow = "hidden";
  return () => {
    target.style.overflow = previous;
  };
}
