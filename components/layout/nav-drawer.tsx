"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { IconX } from "@/components/ui/icons";

/**
 * The dashboard's narrow-viewport navigation (#3).
 *
 * From `md` up the sidebar is a permanent rail and none of this renders. Below
 * `md` that rail costs 14rem of a 390px screen, so it moves into a drawer:
 * the header owns the trigger, this file owns the dialog.
 *
 * Split into a provider + trigger + panel because the two halves live in
 * different subtrees — the button is inside <Header>, the panel is rendered by
 * <Sidebar> next to the desktop rail — and both need the same open state and
 * the same trigger ref (Escape has to put focus back on the button that opened
 * the drawer). The context carries exactly that.
 *
 * Dismissal and focus follow components/ui/route-modal.tsx: focus moves into
 * the dialog on open, Tab cycles inside it, Escape and a click outside close
 * it, and focus returns to the trigger on close.
 */

/** Ties the trigger's aria-controls to the panel it opens. */
const DRAWER_ID = "dashboard-nav-drawer";

/** Tailwind's `md` — the width at which the permanent rail takes over. */
const DESKTOP_QUERY = "(min-width: 48rem)";

interface NavDrawerApi {
  open: boolean;
  toggle: () => void;
  close: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

const NavDrawerContext = createContext<NavDrawerApi | null>(null);

function useNavDrawer(): NavDrawerApi {
  const api = useContext(NavDrawerContext);
  if (!api) {
    throw new Error("NavDrawer parts must render inside <NavDrawerProvider>");
  }
  return api;
}

export function NavDrawerProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const toggle = useCallback(() => setOpen((o) => !o), []);
  const close = useCallback(() => setOpen(false), []);

  const api = useMemo<NavDrawerApi>(
    () => ({ open, toggle, close, triggerRef }),
    [open, toggle, close],
  );

  return (
    <NavDrawerContext.Provider value={api}>
      {children}
    </NavDrawerContext.Provider>
  );
}

/** Hamburger — three rules, no text, so the label is the accessible name. */
function IconMenu() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
      <path
        d="M2.5 4.5h13M2.5 9h13M2.5 13.5h13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * The header's menu button. Hidden from `md` up, where the rail is permanent
 * and there is nothing to open. 44px square — the drawer is a touch target
 * before it is anything else.
 */
export function NavDrawerTrigger() {
  const { open, toggle, triggerRef } = useNavDrawer();

  return (
    <button
      ref={triggerRef}
      type="button"
      onClick={toggle}
      aria-label="Open navigation menu"
      aria-expanded={open}
      aria-controls={DRAWER_ID}
      className="-ml-1.5 flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200 md:hidden"
    >
      <IconMenu />
    </button>
  );
}

/**
 * The drawer itself: the sidebar panel over a backdrop, mounted only while
 * open so the activity feed inside it has no second copy listening for
 * `paypal:synced` the rest of the time.
 */
export function NavDrawer({ children }: { children: React.ReactNode }) {
  const { open, close, triggerRef } = useNavDrawer();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;

    const trigger = triggerRef.current;
    closeButtonRef.current?.focus();

    // The dashboard shell scrolls inside <main>, but the drawer covers the
    // viewport — pin the document so a swipe over the backdrop can't scroll
    // the page underneath it.
    const { body } = document;
    const previousOverflow = body.style.overflow;
    body.style.overflow = "hidden";

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        close();
        return;
      }
      if (e.key === "Tab" && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'button, a[href], input, select, [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener("keydown", onKey);

    // Widening past `md` hands navigation back to the permanent rail; leaving
    // the drawer open would trap focus in a duplicate of it.
    const desktop = window.matchMedia(DESKTOP_QUERY);
    const onDesktop = () => {
      if (desktop.matches) close();
    };
    desktop.addEventListener("change", onDesktop);

    return () => {
      window.removeEventListener("keydown", onKey);
      desktop.removeEventListener("change", onDesktop);
      body.style.overflow = previousOverflow;
      trigger?.focus();
    };
  }, [open, close, triggerRef]);

  if (!open) return null;

  return (
    <>
      <div
        aria-hidden
        onClick={close}
        className="fixed inset-0 z-40 bg-zinc-950/70 backdrop-blur-[2px]"
      />
      <div
        ref={panelRef}
        id={DRAWER_ID}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        // A tap on any link inside navigates — without this the drawer would
        // sit over the page it just opened.
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("a[href]")) close();
        }}
        className="fixed left-0 top-0 z-50 flex h-full w-72 max-w-[85vw] flex-col border-r border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        <button
          ref={closeButtonRef}
          type="button"
          onClick={close}
          aria-label="Close navigation menu"
          className="absolute right-1.5 top-1.5 z-10 flex h-11 w-11 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
        >
          <IconX />
        </button>
        {children}
      </div>
    </>
  );
}
