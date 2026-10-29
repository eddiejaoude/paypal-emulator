"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { PAGE_SEARCH_ATTR } from "@/lib/use-key-sequence";
import { REPLAY_METHODS } from "@/lib/replay";
import {
  activeFilters,
  apiLogFilterHref,
  apiLogFilterQuery,
  BUILT_IN_VIEWS,
  disclosedFilterCount,
  FILTER_LABELS,
  MAX_VIEW_NAME,
  ORIGIN_FILTER_LABELS,
  ORIGIN_FILTERS,
  parseApiLogFilter,
  REQUEST_TARGETS,
  REQUESTS_PATH,
  SINCE_LABELS,
  SINCE_OPTIONS,
  STATUS_FILTER_LABELS,
  STATUS_FILTERS,
  type ApiLogFilter,
  type ApiLogFilterKey,
  type DisclosedFilterKey,
  type RequestView,
} from "@/lib/request-filters";
import {
  deleteRequestViewAction,
  saveRequestViewAction,
} from "@/app/actions/requests";
import { Button, ButtonLink } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { IconChevron } from "@/components/ui/icons";
import { Select } from "@/components/ui/select";
import { useServerAction } from "@/components/ui/use-server-action";

const LABEL = "text-xs font-medium text-zinc-400";

/**
 * The free-text fields, in the order the form shows them after the selects.
 * Typed as disclosed keys, so a field here always counts toward and opens
 * the Filters disclosure it renders in (disclosedFilterCount).
 */
const TEXT_FIELDS: ReadonlyArray<{
  key: DisclosedFilterKey;
  placeholder: string;
}> = [
  // Hints in words rather than sample values: a placeholder that looks like
  // an id reads as a filter already applied.
  { key: "endpoint", placeholder: "Any part of the path" },
  { key: "errorCode", placeholder: "PayPal issue or error name" },
  { key: "debugId", placeholder: "The whole debug id" },
  { key: "resource", placeholder: "Order, capture or subscription id" },
  { key: "requestId", placeholder: "The idempotency key sent" },
];

/**
 * Search, filters and saved views for the API Requests page (#354).
 *
 * The URL is the filter's only home: applying the form navigates to the
 * canonical query string and the server reads it back (app/dashboard/
 * requests/page.tsx), so the list, the pager, the chips and a saved view all
 * describe the same thing and a refresh loses nothing. The form is keyed on
 * that query string, so Back, a chip's remove link or a view link all remount
 * it showing what is actually applied, rather than what was last typed.
 */
export function RequestsFilter({
  filter,
  chipValues,
  savedViews,
}: {
  filter: ApiLogFilter;
  /** What a chip says where the URL alone cannot (activeFilters). */
  chipValues?: Partial<Record<ApiLogFilterKey, string>>;
  savedViews: RequestView[];
}) {
  const query = apiLogFilterQuery(filter);
  const chips = activeFilters(filter, chipValues);

  return (
    <section
      aria-labelledby="requests-filter-heading"
      className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4"
    >
      <h2
        id="requests-filter-heading"
        className="text-sm font-semibold text-zinc-100"
      >
        Search and filter
      </h2>
      <FilterForm key={query} filter={filter} />

      {chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <p id="requests-active-filters" className={LABEL}>
            Active filters
          </p>
          {/* `break-words`, not `break-all`: a chip value is an id or a
              sentence (the error group names its failure), and `break-all`
              splits the sentence mid-word. `overflow-wrap: break-word` wraps
              at spaces and still breaks an id wider than the line, which only
              happens if every flex box down to the text may shrink below its
              content, hence `min-w-0` on the list, the chip, and its text,
              and `shrink-0` on Remove so the text gives way, not the button
              (the pattern `components/ui/pagination.tsx` uses). */}
          <ul
            aria-labelledby="requests-active-filters"
            className="flex min-w-0 flex-wrap items-center gap-2"
          >
            {chips.map((chip) => (
              <li
                key={chip.key}
                className="flex min-w-0 items-center gap-2 rounded border border-zinc-700 bg-zinc-800 py-0.5 pr-1 pl-2 text-xs text-zinc-200"
              >
                <span className="min-w-0 break-words">
                  <span className="text-zinc-400">{chip.label}:</span>{" "}
                  <span className="font-mono">{chip.value}</span>
                </span>
                <ButtonLink
                  href={chip.removeHref}
                  variant="ghost"
                  size="none"
                  aria-label={`Remove the ${chip.label.toLowerCase()} filter`}
                  className="min-h-6 min-w-6 shrink-0 rounded px-1"
                >
                  Remove
                </ButtonLink>
              </li>
            ))}
          </ul>
          <ButtonLink
            href={REQUESTS_PATH}
            variant="link"
            className="min-h-6 text-xs text-blue-400 hover:text-blue-300"
          >
            Clear all filters
          </ButtonLink>
        </div>
      )}

      <SavedViews query={query} savedViews={savedViews} />
    </section>
  );
}

/**
 * One search row, then everything else behind a "Filters" disclosure (#1231).
 * The page's first question is "did my call arrive?", so the table should be
 * on screen without scrolling past a ten-field form the developer has not
 * used. The disclosure opens on arrival only when a field inside it holds a
 * value, so a filtered URL still shows what narrowed the list.
 *
 * One `<form>` wraps both halves: "Search", Enter in any field and "Apply
 * filters" all submit every field, including those inside a closed
 * disclosure (a closed `<details>` hides its content, it does not take it out
 * of the form), so a search never drops a filter already set.
 *
 * The open state lives in `useState` with `onToggle`, the
 * coverage-disclosure.tsx pattern, so a server refresh (the header's SSE
 * listener calls router.refresh()) does not snap a disclosure the developer
 * opened back shut. The form is keyed on the query string, so a chip's
 * Remove link, a view link or Back remounts it and recomputes the state.
 */
function FilterForm({ filter }: { filter: ApiLogFilter }) {
  const router = useRouter();
  const activeInside = disclosedFilterCount(filter);
  const [open, setOpen] = useState(activeInside > 0);

  function apply(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const params: Record<string, string> = {};
    for (const [key, value] of new FormData(e.currentTarget)) {
      if (typeof value === "string") params[key] = value;
    }
    // A kind belongs to the id it arrived with. Typing a different id keeps
    // nothing of the old one's kind, or the new id would be asked as a kind
    // it may never have been.
    if (params.resource?.trim() !== filter.resource) delete params.kind;
    router.push(apiLogFilterHref(parseApiLogFilter(params)));
  }

  return (
    <form onSubmit={apply} className="flex flex-col gap-3">
      <div>
        <label htmlFor="requests-filter-q" className={LABEL}>
          {FILTER_LABELS.q}
        </label>
        {/* The button stretches to the row and carries the field's own
            `mt-1`, so the two share a top and a bottom edge at every width;
            `min-w-0` lets the field, not the button, give way on a phone. */}
        <div className="flex gap-2">
          <div className="min-w-0 flex-1">
            <Input
              id="requests-filter-q"
              name="q"
              type="search"
              defaultValue={filter.q ?? ""}
              placeholder="Any text in the path, a body, a debug id or a request id"
              aria-describedby="requests-filter-q-hint"
              // `/` from anywhere on the page focuses this box (#102).
              {...{ [PAGE_SEARCH_ATTR]: "" }}
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="mt-1 shrink-0"
          >
            Search
          </Button>
        </div>
        <p id="requests-filter-q-hint" className="mt-1 text-xs text-zinc-400">
          Searches every recorded call PayPal Emulator keeps (the newest 500),
          not only this page. Values PayPal Emulator redacted when it recorded a
          call are not stored, so they cannot be found.
        </p>
      </div>
      <details
        data-testid="requests-filters-disclosure"
        open={open}
        onToggle={(e) => setOpen(e.currentTarget.open)}
        className="rounded border border-zinc-800"
      >
        <summary className="flex min-h-6 cursor-pointer list-none items-center gap-2 rounded px-3 py-1.5 text-sm font-medium text-zinc-300 transition-colors hover:text-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 [&::-webkit-details-marker]:hidden">
          <IconChevron open={open} className="text-zinc-400" />
          {activeInside > 0 ? `Filters (${activeInside} active)` : "Filters"}
        </summary>
        <div className="grid grid-cols-1 gap-3 border-t border-zinc-800 px-3 pt-3 pb-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="requests-filter-method" className={LABEL}>
              {FILTER_LABELS.method}
            </label>
            <Select
              id="requests-filter-method"
              name="method"
              defaultValue={filter.method ?? ""}
            >
              <option value="">Any method</option>
              {REPLAY_METHODS.map((method) => (
                <option key={method} value={method}>
                  {method}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="requests-filter-status" className={LABEL}>
              {FILTER_LABELS.status}
            </label>
            <Select
              id="requests-filter-status"
              name="status"
              defaultValue={filter.status ?? ""}
            >
              <option value="">Any status</option>
              {STATUS_FILTERS.map((status) => (
                <option key={status} value={status}>
                  {STATUS_FILTER_LABELS[status]}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="requests-filter-target" className={LABEL}>
              {FILTER_LABELS.target}
            </label>
            <Select
              id="requests-filter-target"
              name="target"
              defaultValue={filter.target ?? ""}
            >
              <option value="">Any target</option>
              {REQUEST_TARGETS.map((target) => (
                <option key={target} value={target}>
                  {target}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="requests-filter-origin" className={LABEL}>
              {FILTER_LABELS.origin}
            </label>
            <Select
              id="requests-filter-origin"
              name="origin"
              defaultValue={filter.origin ?? ""}
            >
              <option value="">Any sender</option>
              {ORIGIN_FILTERS.map((origin) => (
                <option key={origin} value={origin}>
                  {ORIGIN_FILTER_LABELS[origin]}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label htmlFor="requests-filter-since" className={LABEL}>
              {FILTER_LABELS.since}
            </label>
            <Select
              id="requests-filter-since"
              name="since"
              defaultValue={filter.since ?? ""}
            >
              <option value="">Any time</option>
              {SINCE_OPTIONS.map((since) => (
                <option key={since} value={since}>
                  {SINCE_LABELS[since]}
                </option>
              ))}
            </Select>
          </div>
          {TEXT_FIELDS.map(({ key, placeholder }) => (
            <div key={key}>
              <label htmlFor={`requests-filter-${key}`} className={LABEL}>
                {FILTER_LABELS[key]}
              </label>
              <Input
                id={`requests-filter-${key}`}
                name={key}
                type="text"
                defaultValue={filter[key] ?? ""}
                placeholder={placeholder}
                autoComplete="off"
              />
            </div>
          ))}
          <div className="flex items-end">
            <Button type="submit" variant="primary">
              Apply filters
            </Button>
          </div>
        </div>
      </details>
      {/* The keys below arrive from another page and the header card
          describes them, so they ride along outside the disclosure and never
          open it. */}
      {filter.kind && <input type="hidden" name="kind" value={filter.kind} />}
      {/* A group handle is not typed, it arrives from the recurring-error
          inbox, so it rides along until the header or its chip removes it. */}
      {filter.errorGroup && (
        <input type="hidden" name="errorGroup" value={filter.errorGroup} />
      )}
      {/* A workflow step links one exact proxy row, so the id rides along
          until the header or its chip removes it. */}
      {filter.log && <input type="hidden" name="log" value={filter.log} />}
      {/* A Health count arrives from the Health page the same way, with its
          window, and the three travel together. */}
      {filter.health && filter.from && filter.to && (
        <>
          <input type="hidden" name="health" value={filter.health} />
          <input type="hidden" name="from" value={filter.from} />
          <input type="hidden" name="to" value={filter.to} />
        </>
      )}
    </form>
  );
}

/**
 * The built-in views, the developer's saved ones, and the form that saves the
 * filters on screen as a new one. A view is only ever a filter query
 * (lib/request-view-store.ts), so this list is a list of links.
 */
function SavedViews({
  query,
  savedViews,
}: {
  query: string;
  savedViews: RequestView[];
}) {
  const [name, setName] = useState("");
  const save = useServerAction({
    fallbackError:
      "PayPal Emulator could not save this view. Reload the page to see whether it was saved, then try again.",
  });
  const remove = useServerAction({
    fallbackError:
      "PayPal Emulator could not delete that view. Reload the page to see whether it is gone, then try again.",
  });

  function onSave(e: React.FormEvent) {
    e.preventDefault();
    save.run(() => saveRequestViewAction(name, query), {
      onSuccess: () => setName(""),
    });
  }

  const linkClass = (view: RequestView) =>
    view.query === query
      ? "min-h-6 text-xs font-semibold text-zinc-100"
      : "min-h-6 text-xs text-blue-400 hover:text-blue-300";

  return (
    <div className="flex flex-col gap-2 border-t border-zinc-800 pt-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p id="requests-views" className={LABEL}>
          Views
        </p>
        <ul
          aria-labelledby="requests-views"
          className="flex flex-wrap items-center gap-x-4 gap-y-2"
        >
          {BUILT_IN_VIEWS.map((view) => (
            <li key={view.id}>
              <ButtonLink
                href={`${REQUESTS_PATH}?${view.query}`}
                variant="link"
                aria-current={view.query === query ? "page" : undefined}
                className={linkClass(view)}
              >
                {view.name}
              </ButtonLink>
            </li>
          ))}
          {savedViews.map((view) => (
            <li key={view.id} className="flex items-center gap-1">
              <ButtonLink
                href={`${REQUESTS_PATH}?${view.query}`}
                variant="link"
                aria-current={view.query === query ? "page" : undefined}
                className={linkClass(view)}
              >
                {view.name}
              </ButtonLink>
              <Button
                variant="ghost"
                size="none"
                aria-label={`Delete the saved view ${view.name}`}
                disabled={remove.isPending}
                onClick={() =>
                  remove.run(() => deleteRequestViewAction(view.id))
                }
                className="min-h-6 min-w-6 rounded px-1 text-xs"
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      </div>
      {remove.error && (
        <p role="alert" className="text-xs text-red-400">
          {remove.error}
        </p>
      )}
      {query && (
        <form onSubmit={onSave} className="flex flex-wrap items-end gap-2">
          <div className="w-full max-w-xs">
            <label htmlFor="requests-view-name" className={LABEL}>
              Save these filters as a view
            </label>
            <Input
              id="requests-view-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={MAX_VIEW_NAME}
              placeholder="Failed captures this morning"
              autoComplete="off"
              aria-describedby={save.error ? "requests-view-error" : undefined}
            />
          </div>
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? "Saving view" : "Save view"}
          </Button>
          {save.error && (
            <p
              id="requests-view-error"
              role="alert"
              className="w-full text-xs text-red-400"
            >
              {save.error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
