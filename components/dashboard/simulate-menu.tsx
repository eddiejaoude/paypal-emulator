"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { Button } from "@/components/ui/button";
import { useOutsideClick } from "@/lib/use-outside-click";

/** The headings the Simulate menu groups its entries under, in menu order. */
const SIMULATION_GROUPS = [
  "Billing",
  "Failed payment",
  "Money back",
  "End of term",
] as const;

/** One entry in the Simulate menu. */
export interface Simulation {
  label: string;
  /** What it does and the webhook it fires, shown under the label. */
  description: string;
  group: (typeof SIMULATION_GROUPS)[number];
  /** Terminal: nothing on PayPal undoes it. */
  destructive?: boolean;
  onSelect: () => void;
}

/** Where the open panel sits, in viewport pixels. */
interface PanelPlacement {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const PANEL_GAP = 4;
const VIEWPORT_GUTTER = 12;

/**
 * The part of the viewport `el` can actually be seen through: the viewport
 * cut down by every ancestor that clips its overflow. The subscribers table
 * sits in a horizontal scroller inside the dashboard's own scrolling main, so
 * a trigger can be scrolled out of sight while still inside the viewport.
 */
function visibleArea(el: HTMLElement) {
  const area = {
    top: 0,
    left: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
  };
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(node);
    if (overflowX === "visible" && overflowY === "visible") continue;
    const rect = node.getBoundingClientRect();
    area.top = Math.max(area.top, rect.top);
    area.left = Math.max(area.left, rect.left);
    area.right = Math.min(area.right, rect.right);
    area.bottom = Math.min(area.bottom, rect.bottom);
  }
  return area;
}

/**
 * The offline time-travel simulations, behind one menu button.
 *
 * They are not the subscription's real lifecycle (they fabricate the passage
 * of time), so listing them flat beside Suspend / Change plan / Cancel made
 * every row six equal-weight buttons with no hint which of them a real PayPal
 * account would ever do. Collapsed, the row shows the genuine lifecycle
 * controls plus one "Simulate ▾".
 *
 * The panel floats with `position: fixed`, placed from the trigger's rect
 * (#966). Laid out inline it grew the row from 90px to 223px at 1440 wide and
 * re-flowed every column of the auto-layout table; an `absolute` panel would
 * be clipped by the table's horizontal scroller. Fixed escapes that scroller
 * because no ancestor sets a transform, filter or containment, so it stays in
 * the row's DOM rather than going through a portal: Tab order, the
 * outside-click test and the e2e helpers' row-scoped lookups all keep
 * working. "the simulations sit behind a real menu" in
 * e2e/subscription-lifecycle.spec.ts fails if an ancestor ever becomes the
 * panel's containing block; the fix then is a portal to document.body, the
 * way payment-actions.tsx places its tooltip.
 *
 * It follows the header's described menu (relay-mode-menu.tsx) so the two
 * read as one control: a label and a description per item, here naming the
 * webhook each one fires, which used to live in a `title` only a mouse hover
 * could reach.
 *
 * Its own module because its rows are menu items in the header menus' ghost
 * weight, not action-column buttons: subscriber-actions.tsx keeps the three
 * row weights tests/unit/button-vocabulary.test.ts holds every action column
 * to.
 *
 * The keyboard contract is the menu-button one: arrows move between items
 * (wrapping), Home/End jump, Escape closes and hands focus back to the
 * trigger, Tab closes and lets the browser move on.
 */
export function SimulateMenu({
  simulations,
  disabled,
  triggerRef: givenTriggerRef,
}: {
  simulations: Simulation[];
  disabled: boolean;
  /**
   * The Simulate button itself, for a row whose simulation opens its own
   * inline form (Advance to date…): dismissing that form hands focus back
   * here, where the menu left it.
   */
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const ownTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = givenTriggerRef ?? ownTriggerRef;
  const panelRef = useRef<HTMLSpanElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [placement, setPlacement] = useState<PanelPlacement | null>(null);
  const idBase = useId();
  const menuId = `${idBase}-menu`;
  const noteId = `${idBase}-note`;

  const close = useCallback(() => {
    setOpen(false);
    setPlacement(null);
  }, []);

  useOutsideClick(wrapRef, close);

  /**
   * Right edge under the trigger's right edge (the Actions column is the
   * table's last), clamped into the viewport; below the trigger when the
   * panel fits there, otherwise on whichever side has more room, scrolling
   * inside itself if neither side holds it.
   */
  const place = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const rect = trigger.getBoundingClientRect();
    const area = visibleArea(trigger);
    if (
      rect.bottom <= area.top ||
      rect.top >= area.bottom ||
      rect.right <= area.left ||
      rect.left >= area.right
    ) {
      // The trigger scrolled out of sight: a panel left floating would point
      // at nothing. Focus goes back to it only if it was in the panel, so a
      // wheel scroll never yanks the page.
      const hadFocus = panel.contains(document.activeElement);
      close();
      if (hadFocus) trigger.focus({ preventScroll: true });
      return;
    }
    const width = panel.offsetWidth;
    const height = panel.scrollHeight;
    const left = Math.min(
      Math.max(rect.right - width, VIEWPORT_GUTTER),
      window.innerWidth - VIEWPORT_GUTTER - width,
    );
    const below =
      window.innerHeight - rect.bottom - PANEL_GAP - VIEWPORT_GUTTER;
    const above = rect.top - PANEL_GAP - VIEWPORT_GUTTER;
    setPlacement(
      height <= below || below >= above
        ? { left, top: rect.bottom + PANEL_GAP, maxHeight: below }
        : {
            left,
            bottom: window.innerHeight - rect.top + PANEL_GAP,
            maxHeight: above,
          },
    );
  }, [close]);

  // Placed before paint, so the panel never flashes at the wrong spot; kept
  // with the trigger while the viewport, the dashboard or the table scrolls.
  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);

  // Roving focus: an open menu owns the focus, so the arrow keys have
  // something to move and Escape has somewhere to come back from. Waits for
  // the first placement, because the unplaced panel is `invisible` and a
  // hidden element cannot take focus; a re-placement while scrolling is not
  // a reason to move focus again.
  const placed = placement !== null;
  useEffect(() => {
    if (open && placed) itemRefs.current[activeIndex]?.focus();
  }, [open, placed, activeIndex]);

  // The items can change under an open menu: a trial ending by webhook
  // swaps Renew now for End trial in the live refresh. The
  // focused item may be gone and `activeIndex` past the end, which leaves
  // the menu open with nothing focused in it, so arrows and Escape do
  // nothing. It closes to its button instead, where Escape would have put
  // the user (#1096). Keyed on the labels, not the array, which the row
  // rebuilds on every render. Closed while rendering, the way the row
  // reconciles a new planId, so the stale panel never paints; the effect
  // then moves focus, and only from the body, where the unmounted item
  // left it: focus anywhere else was the developer's move.
  const itemsKey = simulations.map((sim) => sim.label).join("\n");
  const [shownItems, setShownItems] = useState(itemsKey);
  const [closedByItems, setClosedByItems] = useState(0);
  if (itemsKey !== shownItems) {
    setShownItems(itemsKey);
    if (open) {
      setOpen(false);
      setPlacement(null);
      setClosedByItems((count) => count + 1);
    }
  }
  useEffect(() => {
    if (closedByItems === 0) return;
    const active = document.activeElement;
    if (active === null || active === document.body) {
      triggerRef.current?.focus();
    }
  }, [closedByItems]);

  function closeToTrigger() {
    close();
    triggerRef.current?.focus();
  }

  function openAt(index: number) {
    setActiveIndex(index);
    setOpen(true);
  }

  function onTriggerKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      openAt(0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      openAt(simulations.length - 1);
    }
  }

  function onMenuKeyDown(e: ReactKeyboardEvent<HTMLSpanElement>) {
    const last = simulations.length - 1;
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        closeToTrigger();
        break;
      case "ArrowDown":
        e.preventDefault();
        setActiveIndex((i) => (i === last ? 0 : i + 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActiveIndex((i) => (i === 0 ? last : i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        e.preventDefault();
        setActiveIndex(last);
        break;
      case "Tab":
        // Tabbing out of a menu closes it, but the focus move is the
        // browser's: don't fight it by pulling focus back to the trigger.
        close();
        break;
    }
  }

  // Items are numbered after grouping, so the arrows, Home and End walk them
  // in the order they are painted whatever order the caller passed.
  let painted = 0;
  const groups = SIMULATION_GROUPS.map((group) => ({
    group,
    items: simulations
      .filter((sim) => sim.group === group)
      .map((sim) => ({ sim, index: painted++ })),
  })).filter(({ items }) => items.length > 0);

  return (
    <span className="inline-flex" ref={wrapRef}>
      <Button
        ref={triggerRef}
        onClick={() => (open ? close() : openAt(0))}
        onKeyDown={onTriggerKeyDown}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        variant="default"
        size="sm"
      >
        Simulate <span aria-hidden>▾</span>
      </Button>
      {open && (
        // The panel is the box; the menu inside it is the widget. A `menu`
        // may own nothing but menu items and groups, so the note sits out
        // here and reaches the menu through aria-describedby, the same split
        // as the header's sandbox-menu.tsx.
        <span
          ref={panelRef}
          style={
            placement
              ? {
                  left: placement.left,
                  top: placement.top,
                  bottom: placement.bottom,
                  maxHeight: placement.maxHeight,
                }
              : undefined
          }
          className={`overlay-enter fixed z-50 block w-96 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-left shadow-xl ${
            placement ? "visible" : "invisible left-0 top-0"
          }`}
        >
          <span
            id={noteId}
            className="block px-3 pb-1.5 pt-1 text-[11px] text-violet-300/90"
          >
            Offline only. Fakes time passing and fires PayPal&apos;s webhooks.
          </span>
          <span
            id={menuId}
            role="menu"
            aria-label="Simulate"
            aria-describedby={noteId}
            onKeyDown={onMenuKeyDown}
            className="block"
          >
            {groups.map(({ group, items }) => (
              // Rules, not headings, between groups: every label already
              // says what it does, and four headings cost the panel 96px it
              // does not have in a 720px window. The group keeps its name
              // for a screen reader.
              <span
                key={group}
                role="group"
                aria-label={group}
                className="block border-t border-zinc-800 py-1 last:pb-0"
              >
                {items.map(({ sim, index }) => {
                  const select = () => {
                    closeToTrigger();
                    sim.onSelect();
                  };
                  const descriptionId = `${idBase}-${index}-description`;
                  return (
                    // The row is the box, the button its label: the split the
                    // header's sandbox-menu.tsx uses. With the description
                    // inside the button, axe 4.14 measured it as part of the
                    // item's visible label, which the short name then failed
                    // (label-content-name-mismatch, WCAG 2.5.3). The tint and
                    // the ring move out here with the hit area. The ring is
                    // drawn inside the box: the panel scrolls when the
                    // viewport is short, and a scroller clips an outline
                    // drawn outside its children.
                    <span
                      key={sim.label}
                      role="none"
                      className="block rounded-md hover:bg-zinc-800 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-blue-500"
                    >
                      <Button
                        ref={(el) => {
                          itemRefs.current[index] = el;
                        }}
                        role="menuitem"
                        tabIndex={index === activeIndex ? 0 : -1}
                        onClick={select}
                        disabled={disabled}
                        aria-describedby={descriptionId}
                        variant="ghost"
                        size="none"
                        className="flex w-full justify-start rounded-md px-3 pt-1.5 text-left focus-visible:outline-none"
                      >
                        <span
                          className={`text-xs font-medium ${
                            sim.destructive ? "text-red-400" : "text-zinc-200"
                          }`}
                        >
                          {sim.label}
                        </span>
                      </Button>
                      <span
                        id={descriptionId}
                        // Visible, and read out as the item's DESCRIPTION,
                        // but not a member of the menu's own tree: a screen
                        // reader that met it there as well would announce it
                        // twice. `aria-describedby` reads a directly
                        // referenced hidden element by design.
                        aria-hidden
                        // The rest of the hit area, forwarded rather than
                        // left to bubble so one press is one simulation.
                        // Keyboard users never need it: the button is still
                        // the only focusable thing in the row.
                        onClick={disabled ? undefined : select}
                        className={`block px-3 pb-1.5 pt-0.5 text-[11px] text-zinc-400 [overflow-wrap:anywhere] ${
                          disabled ? "cursor-wait opacity-50" : "cursor-pointer"
                        }`}
                      >
                        {sim.description}
                      </span>
                    </span>
                  );
                })}
              </span>
            ))}
          </span>
        </span>
      )}
    </span>
  );
}
