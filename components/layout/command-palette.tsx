"use client";

import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { SearchItem } from "@/app/api/studio/search/route";
import type { SyncStatus } from "@/app/api/studio/sync-status/route";
import { navItems } from "@/components/layout/nav-items";
import {
  commandActionsForMode,
  type CommandActionDef,
  type StudioMode,
} from "@/lib/command-actions";
import { useToast, type ToastLink } from "@/components/ui/toast";
import type { SandboxResource, SandboxResult } from "@/app/actions/sandbox";
import { startTunnel, stopTunnel } from "@/app/actions/tunnel";
import { startPollingAction, stopPollingAction } from "@/app/actions/poller";
import { syncAll, switchToSandbox, loadMockData } from "@/app/actions/sync";
import {
  sandboxCreateOrder,
  sandboxFireMockWebhook,
} from "@/app/actions/sandbox";
import { runJourneyAction } from "@/app/actions/journey";
import { applyCatalogAction } from "@/app/actions/catalog";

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

/** The three groups, in the order they render. */
type PaletteGroup = "Pages" | "Actions" | "Records";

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
      /** The keyboard "go to" shortcut, when #102 has added one. */
      shortcut?: string;
      search: string;
    }
  | {
      key: string;
      group: "Records";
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
const GROUP_ORDER: readonly PaletteGroup[] = ["Pages", "Actions", "Records"];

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
  return navItems.map((item) => {
    // #102 adds `shortcut` to NavItem; read it without depending on that shape.
    const shortcut =
      "shortcut" in item && typeof item.shortcut === "string"
        ? item.shortcut
        : undefined;
    return {
      key: `page-${item.key}`,
      group: "Pages",
      badge: "Page",
      label: item.label,
      sub: item.group ? `${item.group} · ${item.href}` : item.href,
      href: item.href,
      shortcut,
      search: haystack(item.label, item.href, item.key),
    };
  });
}

/** Actions offered in the current mode; empty until the mode is known. */
function actionItems(mode: StudioMode | null): PaletteItem[] {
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

// ─── Running an action ─────────────────────────────────────────────────────────

/** The normalised result the palette toasts, optionally with a destination. */
interface ActionOutcome {
  ok: boolean;
  message: string;
  /** Where the action's result lives, surfaced as a toast link (#114). */
  link?: ToastLink;
}

/** Success/failure of a SandboxResult, with its headline. */
function sandboxOutcome(
  result: SandboxResult,
  headline: string,
): ActionOutcome {
  return result.success
    ? { ok: true, message: headline }
    : { ok: false, message: result.error ?? `${headline} failed` };
}

/**
 * Seed a fire-event with a real record so the developer's handler can look up
 * something it already stored — the "preseeded resource" the Sandbox page's
 * picker provides, chosen here from the search index by event family.
 */
function resourceForEvent(
  eventType: string,
  records: SearchItem[],
): SandboxResource | undefined {
  // Subscription events want a subscriber; everything else wants an order.
  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    const sub = records.find((r) => r.type === "subscriber");
    return sub ? { id: sub.id, type: "subscription" } : undefined;
  }
  const order = records.find(
    (r) => r.type === "order" || r.type === "transaction",
  );
  return order ? { id: order.id, type: "order" } : undefined;
}

/**
 * Invoke the Server Action a command names and normalise its varied result
 * into {ok, message}. The switch is exhaustive over CommandActionName, so a
 * new registry action is a compile error until it is handled here.
 */
async function runCommandAction(
  def: CommandActionDef,
  records: SearchItem[],
): Promise<ActionOutcome> {
  switch (def.action) {
    case "startTunnel": {
      const state = await startTunnel();
      if (state.error) return { ok: false, message: state.error };
      if (state.active) return { ok: true, message: "Webhook tunnel enabled." };
      if (state.reconnecting)
        return { ok: true, message: "Webhook tunnel reconnecting…" };
      return { ok: false, message: "The tunnel is unavailable." };
    }
    case "stopTunnel": {
      await stopTunnel();
      return { ok: true, message: "Webhook tunnel stopped." };
    }
    case "startPollingAction": {
      const state = await startPollingAction();
      if (state.lastError) return { ok: false, message: state.lastError };
      return state.active
        ? { ok: true, message: "Poll-mode relay started." }
        : { ok: false, message: "Poll mode did not start." };
    }
    case "stopPollingAction": {
      await stopPollingAction();
      return { ok: true, message: "Poll-mode relay stopped." };
    }
    case "syncAll": {
      const result = await syncAll();
      return result.success
        ? { ok: true, message: "Synced real PayPal data." }
        : { ok: false, message: result.error ?? "Sync failed." };
    }
    case "switchToSandbox": {
      const result = await switchToSandbox();
      return result.success
        ? { ok: true, message: "Switched to Sandbox mode." }
        : { ok: false, message: result.error ?? "Could not switch mode." };
    }
    case "loadMockData": {
      await loadMockData();
      return {
        ok: true,
        message:
          def.id === "sample-reload"
            ? "Sample data reloaded."
            : "Switched to offline mode.",
      };
    }
    case "sandboxCreateOrder": {
      const params =
        def.params?.kind === "createOrder"
          ? def.params
          : { amount: "10.00", currency: "USD", intent: "CAPTURE" as const };
      const result = await sandboxCreateOrder(
        params.amount,
        params.currency,
        params.intent,
      );
      const orderId = result.meta?.orderId;
      const outcome = sandboxOutcome(
        result,
        orderId ? `Order created — ${orderId}` : "Order created.",
      );
      if (outcome.ok && orderId) {
        outcome.link = {
          href: `/dashboard/payments/${encodeURIComponent(orderId)}`,
          label: "View order",
        };
      }
      return outcome;
    }
    case "sandboxFireMockWebhook": {
      const eventType =
        def.params?.kind === "fireEvent" ? def.params.eventType : "";
      const result = await sandboxFireMockWebhook(
        eventType,
        resourceForEvent(eventType, records),
      );
      const fired = sandboxOutcome(result, `Fired ${eventType}.`);
      if (fired.ok) {
        fired.link = { href: "/dashboard/webhooks", label: "View feed" };
      }
      return fired;
    }
    case "runJourneyAction": {
      const journeyId =
        def.params?.kind === "journey" ? def.params.journeyId : "";
      const result = await runJourneyAction(journeyId);
      return result.success
        ? {
            ok: true,
            message: `Journey complete: ${result.steps.length} steps.`,
            link: { href: "/dashboard/webhooks", label: "View feed" },
          }
        : { ok: false, message: result.error ?? "Journey failed." };
    }
    case "applyCatalogAction": {
      const result = await applyCatalogAction();
      if (!result.success)
        return { ok: false, message: result.error ?? "Catalog apply failed." };
      if (result.blocked)
        return {
          ok: false,
          message: "Catalog apply blocked by immutable changes.",
        };
      return {
        ok: true,
        message: `Catalog applied — ${result.applied?.length ?? 0} change(s).`,
        link: { href: "/dashboard/catalog", label: "View catalog" },
      };
    }
  }
}

// ─── The palette ───────────────────────────────────────────────────────────────

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // null while loading — the index is fetched fresh on every open so results
  // always match the data on screen (synced real data, or samples offline).
  const [records, setRecords] = useState<SearchItem[] | null>(null);
  // The mode gates which actions are offered; null until the status arrives.
  const [mode, setMode] = useState<StudioMode | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/studio/search")
      .then((res) => res.json() as Promise<SearchItem[]>)
      .then((items) => {
        if (!cancelled) setRecords(items);
      })
      .catch(() => {
        if (!cancelled) setRecords([]);
      });
    fetch("/api/studio/sync-status")
      .then((res) => res.json() as Promise<SyncStatus>)
      .then((status) => {
        if (!cancelled) setMode(status.mode);
      })
      .catch(() => {
        // Leave mode null — actions stay hidden rather than guess a mode and
        // offer a verb the server would refuse.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const go = useCallback(
    (href: string) => {
      onClose();
      router.push(href);
    },
    [onClose, router],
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

  // The full index, rebuilt when its inputs change. Pages are static; actions
  // depend on the mode; records on the fetch.
  const index = useMemo(
    () => [...pageItems(), ...actionItems(mode), ...recordItems(records ?? [])],
    [mode, records],
  );

  // Filtered, grouped, and flattened into the order the listbox renders. An
  // empty query shows just the Pages, so ⌘K → arrows works before typing.
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches =
      q.length === 0
        ? index.filter((item) => item.group === "Pages")
        : index.filter((item) => item.search.includes(q));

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
  }, [query, index]);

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

  // Focus the input on open; restore focus to the trigger on close.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => previouslyFocused?.focus();
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      // Keep Tab inside the dialog — without this it escapes into the page
      // behind the backdrop.
      if (e.key === "Tab" && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'button, input, [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length > 0) {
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
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [results, active, onClose, activate]);

  const loading = records === null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Panel */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search pages, actions, and records"
        className="relative z-10 w-full max-w-xl overflow-hidden rounded-xl border border-zinc-700 bg-zinc-900 shadow-2xl"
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
              <li key={item.key}>
                {groupStart[item.group] === i && (
                  <p
                    role="presentation"
                    className="px-4 pb-1 pt-2 text-[10px] font-medium uppercase tracking-widest text-zinc-500"
                  >
                    {item.group}
                  </p>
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
                  ) : item.group === "Pages" && item.shortcut ? (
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
