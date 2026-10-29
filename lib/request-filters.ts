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
import { isErrorGroupId } from "@/lib/error-groups";
import { fmtIsoLondon } from "@/lib/format";
import {
  healthFilterLabel,
  parseHealthFilter,
  type ApiOutcome,
  type HealthFilter,
} from "@/lib/health-history";
import { isResourceKind, type ResourceKind } from "@/lib/request-correlation";
import {
  PAYPAL_EMULATOR_ORIGIN_LABELS,
  PAYPAL_EMULATOR_ORIGINS,
} from "@/lib/proxy-headers";
import { firstParam } from "@/lib/search-params";

/** Where the proxy forwarded a call (app/api/paypal/[...path]/route.ts). */
export const REQUEST_TARGETS = ["emulator", "sandbox", "cassette"] as const;
export type RequestTarget = (typeof REQUEST_TARGETS)[number];

/**
 * Who sent a call (#1249): `app` is the developer's own app, and every other
 * value is one sender inside PayPal Emulator, as `api_logs.origin` stores it
 * (lib/proxy-headers.ts). `unlisted`, a stored value this build does not
 * know, is deliberately not one: it names no sender a developer could pick,
 * so a URL asking for it is dropped like any other unknown value.
 */
export const ORIGIN_FILTERS = ["app", ...PAYPAL_EMULATOR_ORIGINS] as const;
export type OriginFilter = (typeof ORIGIN_FILTERS)[number];

/**
 * How each sender reads in the form and on its chip: exactly the keys of
 * ORIGIN_FILTERS, so iterating it never offers `unlisted`.
 */
export const ORIGIN_FILTER_LABELS: Record<OriginFilter, string> = {
  app: "Your app",
  ...PAYPAL_EMULATOR_ORIGIN_LABELS,
};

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
  /**
   * Who sent the call. `app` is the developer's app: a call recorded with no
   * origin that is neither a seeded sample nor PayPal Emulator's credential
   * test, the same rule Health's API counts use (APP_CALL_SQL in
   * lib/api-log-store.ts). Any other value is one sender inside PayPal
   * Emulator, matched exactly against the stored origin.
   */
  origin?: OriginFilter;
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
  /**
   * One recorded call by PayPal Emulator's own row id. Workflow runs use this to link
   * each step to the exact proxy row named by `x-paypal-emulator-log-id` (#361).
   */
  log?: string;
  /**
   * The handle the recurring-error inbox gave one group (#355): the calls
   * that group counted. A hash of the group's key, not an id a call carries.
   */
  errorGroup?: string;
  /**
   * One outcome the Health page counted (#353), as `api:<outcome>`, with the
   * window it was counted in as `from` and `to`. The three keys arrive and
   * leave together: the parser drops a partial or malformed set whole, and
   * the chip and the header remove all three at once.
   */
  health?: ApiHealthParam;
  /** Where the counted window starts, an ISO instant. Only with `health`. */
  from?: string;
  /** Where the counted window ends, exclusive. Only with `health`. */
  to?: string;
  since?: SinceWindow;
}

/** The Health page's name for one counted API outcome (lib/health-history.ts). */
export type ApiHealthParam = `api:${ApiOutcome | "all"}`;

/** The Health filter a filter's `health`, `from` and `to` name together. */
export type ApiHealthFilter = Extract<HealthFilter, { metric: "api" }>;

/**
 * The Health filter these keys name, or undefined. Read through the Health
 * page's own parser, so a filter built by hand is held to the same rule as
 * one read from a URL.
 */
export function apiHealthFilter(
  filter: ApiLogFilter,
): ApiHealthFilter | undefined {
  const health = parseHealthFilter(filter);
  return health?.metric === "api" ? health : undefined;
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
  "origin",
  "endpoint",
  "errorCode",
  "debugId",
  "resource",
  "kind",
  "requestId",
  "log",
  "errorGroup",
  "health",
  "from",
  "to",
  "since",
] as const satisfies readonly ApiLogFilterKey[];

/**
 * Keys that only mean something beside another key and leave with it: an id
 * string is only unique within a kind, and a counted outcome only within its
 * window. None is ever a filter, or a chip, on its own.
 */
const COMPANIONS: Partial<Record<ApiLogFilterKey, readonly ApiLogFilterKey[]>> =
  {
    resource: ["kind"],
    health: ["from", "to"],
  };
const COMPANION_KEYS: readonly ApiLogFilterKey[] =
  Object.values(COMPANIONS).flat();

export type SearchParamsRecord = Record<string, string | string[] | undefined>;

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
 * show exactly what was applied. A blank parameter is no filter (firstParam):
 * an empty `?resource=` is not a filter on the empty string, which would
 * match nothing and then say so as though a real id had come up dry.
 */
export function parseApiLogFilter(params: SearchParamsRecord): ApiLogFilter {
  const text = (key: ApiLogFilterKey) => firstParam(params[key]);
  const resource = text("resource");
  const kind = text("kind");
  const errorGroup = text("errorGroup");
  // Only an API outcome is this page's to answer; a webhook one is the
  // Webhooks page's, and is dropped here like any malformed filter.
  const parsed = parseHealthFilter({
    health: text("health"),
    from: text("from"),
    to: text("to"),
  });
  const health = parsed?.metric === "api" ? parsed : undefined;
  return compact({
    q: text("q"),
    method: oneOf(REPLAY_METHODS, text("method")?.toUpperCase()),
    status: oneOf(STATUS_FILTERS, text("status")),
    target: oneOf(REQUEST_TARGETS, text("target")),
    origin: oneOf(ORIGIN_FILTERS, text("origin")),
    endpoint: text("endpoint"),
    errorCode: text("errorCode"),
    debugId: text("debugId"),
    resource,
    kind: resource && kind && isResourceKind(kind) ? kind : undefined,
    requestId: text("requestId"),
    log: text("log"),
    // A handle that is not the inbox's shape is dropped rather than looked
    // up, the same as an unknown kind.
    errorGroup:
      errorGroup && isErrorGroupId(errorGroup) ? errorGroup : undefined,
    health: health && `api:${health.outcome}`,
    from: health?.range.from,
    to: health?.range.to,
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
 * The keys the API Requests page folds into its Filters disclosure (#1231):
 * every typed or picked filter except the search, which has a row of its own
 * above it. The id keys that arrive only from another page (`kind`, `log`,
 * `errorGroup`, `health` and its window) are hidden inputs the header card
 * describes, so they are not in it and do not open it.
 */
export const DISCLOSED_FILTER_KEYS = [
  "method",
  "status",
  "target",
  "origin",
  "since",
  "endpoint",
  "errorCode",
  "debugId",
  "resource",
  "requestId",
] as const satisfies readonly ApiLogFilterKey[];

/**
 * One field inside the Filters disclosure. The form's own field lists are
 * typed with it, so a field added to the form but not to
 * DISCLOSED_FILTER_KEYS fails the typecheck rather than rendering inside the
 * disclosure without ever counting or opening it.
 */
export type DisclosedFilterKey = (typeof DISCLOSED_FILTER_KEYS)[number];

/**
 * How many fields inside the Filters disclosure hold a value: the N of its
 * "Filters (N active)" summary, and whether it opens on arrival.
 */
export function disclosedFilterCount(filter: ApiLogFilter): number {
  return DISCLOSED_FILTER_KEYS.filter((key) => filter[key] !== undefined)
    .length;
}

/**
 * The lookup the page describes in its own header, with the links that belong
 * to it, rather than as a chip: the one id a payment timeline, a journey, a
 * workflow run, a Correlation panel or the recurring-error inbox links here
 * with, or the one count the Health page links here with. A resource (with
 * its kind) when there is one, else a request id, else a log id, else an
 * error group, else a health count (with its window).
 *
 * Exactly one, never two: with `?resource=` and `?requestId=` together the
 * header names the resource, so the request id is an ordinary chip the reader
 * can see and remove. Hiding it too left a narrower list than the header
 * claimed, with no way to drop the second id but Show all requests (review of
 * #354). The page's header and the chip row both read this one ranking.
 */
export function idLookup(
  filter: ApiLogFilter,
): "resource" | "requestId" | "log" | "errorGroup" | "health" | undefined {
  if (filter.resource !== undefined) return "resource";
  if (filter.requestId !== undefined) return "requestId";
  if (filter.log !== undefined) return "log";
  if (filter.errorGroup !== undefined) return "errorGroup";
  if (filter.health !== undefined) return "health";
  return undefined;
}

/** The keys the header describes: the lookup and its companions. */
function idLookupKeys(filter: ApiLogFilter): readonly ApiLogFilterKey[] {
  const lookup = idLookup(filter);
  return lookup ? [lookup, ...(COMPANIONS[lookup] ?? [])] : [];
}

/**
 * True when the only thing filtered on is one id. Those arrivals keep their
 * own wording ("No API calls recorded for this id."), because the question
 * they ask is about the id, not about a combination of filters.
 */
export function isIdOnlyFilter(filter: ApiLogFilter): boolean {
  const lookup = idLookupKeys(filter);
  const keys = FILTER_KEYS.filter((key) => filter[key] !== undefined);
  return keys.length > 0 && keys.every((key) => lookup.includes(key));
}

/** The same filter with the id lookup taken away and everything else kept. */
export function withoutIdFilters(filter: ApiLogFilter): ApiLogFilter {
  const out: LooseFilter = { ...filter };
  for (const key of idLookupKeys(filter)) out[key] = undefined;
  return compact(out);
}

/** The on-screen name of each filter, shared by the form and the chips. */
export const FILTER_LABELS: Record<ApiLogFilterKey, string> = {
  q: "Search",
  method: "Method",
  status: "Status",
  target: "Target",
  origin: "Sent by",
  endpoint: "Endpoint",
  errorCode: "Error code",
  debugId: "Debug ID",
  resource: "Resource ID",
  kind: "Resource kind",
  requestId: "PayPal-Request-Id",
  log: "Recorded call",
  errorGroup: "Error group",
  health: "Health count",
  from: "From",
  to: "To",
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
 * Every applied filter except the lookup (idLookupKeys, which the page
 * describes in its own header), in FILTER_KEYS order, each with the link that
 * removes it, its companions with it, and keeps the rest.
 *
 * `values` replaces a chip's value where the page knows more than the URL
 * does: an error group handle is a hash, and only a read of the inbox can
 * say which failure it stands for.
 */
export function activeFilters(
  filter: ApiLogFilter,
  values: Partial<Record<ApiLogFilterKey, string>> = {},
): ActiveFilter[] {
  const lookup = idLookupKeys(filter);
  return FILTER_KEYS.flatMap((key) => {
    const value = filter[key];
    if (
      value === undefined ||
      lookup.includes(key) ||
      COMPANION_KEYS.includes(key)
    ) {
      return [];
    }
    const without: LooseFilter = { ...filter, [key]: undefined };
    for (const companion of COMPANIONS[key] ?? [])
      without[companion] = undefined;
    return [
      {
        key,
        label: FILTER_LABELS[key],
        value: values[key] ?? displayValue(filter, key, value),
        removeHref: apiLogFilterHref(compact(without)),
      },
    ];
  });
}

function displayValue(
  filter: ApiLogFilter,
  key: ApiLogFilterKey,
  value: string,
): string {
  const status = key === "status" ? oneOf(STATUS_FILTERS, value) : undefined;
  if (status) return STATUS_FILTER_LABELS[status];
  const since = key === "since" ? oneOf(SINCE_OPTIONS, value) : undefined;
  if (since) return SINCE_LABELS[since];
  const origin = key === "origin" ? oneOf(ORIGIN_FILTERS, value) : undefined;
  if (origin) return ORIGIN_FILTER_LABELS[origin];
  const health = key === "health" ? apiHealthFilter(filter) : undefined;
  if (health) return healthCountLabel(health);
  return value;
}

/**
 * "Not found, 2026-10-01 10:00 to 2026-10-01 11:00 (Europe/London)":
 * one Health count with the window it was counted in, for the chip and the
 * header alike.
 */
export function healthCountLabel(health: ApiHealthFilter): string {
  return `${healthFilterLabel(health)}, ${fmtIsoLondon(health.range.from)} to ${fmtIsoLondon(health.range.to)} (Europe/London)`;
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

/** How many views PayPal Emulator keeps. A list of links, not an archive. */
export const MAX_SAVED_VIEWS = 20;

/**
 * The views every PayPal Emulator starts with. Built in rather than seeded into the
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
  {
    id: "builtin-my-app",
    name: "My app only",
    query: apiLogFilterQuery({ origin: "app" }),
  },
  {
    id: "builtin-agent-calls",
    name: "Agent calls",
    query: apiLogFilterQuery({ origin: "mcp" }),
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
