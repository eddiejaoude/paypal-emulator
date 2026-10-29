/**
 * Where PayPal Emulator's offline approval page sends the buyer next, and
 * which return_url / cancel_url values it will send them to at all (#1191).
 *
 * Pure and client-safe (no `server-only` import): the Server Action builds
 * the approve leg on the server (app/actions/approval.ts), the approval
 * buttons build the cancel leg in the browser
 * (components/approval/approve-buttons.tsx), and the create handlers'
 * context store classifies every URL a create or revise names
 * (lib/emulator/approval-context.ts). One module, so the three cannot
 * disagree about the query or the trust boundary.
 *
 * The query is the one PayPal appends, which lib/approval-return.ts already
 * reads on a real sandbox return:
 *
 *   subscription or plan change  →  ?subscription_id=I-…&ba_token=BA-…&token=EC-…
 *   order approved               →  ?token=<order id>&PayerID=MOCKPAYER123
 *   order cancelled              →  ?token=<order id>
 *
 * PayPal's reference does not spell out the subscription cancel query, and
 * sandbox's has not been measured (it needs a signed-in buyer), so cancel
 * sends the same three parameters as approve.
 */

/** The buyer's two choices on the approval page. */
export type ApprovalOutcome = "approved" | "cancelled";

/** The PayerID every offline order approval returns with. */
const MOCK_PAYER_ID = "MOCKPAYER123";

/**
 * Schemes that run code or read local data when navigated to. Everything
 * else that parses as an absolute URL is followed, custom app schemes
 * (`myapp:`, Expo's `exp:`, `com.example.app:`) included: a mobile auth
 * session ends when the browser navigates to its callback scheme, and
 * PayPal's own schema types return_url as any URI.
 * https://developer.paypal.com/api/orders/v2/definitions/paypal_wallet_experience_context/
 */
const REFUSED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
  "filesystem:",
]);

/** The longest refused value PayPal Emulator keeps and shows, in characters. */
export const MAX_REFUSED_URL_LENGTH = 200;

/** Why a return_url / cancel_url is not followed. */
export type ReturnUrlRefusal =
  /** It parses, but its scheme runs code or reads local data. */
  | { reason: "scheme"; scheme: string }
  /** It does not parse as an absolute URL (a relative path, plain text). */
  | { reason: "not-absolute" };

/** A refused URL as the approval page reports it: its value, as text. */
export type IgnoredReturnUrl = { value: string } & ReturnUrlRefusal;

/** A URL PayPal Emulator follows, with its scheme (`https:`, `myapp:`). */
export type FollowedReturnUrl = { ok: string; scheme: string };

/** What PayPal Emulator does with one return_url / cancel_url value. */
export type ReturnUrlVerdict =
  FollowedReturnUrl | ({ ignored: string } & ReturnUrlRefusal);

/**
 * Classify one return_url / cancel_url value. A non-string or empty value
 * is `undefined`: the developer sent nothing, which the page reports
 * differently from a value it refused.
 *
 * The scheme is read from the WHATWG parse, the same one the browser's
 * navigation uses, so case (`JavaScript:`), surrounding spaces and an
 * embedded tab (`java\tscript:`) cannot slip a refused scheme past it.
 */
export function classifyReturnUrl(
  value: unknown,
): ReturnUrlVerdict | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ignored: value, reason: "not-absolute" };
  }
  if (REFUSED_SCHEMES.has(url.protocol)) {
    return { ignored: value, reason: "scheme", scheme: url.protocol };
  }
  return { ok: value, scheme: url.protocol };
}

/**
 * A refused value capped for keeping and showing: at most
 * {@link MAX_REFUSED_URL_LENGTH} characters (code points, so an emoji is
 * never split), then an ellipsis, so a reader can tell it was cut.
 */
export function ignoredReturnUrl(
  verdict: { ignored: string } & ReturnUrlRefusal,
): IgnoredReturnUrl {
  const { ignored, ...refusal } = verdict;
  const chars = Array.from(ignored);
  const value =
    chars.length > MAX_REFUSED_URL_LENGTH
      ? `${chars.slice(0, MAX_REFUSED_URL_LENGTH).join("")}…`
      : ignored;
  return { value, ...refusal };
}

/**
 * `base` with PayPal's return query for `id` and `outcome` appended (see the
 * module comment). A subscription is told apart by its `I-` prefix, the test
 * the approval card (components/approval/approval-card.tsx) and the approve
 * handler (lib/emulator/handlers/approve.ts) route on; a plan change
 * approves the same subscription id. Its `ba_token` and `token` are PayPal
 * Emulator placeholders derived from the id, so one subscription always
 * returns the same values; they are not PayPal tokens.
 */
export function approvalRedirectUrl(
  base: string,
  id: string,
  outcome: ApprovalOutcome,
): string {
  let params: Record<string, string>;
  if (id.startsWith("I-")) {
    const suffix = id.slice("I-".length);
    params = {
      subscription_id: id,
      ba_token: `BA-${suffix}`,
      token: `EC-${suffix}`,
    };
  } else if (outcome === "approved") {
    params = { token: id, PayerID: MOCK_PAYER_ID };
  } else {
    params = { token: id };
  }
  const joined = new URLSearchParams(params).toString();
  return `${base}${base.includes("?") ? "&" : "?"}${joined}`;
}
