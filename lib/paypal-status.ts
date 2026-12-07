import "server-only";

import { nowIso } from "@/lib/now";
import { PAYPAL_STATUS_FEED_URL } from "@/lib/paypal-errors";

/**
 * "Check PayPal status" (#1192): one read of PayPal's public status feed,
 * made ONLY when the developer presses the button
 * (app/actions/paypal-status.ts). Nothing here runs at import, on render or
 * from a timer, so PayPal Emulator keeps the promise /docs/modes makes that nothing
 * leaves the machine unless the developer asks for it (SECURITY.md, "What
 * leaves your machine, by mode").
 *
 * The feed is NOT a published API: PayPal's status page reads it, and it can
 * change without notice. So everything in it is `unknown` until a guard says
 * otherwise, and any shape this module does not recognize is reported as
 * `unknown` with the page's link, never as "operational". Telling a
 * developer PayPal is fine because a field moved would be the one wrong
 * answer this check can give.
 */

/** How long the one request may take. No retries: the developer can press again. */
export const PAYPAL_STATUS_TIMEOUT_MS = 5_000;

/** One component PayPal reports a sandbox problem for, as the feed names it. */
export interface PayPalStatusProblem {
  name: string;
  status: string;
}

export type PayPalStatusState = "operational" | "problem" | "unknown";

export interface PayPalStatusReport {
  state: PayPalStatusState;
  /** Every component whose sandbox status is not "Operational". */
  problems: PayPalStatusProblem[];
  /** When the check ran, ISO 8601. */
  checkedAt: string;
}

/** The status the feed gives a healthy component. */
const OPERATIONAL = "Operational";

/**
 * The `brandName` values whose components are the APIs the proxy forwards
 * (Orders, Payments, Captures, Refunds, Webhooks, Identity, Vault). The feed
 * also lists Venmo, Hyperwallet, Xoom, Zettle, Honey, Braintree and others
 * (13 brands on 2026-10-29), and their sandbox incidents say nothing about
 * `api-m.sandbox.paypal.com`.
 */
const PAYPAL_BRANDS: ReadonlySet<string> = new Set(["PayPal", "PayPal APIs"]);

/**
 * Longest name or status kept from the feed. The feed is third-party text
 * rendered in a sentence; a value past this is not a component name.
 */
const MAX_FEED_TEXT = 120;

function feedText(value: string): string {
  const text = value.trim();
  return text.length > MAX_FEED_TEXT
    ? `${text.slice(0, MAX_FEED_TEXT)}…`
    : text;
}

/**
 * The sandbox verdict for one parsed feed body, or `unknown` when the body is
 * not the shape this build knows:
 * `{ result: [{ name, brandName?, status: { sandbox } }] }`.
 *
 * Only PayPal's own components count: one whose `brandName` is a string
 * other than "PayPal" or "PayPal APIs" is skipped, and one with no
 * `brandName` keeps counting. A component whose sandbox status is `null` or
 * missing reports nothing (the feed gives `null` for components with no
 * sandbox). Both rules can only shrink what reports, so a feed where nothing
 * PayPal's reports, including one whose brands were renamed, is `unknown`
 * rather than an empty "operational".
 */
export function sandboxStatusOf(
  body: unknown,
): Pick<PayPalStatusReport, "state" | "problems"> {
  const components =
    typeof body === "object" && body !== null && "result" in body
      ? body.result
      : undefined;
  if (!Array.isArray(components)) return { state: "unknown", problems: [] };

  let reporting = 0;
  const problems: PayPalStatusProblem[] = [];
  for (const component of components) {
    if (typeof component !== "object" || component === null) continue;
    const name = "name" in component ? component.name : undefined;
    const status = "status" in component ? component.status : undefined;
    const sandbox =
      typeof status === "object" && status !== null && "sandbox" in status
        ? status.sandbox
        : undefined;
    if (typeof sandbox !== "string" || typeof name !== "string") continue;
    const brand = "brandName" in component ? component.brandName : undefined;
    if (typeof brand === "string" && !PAYPAL_BRANDS.has(brand)) continue;
    reporting++;
    if (sandbox !== OPERATIONAL) {
      problems.push({ name: feedText(name), status: feedText(sandbox) });
    }
  }
  if (problems.length > 0) return { state: "problem", problems };
  return reporting > 0
    ? { state: "operational", problems: [] }
    : { state: "unknown", problems: [] };
}

/**
 * Ask PayPal's status feed once. A GET with no credentials, no cookies and
 * no body, a 5 second timeout, no retries and no cache. Every failure is
 * `unknown`: a timeout, a refused connection, a redirect, a non-200, a body
 * that is not JSON (an HTML error page is the usual one) and a JSON shape
 * this build does not know. The log gets the detail; the developer gets
 * PayPal's page to read instead.
 */
export async function checkSandboxStatus(): Promise<PayPalStatusReport> {
  const checkedAt = nowIso();
  const unknown = (reason: string, cause?: unknown): PayPalStatusReport => {
    console.warn(
      "%s",
      `[paypal-emulator] Check PayPal status could not read ${PAYPAL_STATUS_FEED_URL}: ${reason}`,
      ...(cause === undefined ? [] : [cause]),
    );
    return { state: "unknown", problems: [], checkedAt };
  };

  let res: Response;
  let text: string;
  try {
    res = await fetch(PAYPAL_STATUS_FEED_URL, {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(PAYPAL_STATUS_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (error) {
    return unknown("no answer", error);
  }
  if (res.status !== 200) return unknown(`HTTP ${res.status}`);

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    return unknown("the body is not JSON", error);
  }
  const verdict = sandboxStatusOf(body);
  if (verdict.state === "unknown") {
    return unknown("no component reports a sandbox status");
  }
  return { ...verdict, checkedAt };
}
