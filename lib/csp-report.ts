import { isRecord } from "@/lib/type-guards";

/**
 * One terminal line for a Content Security Policy violation report (#870).
 *
 * The browser posts these to app/api/paypal-emulator/csp-report whenever the
 * policy proxy.ts sets refuses something. On PayPal Emulator that means one
 * of two things: a change to the app that the policy does not allow yet, or
 * a stored payload trying to run. Either way the developer should see it in
 * the terminal running PayPal Emulator, which is the only place it can say so.
 *
 * The body is the `report-uri` shape (`{ "csp-report": { … } }`, CSP Level 2
 * section 7.1 and https://www.w3.org/TR/CSP3/#deprecated-serialize-violation).
 * Only the fields that say WHAT was refused, WHERE and BY WHICH directive are
 * read. `script-sample` and the referrer are not: the sample is the first
 * characters of the refused script, which is whatever a payload carried, and
 * nothing in the line needs it. The page is reduced to its path: the line is
 * for the developer running the server, and the path is what names the page
 * (ids included, as on /dashboard/payments/[id]). The query string is
 * dropped because nothing in the line needs it, not because it is more
 * sensitive than the path.
 */

/** The longest any one field may run in the line. */
const MAX_FIELD_CHARS = 200;

function field(report: Record<string, unknown>, name: string): string {
  const value = report[name];
  if (typeof value !== "string") return "";
  // Control characters out, so a report cannot forge a second log line.
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, MAX_FIELD_CHARS);
}

const UNKNOWN_PAGE = "an unknown page";

function pathOf(documentUri: string): string {
  let url: URL;
  try {
    url = new URL(documentUri);
  } catch {
    // Not a URL at all: nothing to strip a query from, and nothing to echo.
    return UNKNOWN_PAGE;
  }
  // "about:blank" and the like are not a PayPal Emulator page.
  return url.protocol === "http:" || url.protocol === "https:"
    ? url.pathname
    : UNKNOWN_PAGE;
}

function describeBlocked(blockedUri: string): string {
  if (blockedUri === "inline") return "an inline script or handler";
  if (blockedUri === "eval") return "a call to eval";
  if (blockedUri === "") return "a resource";
  try {
    const url = new URL(blockedUri);
    return `${url.origin}${url.pathname}`;
  } catch {
    // A scheme-only value such as "data" or "blob".
    return blockedUri;
  }
}

/**
 * The line to log for a report body, or null when the body is not a CSP
 * report at all (nothing to say, and nothing of it is echoed).
 */
export function describeCspReport(rawBody: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const r = parsed["csp-report"];
  if (!isRecord(r)) return null;

  const directive =
    field(r, "effective-directive") ||
    field(r, "violated-directive") ||
    "an unnamed directive";
  const verb =
    field(r, "disposition") === "report" ? "would have refused" : "refused";
  return (
    `[paypal-emulator] CSP: the browser ${verb} ` +
    `${describeBlocked(field(r, "blocked-uri"))} ` +
    `on ${pathOf(field(r, "document-uri"))} (${directive}).`
  );
}
