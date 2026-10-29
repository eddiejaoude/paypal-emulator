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
 *   fmtIsoLondon        — "2026-09-16 17:40"          (ISO, Europe/London)
 *   fmtCurrency         — "$1,234.56"
 *   fmtDuration         — "1.2s" | "850ms" | "Not finished"
 *   fmtRelativeTime     — "Just now" | "5m ago" | "2h ago" | "3d ago"
 *   fmtBilledTo         — "Acme Corp" | "ap@acme.example" | "No recipient"
 *   httpStatusClass     — Tailwind text colour for an HTTP status code
 */

import type { Invoice } from "@/types";

/**
 * One ASCII space wherever ICU used a non-breaking one.
 *
 * ICU 72 changed the separator before AM/PM to U+202F (narrow no-break
 * space), and engines disagree about when they picked it up. The dashboard
 * formats the same timestamp on the server and again during hydration, so
 * that one invisible character is a text mismatch — React error #418 on
 * /dashboard/payments in Safari, found by the WebKit project (#80).
 * Normalizing here makes every engine print the same string, which is also
 * what the visual baselines depend on.
 */
const normalizeSpaces = (formatted: string): string =>
  formatted.replace(/[\u202f\u00a0]/g, " ");

/**
 * The four halves every timestamp below is built from, constructed once: a
 * table of 50 rows would otherwise build 50 Intl instances, and resolving a
 * pattern is the expensive part of formatting.
 */
const DATE = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});
const DATE_WITH_YEAR = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const TIME = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
});
const TIME_WITH_SECONDS = new Intl.DateTimeFormat("en-US", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const ISO_DATE_LONDON = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const ISO_TIME_LONDON = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * "<date>, <time>" — the two halves formatted apart and joined here.
 *
 * Asking one Intl.DateTimeFormat for both a date and a time delegates the
 * join to CLDR's dateTimeFormat pattern, and engines disagree about which
 * variant of it en-US gets: Node and Chromium print "Sep 4, 01:05:38 PM",
 * macOS WebKit (Safari 26) prints "Sep 4 at 01:05:38 PM" — the `atTime`
 * variant CLDR 42 added and LDML now recommends for a single date with a
 * single time (https://www.unicode.org/reports/tr35/tr35-dates.html, "Date
 * and Time Combination"). Every row of /dashboard/webhooks and
 * /dashboard/requests is formatted on the server and again during hydration,
 * so that separator was a text mismatch: React error #418 in Safari (#133).
 * Date-only and time-only skeletons carry no glue pattern and agree
 * byte-for-byte across engines, so owning the ", " ourselves is what makes
 * the two renders identical.
 */
function dateAndTime(
  date: Intl.DateTimeFormat,
  time: Intl.DateTimeFormat,
  iso: string,
): string {
  const at = new Date(iso);
  return normalizeSpaces(`${date.format(at)}, ${time.format(at)}`);
}

/** "Jan 5, 2025" — date only, no time. */
export function fmtDate(iso: string): string {
  return normalizeSpaces(DATE_WITH_YEAR.format(new Date(iso)));
}

/** "Jan 5, 2:30 PM" — no year, no seconds. Used on the overview dashboard. */
export function fmtDateTimeShort(iso: string): string {
  return dateAndTime(DATE, TIME, iso);
}

/** "Jan 5, 2025, 2:30 PM" — year included, no seconds. Used in orders table. */
export function fmtDateTimeMedium(iso: string): string {
  return dateAndTime(DATE_WITH_YEAR, TIME, iso);
}

/** "Jan 5, 2:30:00 PM" — seconds included, no year. Used in event/webhook feeds. */
export function fmtTimeWithSeconds(iso: string): string {
  return dateAndTime(DATE, TIME_WITH_SECONDS, iso);
}

/** "Jan 5, 2025, 2:30:00 PM" — full timestamp with year and seconds. Used in sync history. */
export function fmtDateTimeFull(iso: string): string {
  return dateAndTime(DATE_WITH_YEAR, TIME_WITH_SECONDS, iso);
}

/**
 * "2026-09-16 17:40" — ISO date, Europe/London, minutes precision.
 *
 * The house rule for a recorded timestamp a developer has to compare against
 * a log line: an ISO date rather than "Sep 16, 2026", and one fixed zone
 * rather than the reader's. Built from two skeletons and joined here for the
 * reason `dateAndTime` documents, with `en-CA` for the YYYY-MM-DD order and
 * `h23` so midnight reads 00:00 rather than 24:00.
 */
export function fmtIsoLondon(iso: string): string {
  const at = new Date(iso);
  return normalizeSpaces(
    `${ISO_DATE_LONDON.format(at)} ${ISO_TIME_LONDON.format(at)}`,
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
 * Why a subscriber's price reads "Unknown" (issue #881): the explanation the
 * Subscriptions table and an approval card give instead of 0.00 of a currency
 * nobody named.
 */
export const UNKNOWN_PRICE_EXPLANATION =
  "PayPal has not stated this subscription's price: PayPal Emulator has no payment for it on its current plan, and that plan states no fixed price PayPal Emulator could read. The next payment PayPal reports sets it.";

/**
 * Why a plan reads "No fixed price" (issue #890): the plan card's
 * explanation instead of 0.00 of a currency PayPal never named.
 */
export const NO_FIXED_PRICE_EXPLANATION =
  "PayPal states no fixed price for this plan's regular billing cycle: it is tiered or volume priced, or has no pricing scheme. A subscriber on it reads Unknown until PayPal reports a payment.";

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

/**
 * Who an invoice is billed to: the name, else the email, else the words.
 * Invoicing v2 takes an invoice that names nobody (#265), and an empty cell
 * reads as nothing at all to assistive tech.
 */
export function fmtBilledTo(
  invoice: Pick<Invoice, "recipient" | "recipientName">,
): string {
  return invoice.recipientName ?? (invoice.recipient || "No recipient");
}

/**
 * "1.2s" | "850ms" — elapsed time between two ISO strings. "Not finished"
 * when the run has no end: a word, because the result lands in a table cell
 * where a lone dash reads as nothing at all to assistive tech (#578).
 */
export function fmtDuration(
  startedAt: string,
  finishedAt: string | null,
): string {
  if (!finishedAt) return "Not finished";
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
