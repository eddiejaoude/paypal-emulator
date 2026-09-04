/**
 * Shared formatting utilities.
 *
 * All date/currency/duration formatting in the dashboard must go through here.
 * Do NOT inline Intl constructors in components — it scatters locale config and
 * makes it painful to change formats globally.
 *
 * Variants:
 *   fmtDate             — "Jan 5, 2025"               (date only)
 *   fmtDateTimeShort    — "Jan 5, 2:30 PM"            (no year, no seconds)
 *   fmtDateTimeMedium   — "Jan 5, 2025, 2:30 PM"      (year, no seconds)
 *   fmtTimeWithSeconds  — "Jan 5, 2:30:00 PM"         (no year, with seconds)
 *   fmtDateTimeFull     — "Jan 5, 2025, 2:30:00 PM"   (year + seconds)
 *   fmtCurrency         — "$1,234.56"
 *   fmtDuration         — "1.2s" | "850ms"
 *   fmtRelativeTime     — "Just now" | "5m ago" | "2h ago" | "3d ago"
 *   httpStatusClass     — Tailwind text colour for an HTTP status code
 */

/**
 * One ASCII space wherever ICU used a non-breaking one.
 *
 * ICU 72 changed the separator before AM/PM to U+202F (narrow no-break
 * space), and engines disagree about when they picked it up: Node 24 and
 * Chromium emit U+202F, WebKit still emits U+0020 for the same pattern. The
 * dashboard formats the same timestamp on the server and again during
 * hydration, so that one invisible character is a text mismatch — React
 * error #418 on /dashboard/payments, /webhooks and /requests in Safari,
 * found by the WebKit project (#80). Normalizing here makes every engine
 * print the same string, which is also what the visual baselines depend on.
 */
const normalizeSpaces = (formatted: string): string =>
  formatted.replace(/[\u202f\u00a0]/g, " ");

/** "Jan 5, 2025" — date only, no time. */
export function fmtDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(iso));
}

/** "Jan 5, 2:30 PM" — no year, no seconds. Used on the overview dashboard. */
export function fmtDateTimeShort(iso: string): string {
  return normalizeSpaces(
    new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso)),
  );
}

/** "Jan 5, 2025, 2:30 PM" — year included, no seconds. Used in orders table. */
export function fmtDateTimeMedium(iso: string): string {
  return normalizeSpaces(
    new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso)),
  );
}

/** "Jan 5, 2:30:00 PM" — seconds included, no year. Used in event/webhook feeds. */
export function fmtTimeWithSeconds(iso: string): string {
  return normalizeSpaces(
    new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(iso)),
  );
}

/** "Jan 5, 2025, 2:30:00 PM" — full timestamp with year and seconds. Used in sync history. */
export function fmtDateTimeFull(iso: string): string {
  return normalizeSpaces(
    new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date(iso)),
  );
}

/** "$1,234.56" — localized currency. */
export function fmtCurrency(amount: number, currency: string): string {
  // Normalized for the same reason the timestamps are: ICU puts a no-break
  // space between some currency symbols and their amount ("CHF 1,234.00"),
  // and the engines that render this table on the server and again on
  // hydration do not agree which space that is.
  return normalizeSpaces(
    new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
      amount,
    ),
  );
}

/**
 * "US$1,234.00 + €56.00" — one formatted amount per currency, never a
 * cross-currency sum. Empty list renders as a zero in the fallback currency.
 */
export function fmtCurrencyList(
  totals: Array<{ currency: string; total: number }>,
  fallbackCurrency = "USD",
): string {
  if (totals.length === 0) return fmtCurrency(0, fallbackCurrency);
  return totals.map((t) => fmtCurrency(t.total, t.currency)).join(" + ");
}

/** "1.2s" | "850ms" — elapsed time between two ISO strings. */
export function fmtDuration(
  startedAt: string,
  finishedAt: string | null,
): string {
  if (!finishedAt) return "—";
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * "Just now" | "5m ago" | "2h ago" | "3d ago" — how long ago a timestamp was.
 *
 * `now` is a parameter rather than a read of the clock so the labels built on
 * top of this (the Overview's sync-window chip) can be asserted directly.
 */
export function fmtRelativeTime(
  iso: string | null,
  now: number = Date.now(),
): string {
  if (!iso) return "Never";
  const diff = now - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

/**
 * Returns a Tailwind text-colour class for an HTTP status code.
 *   2xx → green  |  4xx → amber  |  everything else → red
 *
 * Replaces the duplicated httpStatusColor / statusColor helpers that were
 * scattered across webhooks-client.tsx and logs-client.tsx.
 */
export function httpStatusClass(code: number): string {
  if (code >= 200 && code < 300) return "text-green-400";
  if (code >= 400 && code < 500) return "text-amber-400";
  return "text-red-400";
}
