"use client";

import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useCallback,
} from "react";
import { useProgressNavigation } from "@/components/layout/navigation-progress";
import type { SearchItem } from "@/app/api/paypal-emulator/search/route";
import type { SyncStatus } from "@/lib/sync-status";
import { navItems } from "@/components/layout/nav-items";
import {
  SETTINGS_SECTIONS,
  settingsTabLabel,
} from "@/app/dashboard/settings/tabs";
import {
  commandActionsForMode,
  commandOutcome,
  resourceForEvent,
  type CommandActionDef,
  type CommandOutcome,
  type PayPalEmulatorMode,
} from "@/lib/command-actions";
import { useToast } from "@/components/ui/toast";
import { startTunnel, stopTunnel } from "@/app/actions/tunnel";
import { startPollingAction, stopPollingAction } from "@/app/actions/poller";
import {
  enterSandboxSnapshot,
  loadMockData,
  switchToSandbox,
  syncAll,
} from "@/app/actions/sync";
import {
  sandboxCreateOrder,
  sandboxFireMockWebhook,
} from "@/app/actions/sandbox";
import { runJourneyAction } from "@/app/actions/journey";
import { applyCatalogAction } from "@/app/actions/catalog";
import { lockScroll, trapTabTarget } from "@/lib/focus-trap";
import { inspectHref, isInspectableId } from "@/lib/inspect-id";
import { SectionLabel } from "@/components/ui/section-label";

// ─── Icons ───────────────────────────────────────────────────────────────────

export function IconSearch() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle
        cx="6.5"
        cy="6.5"
        r="4.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M10 10l3.5 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconArrow() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M3 8h10M9 4l4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Item model ────────────────────────────────────────────────────────────────

/** The groups, in the order they render. */
type PaletteGroup = "Pages" | "Settings" | "Actions" | "Records" | "Inspect";

/** The badge each record type wears — the page/action badges are fixed. */
const RECORD_TYPE_LABELS: Record<string, string> = {
  order: "Order",
  transaction: "Transaction",
  event: "Webhook Event",
  subscriber: "Subscriber",
};

/**
 * One row in the palette. Pages and records navigate; actions run a Server
 * Action. `search` is the pre-lowercased haystack the query filters on.
 */
type PaletteItem =
  | {
      key: string;
      group: "Pages";
      badge: string;
      label: string;
      sub: string;
      href: string;
      /** The keyboard "go to" letter (#102), rendered as the `g <letter>` hint. */
      shortcut: string;
      search: string;
    }
  | {
      key: string;
      group: "Settings" | "Records" | "Inspect";
      badge: string;
      label: string;
      sub: string;
      href: string;
      search: string;
    }
  | {
      key: string;
      group: "Actions";
      badge: string;
      label: string;
      sub: string;
      def: CommandActionDef;
      search: string;
    };

/** Cap on records SHOWN (the index itself is capped at 500/source server-side). */
const MAX_RECORDS_SHOWN = 8;

const LISTBOX_ID = "command-palette-results";
const optionId = (i: number) => `command-palette-option-${i}`;

/** The order the groups render in. */
const GROUP_ORDER: readonly PaletteGroup[] = [
  "Pages",
  "Settings",
  "Actions",
  "Records",
];

// ─── Building the index ──────────────────────────────────────────────────────

/**
 * The lowercased text a query filters on. Also folds the PayPal separators
 * (`.`, `_`, `-`) to spaces, so typing "capture completed" finds
 * PAYMENT.CAPTURE.COMPLETED — the acceptance query — while the dotted form
 * still matches verbatim (both are kept).
 */
function haystack(...parts: string[]): string {
  const raw = parts.join(" ").toLowerCase();
  return `${raw} ${raw.replace(/[._-]+/g, " ")}`;
}

/** Pages from the ONE nav definition, so their labels match the rail. */
function pageItems(): PaletteItem[] {
  return navItems.map((item) => ({
    key: `page-${item.key}`,
    group: "Pages",
    badge: "Page",
    label: item.label,
    sub: item.group ? `${item.group} · ${item.href}` : item.href,
    href: item.href,
    shortcut: item.shortcut,
    search: haystack(item.label, item.href, item.key),
  }));
}

/**
 * The Settings page's sections, from the ONE table that also owns their
 * anchors and which tab mounts them (app/dashboard/settings/tabs.ts).
 *
 * Settings shows one tab's panel at a time, so its other sections are not in
 * the page's text at all: ⌘F for "Reset all data", "Chaos" or "Cassette" on
 * the default tab finds nothing, and neither did ⌘K before these rows
 * existed. Each one deep-links to `?tab=…#anchor`, which selects the owning
 * tab and scrolls to the section — the same URL the tabs themselves use.
 */
function settingsSectionItems(): PaletteItem[] {
  return SETTINGS_SECTIONS.map((section) => ({
    key: `settings-${section.anchor}`,
    group: "Settings",
    badge: "Setting",
    label: section.label,
    sub: `Settings · ${settingsTabLabel(section.tab)}`,
    href: `/dashboard/settings?tab=${section.tab}#${section.anchor}`,
    search: haystack(
      section.label,
      section.keywords,
      section.anchor,
      "settings",
    ),
  }));
}

/** Actions offered in the current mode; empty until the mode is known. */
function actionItems(mode: PayPalEmulatorMode | null): PaletteItem[] {
  if (!mode) return [];
  return commandActionsForMode(mode).map((def) => ({
    key: `action-${def.id}`,
    group: "Actions",
    badge: "Action",
    label: def.label,
    sub: def.sub,
    def,
    search: haystack(def.label, def.sub, def.keywords ?? ""),
  }));
}

/** Records straight from the search index. */
function recordItems(records: SearchItem[]): PaletteItem[] {
  return records.map((r) => ({
    key: `record-${r.type}-${r.id}`,
    group: "Records",
    badge: RECORD_TYPE_LABELS[r.type] ?? r.type,
    label: r.label,
    sub: r.sub,
    href: r.href,
    search: haystack(r.id, r.label, r.sub),
  }));
}

/**
 * The fallthrough for a pasted id the index does not hold (#1223): one row
 * that opens the object inspector, which looks the id up in every store
 * and the request log. Offered only for a value shaped like an id (the
 * inspector's own pattern, so a query with a space or a slash gets none)
 * and only once nothing else matched, so a record the index does hold is
 * shown as itself rather than behind a lookup.
 */
function inspectItem(id: string): PaletteItem {
  return {
    key: "inspect",
    group: "Inspect",
    badge: "Inspect",
    label: `Inspect ${id}`,
    sub: "Find the payment, subscription, invoice, payout, dispute or webhook delivery with this id",
    href: inspectHref(id),
    search: "",
  };
}

// ─── Running an action ─────────────────────────────────────────────────────────

/**
 * Call the Server Action a command names and hand its raw result to
 * {@link commandOutcome}, which owns every message, link and refusal string.
 *
 * This function is deliberately nothing but await-and-tag: the switch is
 * exhaustive over CommandActionName, so a new registry verb is a compile error
 * until it is wired, while the interpretation stays in lib/command-actions.ts
 * where unit tests can reach it without a browser.
 */
async function runCommandAction(
  def: CommandActionDef,
  records: SearchItem[],
): Promise<CommandOutcome> {
  switch (def.action) {
    case "startTunnel":
      return commandOutcome(def, {
        kind: "tunnel",
        state: await startTunnel(),
      });
    case "stopTunnel":
      return commandOutcome(def, { kind: "tunnel", state: await stopTunnel() });
    case "startPollingAction":
      return commandOutcome(def, {
        kind: "poller",
        state: await startPollingAction(),
      });
    case "stopPollingAction":
      return commandOutcome(def, {
        kind: "poller",
        state: await stopPollingAction(),
      });
    case "syncAll":
      return commandOutcome(def, {
        kind: "sync",
        result: await syncAll("manual"),
      });
    case "switchToSandbox":
      return commandOutcome(def, {
        kind: "sync",
        result: await switchToSandbox(),
      });
    case "enterSandboxSnapshot":
      return commandOutcome(def, {
        kind: "sync",
        result: await enterSandboxSnapshot(),
      });
    case "loadMockData":
      await loadMockData();
      return commandOutcome(def, { kind: "void" });
    case "sandboxCreateOrder": {
      const params =
        def.params?.kind === "createOrder"
          ? def.params
          : { amount: "10.00", currency: "USD", intent: "CAPTURE" as const };
      return commandOutcome(def, {
        kind: "sandbox",
        result: await sandboxCreateOrder(
          params.amount,
          params.currency,
          params.intent,
        ),
      });
    }
    case "sandboxFireMockWebhook": {
      const eventType =
        def.params?.kind === "fireEvent" ? def.params.eventType : "";
      return commandOutcome(def, {
        kind: "sandbox",
        result: await sandboxFireMockWebhook(
          eventType,
          resourceForEvent(eventType, records),
        ),
      });
    }
    case "runJourneyAction": {
      const journeyId =
        def.params?.kind === "journey" ? def.params.journeyId : "";
      return commandOutcome(def, {
        kind: "journey",
        result: await runJourneyAction(journeyId),
      });
    }
    case "applyCatalogAction":
      return commandOutcome(def, {
        kind: "catalog",
        result: await applyCatalogAction(),
      });
  }
}

// ─── The palette ───────────────────────────────────────────────────────────────

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const { navigate } = useProgressNavigation();
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // null while loading — the index is fetched fresh on every open so results
  // always match the data on screen (synced real data, or samples offline).
  const [records, setRecords] = useState<SearchItem[] | null>(null);
  // The index could not be built, as opposed to being empty. Pages and
  // actions still work without it, so the palette stays open and says which
  // half is missing rather than silently offering nothing to search (#182).
  const [indexFailed, setIndexFailed] = useState(false);
  // The mode gates which actions are offered; null until the status arrives.
  const [mode, setMode] = useState<PayPalEmulatorMode | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/paypal-emulator/search")
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as SearchItem[];
      })
      .then((items) => {
        if (!cancelled) setRecords(items);
      })
      .catch(() => {
        if (cancelled) return;
        setRecords([]);
        setIndexFailed(true);
      });
    fetch("/api/paypal-emulator/sync-status")
      .then((res) => res.json() as Promise<SyncStatus>)
      .then((status) => {
        // The sandbox snapshot (#292) is offered only the verb that leaves
        // it, so it is its own mode here although the status calls it
        // "sandbox" (the rows are the sandbox app's).
        if (!cancelled) setMode(status.snapshot ? "snapshot" : status.mode);
      })
      .catch(() => {
        // Leave mode null — actions stay hidden rather than guess a mode and
        // offer a verb the server would refuse.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Through the progress provider, not `router.push` directly: this palette
  // unmounts on the next line, so a transition held here would end with it
  // and a slow page would get no feedback at all (#1200).
  const go = useCallback(
    (href: string) => {
      onClose();
      navigate(href);
    },
    [onClose, navigate],
  );

  const runAction = useCallback(
    (def: CommandActionDef) => {
      onClose();
      // The palette unmounts on close; the toast host stays mounted (it lives
      // in app/dashboard/layout.tsx), so reporting after close is safe.
      runCommandAction(def, records ?? [])
        .then((outcome) =>
          outcome.ok
            ? toast.success(outcome.message, { link: outcome.link })
            : toast.error(outcome.message),
        )
        .catch((err: unknown) =>
          toast.error(
            err instanceof Error ? err.message : "The action failed.",
          ),
        );
    },
    [onClose, records, toast],
  );

  // The full index, rebuilt when its inputs change. Pages and Settings
  // sections are static; actions depend on the mode; records on the fetch.
  const index = useMemo(
    () => [
      ...pageItems(),
      ...settingsSectionItems(),
      ...actionItems(mode),
      ...recordItems(records ?? []),
    ],
    [mode, records],
  );

  // Filtered, grouped, and flattened into the order the listbox renders. An
  // empty query shows just the Pages, so ⌘K → arrows works before typing.
  // A query nothing matches gets the inspect fallthrough when it is shaped
  // like an id, once the record index has answered: before that, a record
  // the index holds could still match it.
  const results = useMemo(() => {
    const typed = query.trim();
    const q = typed.toLowerCase();
    const matches =
      q.length === 0
        ? index.filter((item) => item.group === "Pages")
        : index.filter((item) => item.search.includes(q));
    if (matches.length === 0 && records !== null && isInspectableId(typed)) {
      return [inspectItem(typed)];
    }

    const flat: PaletteItem[] = [];
    for (const group of GROUP_ORDER) {
      const inGroup = matches.filter((item) => item.group === group);
      flat.push(
        ...(group === "Records"
          ? inGroup.slice(0, MAX_RECORDS_SHOWN)
          : inGroup),
      );
    }
    return flat;
  }, [query, index, records]);

  // The index of the first row of each group in `results`, so a heading can be
  // rendered before it.
  const groupStart = useMemo(() => {
    const starts: Partial<Record<PaletteGroup, number>> = {};
    results.forEach((item, i) => {
      if (starts[item.group] === undefined) starts[item.group] = i;
    });
    return starts;
  }, [results]);

  // Reset the highlight whenever the query changes. Adjusting state during
  // render (not in an effect) avoids an extra render pass.
  const [prevQuery, setPrevQuery] = useState(query);
  if (query !== prevQuery) {
    setPrevQuery(query);
    setActive(0);
  }

  const activate = useCallback(
    (item: PaletteItem) => {
      if (item.group === "Actions") runAction(item.def);
      else go(item.href);
    },
    [runAction, go],
  );

  // Focus the input on open; restore focus to the trigger on close. The page
  // behind the backdrop is pinned for as long as the palette is mounted —
  // scrolling it would move a page the palette is about to navigate away from.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const unlockScroll = lockScroll(document.body);
    return () => {
      unlockScroll();
      previouslyFocused?.focus();
    };
  }, []);

  // An Effect Event, not a listener re-subscribed whenever `results` change:
  // a re-subscription runs in a passive effect AFTER the commit, so a key
  // pressed between the two reached the previous render's `results`. That
  // gap is real here because records and the mode load on separate fetches:
  // with records in and the mode not, a record is first; the mode then puts
  // the action first, and an Enter in that gap opened the record the screen
  // no longer showed first (#486). React updates an Effect Event during the
  // commit itself, so a key always acts on what is on screen.
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === "Escape") {
      onClose();
      return;
    }
    // Keep Tab inside the dialog — without this it escapes into the page
    // behind the backdrop. The cycle comes from lib/focus-trap so a result
    // row that grows a link or a select stays inside it.
    if (e.key === "Tab" && panelRef.current) {
      const next = trapTabTarget(
        panelRef.current,
        document.activeElement,
        e.shiftKey,
      );
      if (next) {
        e.preventDefault();
        next.focus();
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, results.length - 1));
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    }
    if (e.key === "Enter" && results[active]) {
      e.preventDefault();
      activate(results[active]);
    }
  });

  // Passed straight to the listener, as react.dev's useEffectEvent "event
  // listener with latest values" example does; the hooks lint rule allows an
  // Effect Event referenced inside an Effect. An Effect Event's identity
  // changes every render, so add and remove must use the one this Effect
  // closed over, which the `[]` deps guarantee.
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const loading = records === null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
      {/* Backdrop */}
      <div
        className="overlay-fade absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Panel */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search pages, actions, and records"
        className="modal-enter relative z-10 w-full max-w-xl overflow-hidden rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl"
      >
        {/* Input */}
        <div className="flex items-center gap-3 border-b border-zinc-800 px-4 py-3">
          <span className="text-zinc-500">
            <IconSearch />
          </span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search pages, actions, payments, events…"
            // Arrow keys move a highlight the input never leaves, so the
            // relationship has to be spelled out: combobox + listbox +
            // aria-activedescendant is what tells a screen reader which
            // result Enter would open.
            role="combobox"
            aria-label="Search pages, actions, and records"
            aria-autocomplete="list"
            aria-expanded={results.length > 0}
            aria-controls={results.length > 0 ? LISTBOX_ID : undefined}
            aria-activedescendant={
              results.length > 0 ? optionId(active) : undefined
            }
            className="flex-1 bg-transparent font-mono text-sm text-zinc-200 placeholder:text-zinc-400 focus:outline-none"
          />
          <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-400">
            esc
          </kbd>
        </div>

        {/* The index is one of three sources; when it is the one that failed,
            pages and actions are still listed below, so this line says what
            is missing rather than the whole palette pretending to be empty. */}
        {indexFailed && (
          <p
            role="status"
            className="border-b border-zinc-800 px-4 py-2 text-xs text-amber-400"
          >
            Search unavailable: pages and actions only.
          </p>
        )}

        {/* The list changing length is the only answer a query gets; sighted
            users read it, so announce it too. */}
        <p aria-live="polite" className="sr-only">
          {query.trim().length === 0
            ? ""
            : loading
              ? "Loading results"
              : `${results.length} result${results.length === 1 ? "" : "s"}`}
        </p>

        {/* Results */}
        {results.length > 0 ? (
          <ul
            id={LISTBOX_ID}
            role="listbox"
            aria-label="Command palette results"
            className="max-h-96 overflow-y-auto py-2"
          >
            {results.map((item, i) => (
              // role="presentation" on the <li>: a listbox owns options, and
              // an intervening listitem breaks that ownership — the option is
              // then a child of nothing a screen reader will read as a list
              // (axe: aria-required-children, aria-required-parent, listitem).
              // The <li> stays because a <ul> may only contain <li>; stripping
              // its role hands the option straight to the listbox.
              <li key={item.key} role="presentation">
                {groupStart[item.group] === i && (
                  <SectionLabel
                    as="p"
                    role="presentation"
                    className="px-4 pb-1 pt-2 text-[10px] font-medium"
                  >
                    {item.group}
                  </SectionLabel>
                )}
                <div
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === active}
                  onClick={() => activate(item)}
                  onMouseEnter={() => setActive(i)}
                  className={`flex w-full cursor-pointer items-center justify-between px-4 py-2.5 text-left transition-colors ${
                    i === active ? "bg-zinc-800" : "hover:bg-zinc-800/50"
                  }`}
                >
                  <div className="min-w-0">
                    <span className="mr-2 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                      {item.badge}
                    </span>
                    <span className="font-mono text-sm text-zinc-200">
                      {item.label}
                    </span>
                    <p className="mt-0.5 truncate text-xs text-zinc-400">
                      {item.sub}
                    </p>
                  </div>
                  {i === active ? (
                    <span className="text-zinc-500">
                      <IconArrow />
                    </span>
                  ) : item.group === "Pages" ? (
                    <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                      g {item.shortcut}
                    </kbd>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="px-4 py-8 text-center text-sm text-zinc-400">
            {loading ? (
              "Loading your data…"
            ) : (
              <>
                No results for{" "}
                <span className="font-mono text-zinc-400">
                  &quot;{query}&quot;
                </span>
              </>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center gap-4 border-t border-zinc-800 px-4 py-2">
          <span className="flex items-center gap-1 text-xs text-zinc-400">
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 font-mono text-[10px]">
              ↑
            </kbd>
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 font-mono text-[10px]">
              ↓
            </kbd>
            navigate
          </span>
          <span className="flex items-center gap-1 text-xs text-zinc-400">
            <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1.5 font-mono text-[10px]">
              ↵
            </kbd>
            open / run
          </span>
        </div>
      </div>
    </div>
  );
}
