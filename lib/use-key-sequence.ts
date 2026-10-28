/**
 * The keyboard layer's decision logic, separated from the DOM.
 *
 * PayPal Emulator sits open all day beside an editor, so it carries the bindings a
 * developer already has in their fingers: `g` + a letter to jump to a page,
 * `?` for the cheat sheet, `/` for the page's search box, and `j`/`k` to walk
 * a table. Getting those right is entirely about what a keystroke means in
 * context — is the user typing, is a dialog up, is a chord half-finished — and
 * none of that needs a browser to decide.
 *
 * So the decisions are plain functions over plain values (`resolveKey`,
 * `nextRowIndex`), unit-tested without a browser. The thin `window` listener
 * that calls them, `useKeySequence`, lives with the component that mounts it
 * (`components/layout/keyboard-shortcuts.tsx`) — this file stays DOM-free so
 * the ignore rules and the chord timeout are testable in isolation.
 */

/**
 * How long `g` waits for its second key.
 *
 * Long enough to be typed by a human who paused, short enough that a `g`
 * pressed a minute ago cannot swallow the next keystroke.
 */
export const CHORD_TIMEOUT_MS = 1200;

/** The key that opens a "go to" chord. */
export const CHORD_KEY = "g";

/**
 * The attribute a page puts on its search box so `/` can focus it. One
 * attribute rather than a registry: a page that has a filter renders it
 * itself, and a page without one simply has no match.
 */
export const PAGE_SEARCH_ATTR = "data-page-search";

/** What a keystroke resolved to. `null` from `resolveKey` means "ignored". */
export type KeyAction =
  { kind: "goto"; letter: string } | { kind: "help" } | { kind: "search" };

/** A `g` that is waiting for its second key, and when it was pressed. */
export interface PendingChord {
  key: typeof CHORD_KEY;
  at: number;
}

/** The parts of a KeyboardEvent the resolver reads. */
export interface KeyEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

/** The parts of an event target that decide whether the user is typing. */
export interface TypingTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
}

/** Tag names whose element eats every keystroke it is given. */
const TYPING_TAGS: Record<string, true> = {
  INPUT: true,
  TEXTAREA: true,
  SELECT: true,
};

/**
 * Whether the keystroke belongs to whatever the user is typing into.
 *
 * A global `/` that steals the slash out of a URL being pasted into a filter
 * is worse than no shortcut at all, so form controls and any contenteditable
 * region win every key.
 */
export function isTypingTarget(
  target: TypingTargetLike | null | undefined,
): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  return TYPING_TAGS[(target.tagName ?? "").toUpperCase()] === true;
}

/** The chord state carried between keystrokes, plus what this one did. */
export interface KeyResolution {
  pending: PendingChord | null;
  action: KeyAction | null;
}

/**
 * Decide what one keystroke means.
 *
 * `pending` is the chord state the previous call returned; `now` is a
 * millisecond clock (the caller passes `Date.now()`, a test passes numbers).
 *
 * The order of the guards is the contract: typing and open dialogs are
 * ignored outright, modifier combinations are left to whoever owns them (⌘K
 * is the header's), and only then does a bare key mean anything. Anything
 * unrecognised cancels a half-typed chord rather than sitting on it — `g`
 * followed by Tab must not turn the next `w` into a navigation.
 */
export function resolveKey({
  event,
  pending,
  now,
  typing,
  dialogOpen,
}: {
  event: KeyEventLike;
  pending: PendingChord | null;
  now: number;
  typing: boolean;
  dialogOpen: boolean;
}): KeyResolution {
  // A dialog owns the keyboard while it is up: its own Escape, its own Tab
  // cycle, and — for the search palette — every printable key.
  if (dialogOpen || typing) return { pending: null, action: null };

  // ⌘K / Ctrl+K and friends are somebody else's binding. Leave a pending
  // chord alone: holding Meta to switch windows should not cancel it.
  if (event.metaKey || event.ctrlKey || event.altKey)
    return { pending, action: null };

  const { key } = event;

  if (pending && now - pending.at <= CHORD_TIMEOUT_MS) {
    // Inside the chord window. A second `g` re-arms the prompt (a mis-press
    // just resets the timer); any other letter completes the chord; anything
    // else — Tab, Escape, a digit — abandons it, so `g` then Tab cannot turn
    // the next letter into a jump.
    if (key === CHORD_KEY)
      return { pending: { key: CHORD_KEY, at: now }, action: null };
    if (/^[a-z]$/.test(key)) {
      return { pending: null, action: { kind: "goto", letter: key } };
    }
    return { pending: null, action: null };
  }

  if (key === CHORD_KEY)
    return { pending: { key: CHORD_KEY, at: now }, action: null };
  if (key === "?") return { pending: null, action: { kind: "help" } };
  if (key === "/") return { pending: null, action: { kind: "search" } };

  return { pending: null, action: null };
}

// ─── Row navigation ───────────────────────────────────────────────────────────

/** The keys that walk a table's rows, as the help overlay lists them. */
export const ROW_NAV_KEYS = {
  next: ["j", "ArrowDown"],
  previous: ["k", "ArrowUp"],
} as const;

/**
 * The row `key` moves focus to, or `null` when the key is not a row move.
 *
 * `current` is the focused row's index, or `-1` when focus is in the table but
 * on no row yet — then `j` starts at the top and `k` at the bottom, so both
 * keys are useful on first press. Neither wraps: a list that jumps from the
 * last row back to the first loses the reader's place silently.
 */
export function nextRowIndex(
  key: string,
  current: number,
  count: number,
): number | null {
  if (count === 0) return null;
  if ((ROW_NAV_KEYS.next as readonly string[]).includes(key)) {
    return current < 0 ? 0 : Math.min(current + 1, count - 1);
  }
  if ((ROW_NAV_KEYS.previous as readonly string[]).includes(key)) {
    return current < 0 ? count - 1 : Math.max(current - 1, 0);
  }
  return null;
}

// ─── The help table ───────────────────────────────────────────────────────────

/** One row of the `?` overlay. */
export interface ShortcutHelp {
  /** The keys to press, in order. Rendered as separate <kbd>s. */
  keys: readonly string[];
  description: string;
  /**
   * The behaviour this row documents: an action `resolveKey` can return, or
   * `"row"` for a binding the table-row grid owns. A unit test holds the
   * `KeyAction` kinds and this table to the same set, so a new global
   * shortcut cannot ship undocumented.
   */
  kind: KeyAction["kind"] | "row";
}

/** Every global binding, in overlay order. */
export const GLOBAL_SHORTCUTS: readonly ShortcutHelp[] = [
  {
    keys: [CHORD_KEY, "letter"],
    kind: "goto",
    description: "Go to a page: the letters are listed below",
  },
  { keys: ["?"], kind: "help", description: "Show this help" },
  {
    keys: ["/"],
    kind: "search",
    description: "Focus the page's search box, on the pages that have one",
  },
];

/** Every binding a table of rows adds while focus is inside it. */
export const ROW_SHORTCUTS: readonly ShortcutHelp[] = [
  { keys: ["j"], kind: "row", description: "Focus the next row" },
  { keys: ["k"], kind: "row", description: "Focus the previous row" },
  { keys: ["↓"], kind: "row", description: "Focus the next row" },
  { keys: ["↑"], kind: "row", description: "Focus the previous row" },
  { keys: ["Enter"], kind: "row", description: "Open the focused row" },
  {
    keys: ["Esc"],
    kind: "row",
    description: "Close the drawer and return focus to the row that opened it",
  },
];
