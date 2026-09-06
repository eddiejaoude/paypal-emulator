import type { KeyboardEvent } from "react";

/**
 * The keyboard layer every `role="tablist"` in Studio wears — lifted out of
 * connect-wizard.tsx when the Settings page (#274) became the third tablist
 * to need it. One implementation, so the bindings cannot drift apart: Home
 * and End were added here for the Settings tabs and the wizard's two groups
 * got them in the same edit.
 *
 * ←/→ move between the tabs of whichever tablist the event came from, and
 * Home/End jump to its ends, in the ARIA "selection follows focus" style:
 * focus the neighbour and click it, so each group keeps its own single
 * `onClick` — or, on the Settings page, its own `<Link>` href — as the one
 * place selection changes. Every group is horizontal, so up/down are left
 * alone.
 *
 * Serves a tab that is a `<button>` and one that is an `<a href>` alike: a
 * programmatic `.click()` on an anchor navigates exactly as a mouse click on
 * it would, which is what lets the Settings tabs put the selection in the URL
 * without growing a second keyboard path.
 */
export function onTabKeyDown(e: KeyboardEvent<HTMLElement>) {
  const { key } = e;
  const horizontal = key === "ArrowRight" || key === "ArrowLeft";
  if (!horizontal && key !== "Home" && key !== "End") return;
  e.preventDefault();
  const tabs = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
  );
  // A tablist with no tabs at all has no neighbour to move to — the modulo
  // below is NaN there, which used to reach `.focus()` on undefined.
  if (tabs.length === 0) return;
  let index: number;
  if (!horizontal) {
    index = key === "Home" ? 0 : tabs.length - 1;
  } else {
    const delta = key === "ArrowRight" ? 1 : -1;
    // Anchor on the tab the key came from, not on the selected one: they are
    // the same during normal roving-focus use, and this still does the right
    // thing if focus was moved some other way.
    const target = tabs.indexOf(e.target as HTMLElement);
    const from =
      target >= 0
        ? target
        : tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    index = (from + delta + tabs.length) % tabs.length;
  }
  const next = tabs[index];
  if (!next) return;
  next.focus();
  next.click();
}
