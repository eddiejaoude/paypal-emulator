"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isTypingTarget, nextRowIndex } from "@/lib/use-key-sequence";

/**
 * Roving-tabindex focus for a table's rows (#102), shared by every list a
 * developer walks with the keyboard.
 *
 * The model is the one Gmail and Linear use: a cursor sits on a row, `j`/`↓`
 * move it down and `k`/`↑` up, and `Enter` opens whatever the row points at —
 * a drawer, an inline expand, or a detail page. It starts on the first row, so
 * two `j`s and `Enter` open the third without ever touching the mouse.
 *
 * A window listener drives the cursor rather than each row's own handler,
 * because after a client-side navigation focus is on `<main>`, not a row —
 * `j` has to work from wherever the browser left it. It stands down while the
 * user is typing or a dialog is up, so a filter box and the payload drawer
 * keep their keys. Enter/Space and Escape stay on the row itself, where the
 * row already has focus once the cursor has moved to it.
 *
 * Exactly one row is in the tab order at a time (the cursor's), so Tab reaches
 * the list in one stop and Shift+Tab leaves it, instead of visiting every row.
 */

/**
 * The widgets that own the keys the cursor walks with, so a press inside one
 * is the widget's: a menu and a listbox walk their own items with the
 * arrows, and a tablist its tabs.
 */
const KEY_OWNING_WIDGETS = '[role="menu"], [role="listbox"], [role="tablist"]';

interface RovingRowsValue {
  /** The row the cursor is on. */
  activeIndex: number;
  /** Point the cursor at a row (Tab/click landing on it keeps the two in sync). */
  setActiveIndex: (index: number) => void;
  /** A row hands its DOM node up so `j`/`k` can move focus to it. */
  register: (index: number, el: HTMLTableRowElement | null) => void;
}

const RovingRowsContext = createContext<RovingRowsValue | null>(null);

/**
 * Wrap a table body's rows. `count` is the number of navigable rows — the
 * cursor clamps to it, so an empty table has nothing to move and the window
 * listener stands down.
 */
export function RovingRowsProvider({
  count,
  children,
}: {
  count: number;
  children: React.ReactNode;
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const rows = useRef(new Map<number, HTMLTableRowElement>());

  // The window listener reads the cursor and row count through refs so it
  // never has to re-subscribe when either changes. Mirrored in an effect,
  // not in render — writing a ref during render trips `react-hooks/refs`, and
  // the listener only reads them at event time, after commit.
  const activeRef = useRef(activeIndex);
  const countRef = useRef(count);
  useEffect(() => {
    activeRef.current = activeIndex;
    countRef.current = count;
  });

  const register = useCallback(
    (index: number, el: HTMLTableRowElement | null) => {
      if (el) rows.current.set(index, el);
      else rows.current.delete(index);
    },
    [],
  );

  useEffect(() => {
    if (count === 0) return;

    function onKeyDown(e: KeyboardEvent) {
      // The list yields the keyboard to a text field or an open dialog (the
      // payload drawer owns its own Escape and Tab cycle).
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]'))
        return;
      // ...and to a widget inside a row that owns its arrow keys: the
      // Simulate menu on a subscription row walks its items with ↓/↑, and
      // the cursor moving on the same press took focus out of the open menu
      // (#1218). A key the widget already handled arrives preventDefaulted.
      if (
        e.defaultPrevented ||
        (e.target instanceof Element && e.target.closest(KEY_OWNING_WIDGETS))
      )
        return;

      const next = nextRowIndex(e.key, activeRef.current, countRef.current);
      if (next === null) return;

      e.preventDefault();
      setActiveIndex(next);
      // preventScroll: the row is scrolled into view by scrollIntoView below,
      // which we can center; focus()'s own scroll jumps it to the edge.
      const el = rows.current.get(next);
      el?.focus({ preventScroll: true });
      el?.scrollIntoView({ block: "nearest" });
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [count]);

  const value = useMemo<RovingRowsValue>(
    () => ({ activeIndex, setActiveIndex, register }),
    [activeIndex, register],
  );

  return (
    <RovingRowsContext.Provider value={value}>
      {children}
    </RovingRowsContext.Provider>
  );
}

/**
 * The props a navigable row spreads onto its `<tr>`. The callback ref is named
 * `rowRef`, not `ref`: a hook field literally called `ref` reads to the React
 * compiler as a ref value, and touching its siblings during render then trips
 * `react-hooks/refs`.
 */
export interface RovingRowProps {
  rowRef: (el: HTMLTableRowElement | null) => void;
  tabIndex: 0 | -1;
  onFocus: () => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
}

/**
 * Wire one row into its table's cursor.
 *
 * `onOpen` is what `Enter`/`Space`/click do — navigate, expand, open a drawer.
 * The returned props go on the `<tr>`; the row supplies its own `aria-label`
 * and focus styling, since those read from its data.
 *
 * Used outside a provider (a table that has not adopted the pattern), the row
 * is simply always in the tab order and opens on Enter — no cursor, no crash.
 */
export function useRovingRow({
  index,
  onOpen,
}: {
  index: number;
  onOpen: () => void;
}): RovingRowProps {
  const ctx = useContext(RovingRowsContext);

  const rowRef = useCallback(
    (el: HTMLTableRowElement | null) => ctx?.register(index, el),
    [ctx, index],
  );

  const onFocus = useCallback(() => ctx?.setActiveIndex(index), [ctx, index]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Only the row's OWN keys open it. A row carries focusable children
      // (the id link, the provenance chip, the expand button, a Remove), and
      // Enter or Space on one of those bubbles to here: the row then
      // preventDefaults the key its child was about to act on and opens
      // itself instead, so a keyboard user could not press a button that a
      // mouse user could (#339, found on the Payments table's Remove). The
      // cell's onClick already stops the click equivalent; this is the same
      // rule for the keyboard, in one place rather than per cell.
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onOpen();
      }
    },
    [onOpen],
  );

  return {
    rowRef,
    tabIndex: ctx === null || ctx.activeIndex === index ? 0 : -1,
    onFocus,
    onKeyDown,
  };
}

/**
 * The controls a row can carry that do something of their own when clicked:
 * a link, a button, a form control, a menu item.
 */
const ROW_CONTROLS =
  'a[href], button, input, select, textarea, label, summary, [role="button"], [role="link"], [role="menuitem"]';

/**
 * A `<tr>` already wired into the cursor — the common case, where a row is a
 * focusable element with an accessible name and one open action.
 *
 * Rows that need to render more than a single `<tr>` (an inline expand adds a
 * second) call `useRovingRow` directly instead; this covers the rest without
 * each table repeating the ref/tabIndex/handler wiring.
 *
 * A press that lands ON one of the row's own controls is that control's,
 * not the row's: a link, an explanation chip or a menu item no longer runs
 * and opens the row too, two things for one press (#346, #1218). It covers
 * the control only: text and gaps between controls are still the row's, so
 * a cell of actions (a confirm question, a result line) still renders
 * RowActionCell, which makes the whole cell the cell's. The keyboard half is
 * useRovingRow's `e.target !== e.currentTarget` rule.
 */
export function RovingRow({
  index,
  onOpen,
  label,
  className,
  id,
  children,
}: {
  index: number;
  onOpen: () => void;
  /** The row's accessible name. */
  label: string;
  className?: string;
  /** The row's element id, for a link or a test that names one row. */
  id?: string;
  children: React.ReactNode;
}) {
  const { rowRef, tabIndex, onFocus, onKeyDown } = useRovingRow({
    index,
    onOpen,
  });
  return (
    <tr
      ref={rowRef}
      id={id}
      tabIndex={tabIndex}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        // `closest` from inside the row: no selector matches a `<tr>`, so a
        // match is always a control within it.
        if (e.target instanceof Element && e.target.closest(ROW_CONTROLS)) {
          return;
        }
        onOpen();
      }}
      aria-label={label}
      className={`cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500 ${className ?? ""}`}
    >
      {children}
    </tr>
  );
}
