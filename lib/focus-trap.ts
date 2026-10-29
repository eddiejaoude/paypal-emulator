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
 * view. The rules live in plain functions over plain values so they are
 * unit-testable — the browser half of a `useEffect` is not — and every
 * dialog's keydown handler reaches them through one DOM entry point,
 * `trapTabTarget`, so no dialog reads the panel its own way.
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

/**
 * Where Tab, pressed with `active` focused, must send focus inside `panel`,
 * or `null` when the browser's own sequential order already keeps it there.
 * Every dialog's keydown handler calls this with its panel and
 * `document.activeElement`.
 *
 * The cycle is the panel's FOCUSABLE_SELECTOR matches, wrapped at its ends by
 * nextTrapFocus. Focus can also rest inside the panel on an element that is
 * not in the cycle: a result heading given `tabIndex={-1}` and focused so a
 * screen reader reads it (#865). nextTrapFocus answers `null` for that, and
 * the browser then sends Tab to the next tabbable in the whole document,
 * which past the panel's last control is the page behind the backdrop. So
 * from such an element Tab wraps to the first focusable when none follows it
 * in document order, and Shift+Tab wraps to the last when none precedes it.
 * With a focusable on that side, the browser's own order already lands on it,
 * the same "no intervention in the middle" rule nextTrapFocus keeps. Focus
 * outside the panel entirely is still left alone.
 */
export function trapTabTarget(
  panel: Element,
  active: Element | null,
  shift: boolean,
): HTMLElement | null {
  const focusables = [
    ...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ];
  const inCycle = focusables.find((element) => element === active);
  if (inCycle) return nextTrapFocus(focusables, inCycle, shift);
  if (!active || !panel.contains(active)) return null;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (first === undefined || last === undefined) return null;
  // querySelectorAll answers in document order, so the cycle's end on the
  // side Tab is moving decides it: nothing follows `active` exactly when the
  // last focusable does not, and nothing precedes it exactly when the first
  // focusable follows it.
  const end = shift ? first : last;
  const endFollows =
    (active.compareDocumentPosition(end) &
      active.DOCUMENT_POSITION_FOLLOWING) !==
    0;
  if (shift) return endFollows ? last : null;
  return endFollows ? null : first;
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
