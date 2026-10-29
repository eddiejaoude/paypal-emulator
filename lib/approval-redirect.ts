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
 * The query carries the parameter names PayPal appends, which
 * lib/approval-return.ts reads on a real sandbox return:
 *
 *   subscription or plan change  →  ?subscription_id=I-…&ba_token=BA-…&token=EC-…
 *   order approved               →  ?token=<order id>&PayerID=MOCKPAYER123
 *   order cancelled              →  ?token=<order id>
 *
 * This module is the one place that states the subscription shape and what
 * of it is measured. The names are PayPal's; the `ba_token` and `token`
 * values are PayPal Emulator placeholders, and real PayPal's are opaque (a
 * sandbox subscription return has been seen with `token=66576892AP560221M`,
 * no `EC-` prefix: https://stackoverflow.com/questions/61581436). PayPal's
 * reference does not spell out the subscription cancel query, and sandbox's
 * has not been measured (it needs a signed-in buyer), so cancel sends the
 * same three parameters as approve.
 */

/** The buyer's two choices on the approval page. */
export type ApprovalOutcome = "approved" | "cancelled";

/** The PayerID every offline order approval returns with. */
const MOCK_PAYER_ID = "MOCKPAYER123";

/**
 * A deny-list: the schemes PayPal Emulator knows run code, open browser or
 * system internals, or read local data when a page navigates to them.
 * Everything else that parses as an absolute URL is followed, custom app
 * schemes (`myapp:`, Expo's `exp:`, `com.example.app:`) included: a mobile
 * auth session ends when the browser navigates to its callback scheme, and
 * PayPal's own schema types return_url as any URI.
 * https://developer.paypal.com/api/orders/v2/definitions/paypal_wallet_experience_context/
 *
 * It cannot be complete. An allow-list cannot replace it either: `ms-msdt:`
 * and `myapp:` have the same shape, so the only allow-list that refuses the
 * first is `http:`/`https:` alone, which drops every deep link. For a scheme
 * not named here, the remaining line is the browser's own external-protocol
 * handling, which usually asks before opening an app.
 *
 * - script and inline content: `javascript:`, `vbscript:`, `data:`
 * - local data: `file:`, `blob:`, `filesystem:`, `jar:`
 * - browser internals: `about:`, `view-source:`, `chrome:`,
 *   `chrome-extension:`, `edge:`, `moz-extension:`, `resource:`
 * - Windows handlers that launch tools from a link, such as `ms-msdt:`
 *   (CVE-2022-30190) and `search-ms:`: every `ms-` scheme (REFUSED_PREFIXES)
 *   plus `search-ms:`
 */
const REFUSED_SCHEMES = new Set([
  "javascript:",
  "vbscript:",
  "data:",
  "file:",
  "blob:",
  "filesystem:",
  "jar:",
  "about:",
  "view-source:",
  "chrome:",
  "chrome-extension:",
  "edge:",
  "moz-extension:",
  "resource:",
  "search-ms:",
]);

/**
 * Scheme prefixes refused whole: Windows registers `ms-` handlers that
 * launch system tools and Office from a link (`ms-msdt:`, `ms-officecmd:`,
 * `ms-search:`, `ms-word:`), and no app returns a buyer to one.
 */
const REFUSED_PREFIXES = ["ms-"];

/** The longest refused value PayPal Emulator keeps and shows, in characters. */
export const MAX_REFUSED_URL_LENGTH = 200;

/** Why a return_url / cancel_url is not followed. */
export type ReturnUrlRefusal =
  /** It parses, but its scheme is on the deny-list above. */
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
 * embedded tab (`java\tscript:`) cannot slip a refused scheme past it. A
 * value is never resolved against a base, so a protocol-relative
 * `//evil.example` or a relative path is refused rather than followed.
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
  const scheme = url.protocol;
  if (
    REFUSED_SCHEMES.has(scheme) ||
    REFUSED_PREFIXES.some((prefix) => scheme.startsWith(prefix))
  ) {
    return { ignored: value, reason: "scheme", scheme };
  }
  return { ok: value, scheme };
}

/** Splits text into what a reader sees as one character each. */
const graphemes = new Intl.Segmenter();

/**
 * A refused value capped for keeping and showing: at most
 * {@link MAX_REFUSED_URL_LENGTH} grapheme clusters (so a flag, a ZWJ emoji
 * or a letter with its combining mark is never cut in half), then an
 * ellipsis, so a reader can tell it was cut.
 */
export function ignoredReturnUrl(
  verdict: { ignored: string } & ReturnUrlRefusal,
): IgnoredReturnUrl {
  const { ignored, ...refusal } = verdict;
  const chars = Array.from(graphemes.segment(ignored), (s) => s.segment);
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
 *
 * Built on the parsed URL rather than by string concatenation, so a base
 * with a query gets `&`, a fragment stays after the query (`/#/return`
 * keeps the query where a server reads it), and spaces the parse trims do
 * not end up in the path. `base` is a value classifyReturnUrl followed.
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
  // Setting `search` keeps the developer's own query exactly as sent;
  // `searchParams.append` would re-encode it (`%20` becomes `+`).
  const url = new URL(base);
  const joined = new URLSearchParams(params).toString();
  url.search = url.search ? `${url.search}&${joined}` : joined;
  return url.href;
}
