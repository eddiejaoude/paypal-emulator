"use client";

/**
 * The API Explorer's operation picker: one searchable combobox over every
 * operation in the catalog, grouped by the API family it came from.
 *
 * The ARIA and keyboard behaviour is the command palette's
 * (components/layout/command-palette.tsx), deliberately: combobox +
 * aria-activedescendant is already Studio's answer for "arrow keys move a
 * highlight the text field never leaves", and a second answer on a second
 * surface is what a screen-reader user would have to learn twice. The one
 * difference is where the keys are listened for — on the input rather than on
 * `window`, because this combobox lives in a page rather than in a modal that
 * owns every keypress.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { MODE_LABEL } from "@/lib/mode-copy";
import type {
  CatalogFamily,
  CatalogOperationSummary,
  ExplorerMethod,
} from "@/lib/explorer/types";
import { Input } from "@/components/ui/input";
import { SectionLabel } from "@/components/ui/section-label";

/**
 * Method paint, matched to the API Requests table so one method is one colour
 * across Studio. Never the only carrier of meaning: the chip spells the method
 * out.
 */
export const METHOD_TONE: Record<ExplorerMethod, string> = {
  GET: "bg-zinc-800 text-zinc-300",
  POST: "bg-blue-950 text-blue-400",
  PUT: "bg-amber-950 text-amber-400",
  PATCH: "bg-amber-950 text-amber-400",
  DELETE: "bg-red-950 text-red-400",
};

export function MethodChip({ method }: { method: ExplorerMethod }) {
  return (
    <span
      className={`flex-shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${METHOD_TONE[method]}`}
    >
      {method}
    </span>
  );
}

/**
 * A path template with its `{parameters}` told apart from the fixed segments,
 * because "which part of this do I have to fill in" is the first question a
 * path template raises. `break-all` so a 60-character invoicing path cannot
 * push the page sideways on a phone.
 */
export function OperationPath({
  path,
  className = "",
}: {
  path: string;
  className?: string;
}) {
  const parts = path.split(/(\{[^}]+\})/);
  return (
    <span className={`break-all font-mono ${className}`}>
      {parts.map((part, i) =>
        part.startsWith("{") && part.endsWith("}") ? (
          <span key={`${part}-${i}`} className="text-violet-300">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </span>
  );
}

const LISTBOX_ID = "explorer-operation-results";
const SEARCH_ID = "explorer-operation-search";
const optionId = (i: number) => `explorer-operation-option-${i}`;

/** The text a query is matched against, lowercased once per operation. */
function haystack(
  operation: CatalogOperationSummary,
  familyTitle: string,
): string {
  return [
    operation.method,
    operation.path,
    operation.summary,
    familyTitle,
    ...operation.tags,
  ]
    .join(" ")
    .toLowerCase();
}

interface Row {
  operation: CatalogOperationSummary;
  familyTitle: string;
  search: string;
}

interface Props {
  operations: readonly CatalogOperationSummary[];
  families: readonly CatalogFamily[];
  /** The operation currently loaded in the form, marked in the list. */
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Lets the page's empty state put focus in the search field. */
  inputRef?: React.RefObject<HTMLInputElement | null>;
}

export function OperationPicker({
  operations,
  families,
  selectedId,
  onSelect,
  inputRef,
}: Props) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  // Family titles by key, so a row can be searched and labelled by the API it
  // belongs to rather than by the generated file name.
  const rows = useMemo<Row[]>(() => {
    const titles: Record<string, string> = {};
    for (const family of families) titles[family.key] = family.title;
    return operations.map((operation) => {
      const familyTitle = titles[operation.family] ?? operation.family;
      return {
        operation,
        familyTitle,
        search: haystack(operation, familyTitle),
      };
    });
  }, [operations, families]);

  // Grouped by family in the catalog's own family order, then flattened into
  // the order the listbox renders: `aria-activedescendant` needs one index.
  const { results, groupStart } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches =
      q === "" ? rows : rows.filter((row) => row.search.includes(q));
    const flat: Row[] = [];
    const starts: Record<string, number> = {};
    const grouped = new Set<string>();
    for (const family of families) {
      const inFamily = matches.filter(
        (row) => row.operation.family === family.key,
      );
      if (inFamily.length === 0) continue;
      starts[family.key] = flat.length;
      flat.push(...inFamily);
      grouped.add(family.key);
    }
    // A family the index lists operations for but publishes no family record
    // for: keep the rows rather than drop them silently, under their own key.
    for (const row of matches) {
      if (grouped.has(row.operation.family)) continue;
      if (starts[row.operation.family] === undefined) {
        starts[row.operation.family] = flat.length;
      }
      flat.push(row);
    }
    return { results: flat, groupStart: starts };
  }, [query, rows, families]);

  // Reset the highlight when the query changes. Adjusting state during render
  // rather than in an effect avoids an extra render pass.
  const [prevQuery, setPrevQuery] = useState(query);
  if (query !== prevQuery) {
    setPrevQuery(query);
    setActive(0);
  }

  // 102 rows do not fit the panel, so the highlight has to bring itself into
  // view or arrow-key navigation walks off the bottom of the list.
  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector(`#${optionId(active)}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function choose(id: string) {
    onSelect(id);
    setOpen(false);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setOpen(false);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setActive((index) =>
        event.key === "ArrowDown"
          ? Math.min(index + 1, results.length - 1)
          : Math.max(index - 1, 0),
      );
      return;
    }
    if (event.key === "Enter") {
      const row = open ? results[active] : undefined;
      if (!row) return;
      event.preventDefault();
      choose(row.operation.id);
    }
  }

  const listOpen = open && results.length > 0;

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900">
      <div className="border-b border-zinc-800 px-5 py-4">
        <label
          htmlFor={SEARCH_ID}
          className="block text-xs font-medium text-zinc-400"
        >
          Search operations
        </label>
        <Input
          id={SEARCH_ID}
          ref={inputRef}
          type="text"
          value={query}
          placeholder="orders, POST /v2/checkout, capture…"
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          spellCheck={false}
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listOpen ? LISTBOX_ID : undefined}
          aria-activedescendant={listOpen ? optionId(active) : undefined}
          aria-describedby="explorer-operation-count"
        />
        <p id="explorer-operation-count" className="mt-2 text-xs text-zinc-400">
          {query.trim() === ""
            ? `${operations.length} operations, from PayPal's published API documents. Search by method, path, summary, API or tag.`
            : `${results.length} of ${operations.length} operations match.`}
        </p>
        {/* The list changing length is the only answer a query gets; sighted
            users read the line above, so announce it too. */}
        <p aria-live="polite" className="sr-only">
          {query.trim() === ""
            ? ""
            : `${results.length} operation${results.length === 1 ? "" : "s"} match`}
        </p>
      </div>

      {listOpen ? (
        <ul
          ref={listRef}
          id={LISTBOX_ID}
          role="listbox"
          aria-label="PayPal API operations"
          // Chromium puts scrollable regions in the Tab order. This listbox
          // uses aria-activedescendant, so the input owns keyboard focus; a
          // second stop here is both redundant and removed on blur, which
          // otherwise drops focus on <body>.
          tabIndex={-1}
          className="max-h-80 overflow-y-auto py-2"
        >
          {results.map((row, i) => {
            const { operation } = row;
            const isSelected = operation.id === selectedId;
            return (
              // role="presentation" on the <li>: a listbox owns options, and an
              // intervening listitem breaks that ownership (axe:
              // aria-required-children). The <li> stays because a <ul> may only
              // contain <li>.
              <li key={operation.id} role="presentation">
                {groupStart[operation.family] === i && (
                  <SectionLabel
                    as="p"
                    role="presentation"
                    className="px-5 pb-1 pt-2 text-[10px] font-medium"
                  >
                    {row.familyTitle}
                  </SectionLabel>
                )}
                <button
                  type="button"
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === active}
                  // The input keeps focus: this is a combobox, and a focus
                  // move here would close the list before the click landed.
                  tabIndex={-1}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    choose(operation.id);
                  }}
                  onMouseEnter={() => setActive(i)}
                  className={`block w-full min-w-0 px-5 py-2.5 text-left transition-colors ${
                    i === active ? "bg-zinc-800" : "hover:bg-zinc-800/50"
                  }`}
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <MethodChip method={operation.method} />
                    <OperationPath
                      path={operation.path}
                      className="min-w-0 text-xs text-zinc-200"
                    />
                    {isSelected && (
                      <span className="flex-shrink-0 rounded border border-blue-800 bg-blue-950/60 px-1.5 py-0.5 text-[10px] font-medium text-blue-300">
                        Selected
                      </span>
                    )}
                    {!operation.emulated && (
                      <span className="flex-shrink-0 rounded border border-amber-900/50 bg-amber-950/30 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
                        Needs the {MODE_LABEL.sandbox}
                      </span>
                    )}
                    {operation.deprecated && (
                      <span className="flex-shrink-0 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
                        Deprecated
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-xs text-zinc-400">
                    {operation.summary}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        open && (
          <p className="px-5 py-6 text-center text-sm text-zinc-400">
            No operation matches that search. Try a path, a method, or an API
            name such as Invoices.
          </p>
        )
      )}
    </div>
  );
}
