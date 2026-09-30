/**
 * The API Requests page's search and filters (#354): what a filter IS, how it
 * reads from and writes to the URL, and how it is described on screen.
 *
 * The URL is the only place a filter lives. The page reads it on the server
 * and asks SQL (getApiLogPage in lib/api-log-store.ts) for one page of the
 * matches across every retained call, so a filtered investigation survives a
 * refresh, can be copied into another tab, and never searches only the rows
 * that happen to be on screen. A saved view is the same thing with a name:
 * the canonical query string below and nothing else, so no body, header or
 * credential can ever be part of one.
 *
 * Client-safe and dependency-light: the filter form, the page and the store
 * all read the one definition, so the three cannot disagree about which keys
 * exist or which values each accepts.
 */

import { REPLAY_METHODS, type ReplayMethod } from "@/lib/replay";
import { isResourceKind, type ResourceKind } from "@/lib/request-correlation";

/** Where the proxy forwarded a call (app/api/paypal/[...path]/route.ts). */
export const REQUEST_TARGETS = ["emulator", "sandbox", "cassette"] as const;
export type RequestTarget = (typeof REQUEST_TARGETS)[number];

/**
 * The status groups a developer filters by. `failed` is the one asked most:
 * every 4xx and 5xx plus the calls that got no answer at all, which the proxy
 * records as status 0 and the table shows as "network error".
 */
export const STATUS_FILTERS = [
  "failed",
  "2xx",
  "3xx",
  "4xx",
  "5xx",
  "network",
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const STATUS_FILTER_LABELS: Record<StatusFilter, string> = {
  failed: "Failed (any error)",
  "2xx": "2xx success",
  "3xx": "3xx redirect",
  "4xx": "4xx client error",
  "5xx": "5xx server error",
  network: "No response",
};

/**
 * The time windows, as a lookback from now.
 *
 * Relative rather than a from/to pair on purpose: the log keeps the newest
 * 500 calls, which is minutes to days of traffic, and the question asked of
 * it is "what happened in the last hour". A window needs no timezone either,
 * where a date picker would have to say which zone its midnight is in.
 */
export const SINCE_OPTIONS = ["15m", "1h", "24h", "7d"] as const;
export type SinceWindow = (typeof SINCE_OPTIONS)[number];

export const SINCE_WINDOWS_MS: Record<SinceWindow, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "7d": 7 * 24 * 60 * 60_000,
};

export const SINCE_LABELS: Record<SinceWindow, string> = {
  "15m": "Last 15 minutes",
  "1h": "Last hour",
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
};

/**
 * Every filter the page understands. Each key is also its URL parameter, and
 * every present key narrows the list further: the filters are ANDed, never
 * ORed, so adding one can only take rows away.
 */
export interface ApiLogFilter {
  /**
   * Free text, matched case-insensitively as a substring of the path, both
   * stored bodies, the debug id and the PayPal-Request-Id. The bodies are
   * stored already redacted (lib/redact.ts), so a masked value is not there
   * to be found.
   */
  q?: string;
  method?: ReplayMethod;
  status?: StatusFilter;
  target?: RequestTarget;
  /** A substring of the path, e.g. "/capture". */
  endpoint?: string;
  /**
   * PayPal's error identifier, as the error explainer reads it: a
   * `details[].issue`, the top-level `name`, or the OAuth `error`.
   * Case-insensitive, and an exact identifier rather than a substring.
   */
  errorCode?: string;
  /** PayPal's debug id, exactly. */
  debugId?: string;
  /** A resource id the call named in its path or response body. */
  resource?: string;
  /**
   * Which kind of resource `resource` names. Ignored without `resource`: an
   * id string is only unique within a kind, and a kind alone is not a
   * question.
   */
  kind?: ResourceKind;
  /** The PayPal-Request-Id the call was sent with, exactly. */
  requestId?: string;
  since?: SinceWindow;
}

export type ApiLogFilterKey = keyof ApiLogFilter;

/**
 * The keys in the order they are written to a URL, so one filter always
 * produces one query string: a saved view compares equal to the URL it was
 * saved from, and the pager's links match the form's.
 */
export const FILTER_KEYS = [
  "q",
  "method",
  "status",
  "target",
  "endpoint",
  "errorCode",
  "debugId",
  "resource",
  "kind",
  "requestId",
  "since",
] as const satisfies readonly ApiLogFilterKey[];

/**
 * The longest filter value read from the URL.
 *
 * No id Studio stores approaches it (an order id is 17 characters, the
 * column caps at 64), so slicing here cannot turn one id into another: a
 * value this long matches nothing before and after the slice. What it stops
 * is an arbitrarily large query string travelling into a query.
 */
export const MAX_FILTER_VALUE = 256;

export type SearchParamsRecord = Record<string, string | string[] | undefined>;

/**
 * One value from a query parameter that may legally arrive repeated.
 *
 * Next types a search parameter `string | string[] | undefined`, and
 * `?resource=a&resource=b` really does arrive as an array: reading it as a
 * string threw a TypeError and rendered the error boundary blaming a
 * corrupted data file (found in review). The first value wins, because a
 * list is one question asked twice. Blank is absent: an empty `?resource=`
 * is not a filter on the empty string, which would match nothing and then
 * say so as though a real id had come up dry.
 */
export function firstParam(
  value: string | string[] | undefined,
): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_FILTER_VALUE);
}

function oneOf<T extends string>(
  allowed: readonly T[],
  value: string | undefined,
): T | undefined {
  return allowed.find((each) => each === value);
}

/**
 * The filter a URL asks for. A value this build does not recognise (a method
 * the proxy never records, a status group or window that does not exist) is
 * dropped rather than trusted, because it arrived in a URL; the chips then
 * show exactly what was applied.
 */
export function parseApiLogFilter(params: SearchParamsRecord): ApiLogFilter {
  const text = (key: ApiLogFilterKey) => firstParam(params[key]);
  const resource = text("resource");
  const kind = text("kind");
  return compact({
    q: text("q"),
    method: oneOf(REPLAY_METHODS, text("method")?.toUpperCase()),
    status: oneOf(STATUS_FILTERS, text("status")),
    target: oneOf(REQUEST_TARGETS, text("target")),
    endpoint: text("endpoint"),
    errorCode: text("errorCode"),
    debugId: text("debugId"),
    resource,
    kind: resource && kind && isResourceKind(kind) ? kind : undefined,
    requestId: text("requestId"),
    since: oneOf(SINCE_OPTIONS, text("since")),
  });
}

/** A filter mid-construction, where a key may be present but undefined. */
type LooseFilter = { [K in ApiLogFilterKey]?: ApiLogFilter[K] | undefined };

/** The same filter with its absent keys removed, so `{}` means unfiltered. */
function compact(loose: LooseFilter): ApiLogFilter {
  const out: ApiLogFilter = {};
  for (const key of FILTER_KEYS) {
    if (loose[key] !== undefined) Object.assign(out, { [key]: loose[key] });
  }
  return out;
}

/** The filter as URL parameters, in FILTER_KEYS order, absent keys omitted. */
export function apiLogFilterParams(
  filter: ApiLogFilter,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of FILTER_KEYS) {
    const value = filter[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** The canonical query string, without a leading `?`; empty when unfiltered. */
export function apiLogFilterQuery(filter: ApiLogFilter): string {
  return new URLSearchParams(apiLogFilterParams(filter)).toString();
}

export const REQUESTS_PATH = "/dashboard/requests";

/** The Requests page showing this filter, on its first page. */
export function apiLogFilterHref(filter: ApiLogFilter): string {
  const query = apiLogFilterQuery(filter);
  return query ? `${REQUESTS_PATH}?${query}` : REQUESTS_PATH;
}

export function hasApiLogFilter(filter: ApiLogFilter): boolean {
  return FILTER_KEYS.some((key) => filter[key] !== undefined);
}

/**
 * The filters other pages link here with: a payment timeline, a journey and
 * a Correlation panel each arrive naming one id (and, for a resource, its
 * kind). The page describes those in their own header, with the timeline
 * links that belong to an id, rather than as a chip.
 */
export const ID_FILTER_KEYS = [
  "resource",
  "kind",
  "requestId",
] as const satisfies readonly ApiLogFilterKey[];

function isIdKey(key: ApiLogFilterKey): boolean {
  return ID_FILTER_KEYS.some((idKey) => idKey === key);
}

/**
 * True when the only thing filtered on is one id. Those arrivals keep their
 * own wording ("No API calls recorded for this id."), because the question
 * they ask is about the id, not about a combination of filters.
 */
export function isIdOnlyFilter(filter: ApiLogFilter): boolean {
  const keys = FILTER_KEYS.filter((key) => filter[key] !== undefined);
  return keys.length > 0 && keys.every(isIdKey);
}

/** The same filter with the id lookup taken away and everything else kept. */
export function withoutIdFilters(filter: ApiLogFilter): ApiLogFilter {
  return compact({
    ...filter,
    resource: undefined,
    kind: undefined,
    requestId: undefined,
  });
}

/** The on-screen name of each filter, shared by the form and the chips. */
export const FILTER_LABELS: Record<ApiLogFilterKey, string> = {
  q: "Search",
  method: "Method",
  status: "Status",
  target: "Target",
  endpoint: "Endpoint",
  errorCode: "Error code",
  debugId: "Debug ID",
  resource: "Resource ID",
  kind: "Resource kind",
  requestId: "PayPal-Request-Id",
  since: "Time",
};

/** One applied filter, as the chip row lists it. */
export interface ActiveFilter {
  key: ApiLogFilterKey;
  label: string;
  value: string;
  /** The same list with this filter taken away, back on page 1. */
  removeHref: string;
}

/**
 * Every applied filter except the id lookup (ID_FILTER_KEYS, which the page
 * describes in its own header), in FILTER_KEYS order, each with the link that
 * removes it and keeps the rest.
 */
export function activeFilters(filter: ApiLogFilter): ActiveFilter[] {
  return FILTER_KEYS.flatMap((key) => {
    const value = filter[key];
    if (value === undefined || isIdKey(key)) return [];
    return [
      {
        key,
        label: FILTER_LABELS[key],
        value: displayValue(key, value),
        removeHref: apiLogFilterHref(compact({ ...filter, [key]: undefined })),
      },
    ];
  });
}

function displayValue(key: ApiLogFilterKey, value: string): string {
  const status = key === "status" ? oneOf(STATUS_FILTERS, value) : undefined;
  if (status) return STATUS_FILTER_LABELS[status];
  const since = key === "since" ? oneOf(SINCE_OPTIONS, value) : undefined;
  if (since) return SINCE_LABELS[since];
  return value;
}

// ─── Saved views ─────────────────────────────────────────────────────────────

/**
 * A named filter. `query` is the canonical query string and the whole of the
 * definition: it is rebuilt through parseApiLogFilter on every save and every
 * read, so a key the page does not know, or a request body pasted into one,
 * cannot be stored.
 */
export interface RequestView {
  id: string;
  name: string;
  query: string;
}

/** The longest view name, which is a label on a link rather than a note. */
export const MAX_VIEW_NAME = 60;

/** How many views Studio keeps. A list of links, not an archive. */
export const MAX_SAVED_VIEWS = 20;

/**
 * The views every Studio starts with. Built in rather than seeded into the
 * state file, so they cannot be edited into something else and a developer
 * who never saves one still has somewhere to start.
 */
export const BUILT_IN_VIEWS: readonly RequestView[] = [
  {
    id: "builtin-failed",
    name: "Failed calls",
    query: apiLogFilterQuery({ status: "failed" }),
  },
  {
    id: "builtin-failed-sandbox-captures",
    name: "Failed sandbox captures",
    query: apiLogFilterQuery({
      status: "failed",
      target: "sandbox",
      endpoint: "/capture",
    }),
  },
];

/** A stored query string, re-read through the parser and written canonically. */
export function canonicalViewQuery(query: string): string {
  const params: SearchParamsRecord = {};
  for (const [key, value] of new URLSearchParams(query)) {
    params[key] ??= value;
  }
  return apiLogFilterQuery(parseApiLogFilter(params));
}
