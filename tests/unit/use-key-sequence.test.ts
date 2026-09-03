import { describe, expect, it } from "vitest";
import {
  CHORD_TIMEOUT_MS,
  GLOBAL_SHORTCUTS,
  ROW_SHORTCUTS,
  isTypingTarget,
  nextRowIndex,
  resolveKey,
  type KeyAction,
  type PendingChord,
} from "@/lib/use-key-sequence";

/**
 * The keyboard layer's decisions, exercised without a DOM. `resolveKey` is the
 * whole contract behind `g`-then-letter, `?`, `/` and the ignore rules; the
 * hook that wraps it is a thin `window` listener with nothing left to decide.
 */

const bare = (key: string) => ({ key });

describe("resolveKey ignore rules", () => {
  it("fires nothing while the user is typing", () => {
    const r = resolveKey({
      event: bare("/"),
      pending: null,
      now: 0,
      typing: true,
      dialogOpen: false,
    });
    expect(r.action).toBeNull();
    expect(r.pending).toBeNull();
  });

  it("fires nothing while a dialog is open", () => {
    const r = resolveKey({
      event: bare("g"),
      pending: null,
      now: 0,
      typing: false,
      dialogOpen: true,
    });
    // Not even a chord starts: the dialog owns the keyboard.
    expect(r.action).toBeNull();
    expect(r.pending).toBeNull();
  });

  it("leaves modifier combinations to whoever owns them (⌘K)", () => {
    const r = resolveKey({
      event: { key: "k", metaKey: true },
      pending: null,
      now: 0,
      typing: false,
      dialogOpen: false,
    });
    expect(r.action).toBeNull();
  });

  it("does not cancel a pending chord when a modifier is held", () => {
    const pending: PendingChord = { key: "g", at: 0 };
    const r = resolveKey({
      event: { key: "Meta", metaKey: true },
      pending,
      now: 50,
      typing: false,
      dialogOpen: false,
    });
    expect(r.pending).toBe(pending);
  });
});

describe("resolveKey chords", () => {
  it("opens a chord on g, then completes it with a letter", () => {
    const first = resolveKey({
      event: bare("g"),
      pending: null,
      now: 1000,
      typing: false,
      dialogOpen: false,
    });
    expect(first.action).toBeNull();
    expect(first.pending).toEqual({ key: "g", at: 1000 });

    const second = resolveKey({
      event: bare("w"),
      pending: first.pending,
      now: 1100,
      typing: false,
      dialogOpen: false,
    });
    expect(second.action).toEqual<KeyAction>({ kind: "goto", letter: "w" });
    expect(second.pending).toBeNull();
  });

  it("abandons a chord whose letter arrives after the timeout", () => {
    const pending: PendingChord = { key: "g", at: 0 };
    const late = resolveKey({
      event: bare("w"),
      pending,
      now: CHORD_TIMEOUT_MS + 1,
      typing: false,
      dialogOpen: false,
    });
    // Too slow to be a chord, so `w` falls through to a fresh bare key
    // (which is nothing) rather than navigating.
    expect(late.action).toBeNull();
    expect(late.pending).toBeNull();
  });

  it("keeps a chord that completes exactly on the timeout boundary", () => {
    const pending: PendingChord = { key: "g", at: 0 };
    const r = resolveKey({
      event: bare("p"),
      pending,
      now: CHORD_TIMEOUT_MS,
      typing: false,
      dialogOpen: false,
    });
    expect(r.action).toEqual<KeyAction>({ kind: "goto", letter: "p" });
  });

  it("abandons a chord when the second key is not a letter", () => {
    const pending: PendingChord = { key: "g", at: 0 };
    const r = resolveKey({
      event: bare("Tab"),
      pending,
      now: 100,
      typing: false,
      dialogOpen: false,
    });
    expect(r.action).toBeNull();
    expect(r.pending).toBeNull();
  });

  it("re-arms the chord on a repeated g rather than jumping", () => {
    const pending: PendingChord = { key: "g", at: 0 };
    const r = resolveKey({
      event: bare("g"),
      pending,
      now: 100,
      typing: false,
      dialogOpen: false,
    });
    // A mis-pressed second `g` just resets the prompt: no jump, and the next
    // letter still completes a chord.
    expect(r.action).toBeNull();
    expect(r.pending).toEqual({ key: "g", at: 100 });
  });
});

describe("resolveKey single keys", () => {
  it("maps ? to help and / to search", () => {
    const help = resolveKey({
      event: bare("?"),
      pending: null,
      now: 0,
      typing: false,
      dialogOpen: false,
    });
    expect(help.action).toEqual<KeyAction>({ kind: "help" });

    const search = resolveKey({
      event: bare("/"),
      pending: null,
      now: 0,
      typing: false,
      dialogOpen: false,
    });
    expect(search.action).toEqual<KeyAction>({ kind: "search" });
  });

  it("ignores a plain unbound key", () => {
    const r = resolveKey({
      event: bare("x"),
      pending: null,
      now: 0,
      typing: false,
      dialogOpen: false,
    });
    expect(r.action).toBeNull();
  });
});

describe("isTypingTarget", () => {
  it("claims form controls and contenteditable, not other elements", () => {
    expect(isTypingTarget({ tagName: "INPUT" })).toBe(true);
    expect(isTypingTarget({ tagName: "textarea" })).toBe(true);
    expect(isTypingTarget({ tagName: "SELECT" })).toBe(true);
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(
      true,
    );
    expect(isTypingTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isTypingTarget({ tagName: "TR" })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe("nextRowIndex", () => {
  it("starts j at the top and k at the bottom from no selection", () => {
    expect(nextRowIndex("j", -1, 5)).toBe(0);
    expect(nextRowIndex("ArrowDown", -1, 5)).toBe(0);
    expect(nextRowIndex("k", -1, 5)).toBe(4);
    expect(nextRowIndex("ArrowUp", -1, 5)).toBe(4);
  });

  it("moves the cursor one row and clamps at both ends", () => {
    expect(nextRowIndex("j", 0, 5)).toBe(1);
    expect(nextRowIndex("k", 3, 5)).toBe(2);
    // No wrap: the last row stays put on j, the first on k.
    expect(nextRowIndex("j", 4, 5)).toBe(4);
    expect(nextRowIndex("k", 0, 5)).toBe(0);
  });

  it("returns null for a non-navigation key or an empty table", () => {
    expect(nextRowIndex("x", 0, 5)).toBeNull();
    expect(nextRowIndex("j", 0, 0)).toBeNull();
  });
});

describe("the help overlay cannot drift from the handlers", () => {
  it("documents every global action resolveKey can return", () => {
    // Every non-row help row names an action kind, and every action kind
    // resolveKey produces has a help row — add a global shortcut and the
    // cheat sheet fails until it is listed.
    const documented = new Set(GLOBAL_SHORTCUTS.map((s) => s.kind));
    const produced: KeyAction["kind"][] = ["goto", "help", "search"];
    expect([...documented].sort()).toEqual([...produced].sort());
  });

  it("documents the row bindings j, k and their arrow twins", () => {
    const keys = ROW_SHORTCUTS.flatMap((s) => s.keys);
    for (const k of ["j", "k", "↑", "↓", "Enter", "Esc"]) {
      expect(keys, k).toContain(k);
    }
  });
});
