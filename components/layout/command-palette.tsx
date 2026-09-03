"use client";

import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { SearchItem } from "@/app/api/studio/search/route";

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

// ─── Search overlay ───────────────────────────────────────────────────────────

const TYPE_LABELS: Record<string, string> = {
  order: "Order",
  transaction: "Transaction",
  event: "Webhook Event",
  subscriber: "Subscriber",
};

/** Ids wiring the input's combobox semantics to the result list. */
const LISTBOX_ID = "search-results";
const optionId = (i: number) => `search-result-${i}`;

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // null while loading — the index is fetched fresh on every open so results
  // always match the data on screen (synced real data, or samples offline).
  const [index, setIndex] = useState<SearchItem[] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/studio/search")
      .then((res) => res.json() as Promise<SearchItem[]>)
      .then((items) => {
        if (!cancelled) setIndex(items);
      })
      .catch(() => {
        if (!cancelled) setIndex([]);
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

  const results = useMemo(
    () =>
      query.trim().length > 0 && index
        ? index
            .filter(
              (r) =>
                r.id.toLowerCase().includes(query.toLowerCase()) ||
                r.label.toLowerCase().includes(query.toLowerCase()) ||
                r.sub.toLowerCase().includes(query.toLowerCase()),
            )
            .slice(0, 8)
        : [],
    [query, index],
  );

  // Reset the highlighted result whenever the query changes. Adjusting state
  // during render (instead of in an effect) avoids an extra render pass.
  const [prevQuery, setPrevQuery] = useState(query);
  if (query !== prevQuery) {
    setPrevQuery(query);
    setActive(0);
  }

  const panelRef = useRef<HTMLDivElement>(null);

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
        go(results[active].href);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [results, active, onClose, go]);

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
        aria-label="Search payments, events, and subscribers"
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
            placeholder="Search payments, events, subscribers..."
            // Arrow keys move a highlight the input never leaves, so the
            // relationship has to be spelled out: combobox + listbox +
            // aria-activedescendant is what tells a screen reader which
            // result Enter would open.
            role="combobox"
            aria-label="Search payments, events, and subscribers"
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
            : index === null
              ? "Loading results"
              : `${results.length} result${results.length === 1 ? "" : "s"}`}
        </p>

        {/* Results */}
        {results.length > 0 ? (
          <ul
            id={LISTBOX_ID}
            role="listbox"
            aria-label="Search results"
            className="max-h-80 overflow-y-auto py-2"
          >
            {results.map((r, i) => (
              <li
                key={r.id}
                id={optionId(i)}
                role="option"
                aria-selected={i === active}
                onClick={() => go(r.href)}
                onMouseEnter={() => setActive(i)}
                className={`flex w-full cursor-pointer items-center justify-between px-4 py-2.5 text-left transition-colors ${
                  i === active ? "bg-zinc-800" : "hover:bg-zinc-800/50"
                }`}
              >
                <div>
                  <span className="mr-2 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                    {TYPE_LABELS[r.type]}
                  </span>
                  <span className="font-mono text-sm text-zinc-200">
                    {r.label}
                  </span>
                  <p className="mt-0.5 text-xs text-zinc-400">{r.sub}</p>
                </div>
                {i === active && (
                  <span className="text-zinc-500">
                    <IconArrow />
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : query.trim().length > 0 ? (
          <div className="px-4 py-8 text-center text-sm text-zinc-400">
            {index === null ? (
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
        ) : (
          <div className="px-4 py-6">
            <p className="mb-2 text-xs font-medium uppercase tracking-widest text-zinc-400">
              Quick jump
            </p>
            <div className="grid grid-cols-2 gap-1">
              {[
                {
                  label: "Payments",
                  sub: "Orders & transactions",
                  href: "/dashboard/payments",
                },
                {
                  label: "Webhooks",
                  sub: "Event feed",
                  href: "/dashboard/webhooks",
                },
                {
                  label: "Subscriptions",
                  sub: "Plans & subscribers",
                  href: "/dashboard/subscriptions",
                },
                {
                  label: "Sync History",
                  sub: "Sync run history",
                  href: "/dashboard/logs",
                },
              ].map((item) => (
                <button
                  key={item.href}
                  type="button"
                  onClick={() => go(item.href)}
                  className="rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800"
                >
                  <p className="text-sm text-zinc-300">{item.label}</p>
                  <p className="text-xs text-zinc-400">{item.sub}</p>
                </button>
              ))}
            </div>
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
            open
          </span>
        </div>
      </div>
    </div>
  );
}
