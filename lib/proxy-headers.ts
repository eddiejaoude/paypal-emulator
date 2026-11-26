/**
 * The request headers PayPal Emulator's recording proxy forwards to the target.
 *
 * One list, in one module, because two surfaces have to agree about it. The
 * proxy (`app/api/paypal/[...path]/route.ts`) forwards these and drops
 * everything else, and the API Explorer offers a control only for the ones it
 * can honestly promise will arrive (`EXPLORER_HEADERS` in
 * lib/explorer/request.ts). A second copy of the list is how the Explorer
 * comes to offer a field the proxy silently drops, or to hide one the proxy
 * has started forwarding.
 *
 * Lowercase, because that is how a header name is looked up on a `Headers`
 * and how the recorded row spells it.
 *
 * A Next entry file exports its handlers, `generateStaticParams`, the
 * metadata pair and the route segment config, and nothing else: Next's own
 * TypeScript plugin reports `"FORWARD_REQUEST_HEADERS" is not a valid
 * Next.js entry export value.` for anything more (ALLOWED_EXPORTS in
 * node_modules/next/dist/server/typescript/constant.js). So the constant
 * cannot live beside the handler that reads it.
 *
 * Widening this list is a security decision, not a convenience: every entry
 * is forwarded to PayPal with the developer's credentials attached and is
 * recorded on the API Requests page.
 *
 * `paypal-mock-response` is PayPal's negative-testing switch: it names an
 * error for the sandbox to answer with, carries no credential and no
 * customer data, and PayPal Emulator only ever targets the sandbox or its own emulator
 * (`getApiBase`, lib/env.ts), both of which honour it. Dropping it here made
 * the emulator's own support for the header unreachable through the proxy,
 * which is the one base URL PayPal Emulator tells an app to use (#351).
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 *
 * Client-safe: one array of literal strings, no `server-only` import, so the
 * Explorer's pure request builder can read it in the browser.
 *
 * One header travels beside this list and is not in it: ORIGIN_HEADER below.
 * The proxy adds it to a call it forwards to the EMULATOR, and only there,
 * so the emulator's verify-webhook-signature handler can tell PayPal
 * Emulator's own senders from the developer's handler before it stamps a
 * delivery verified (#1268). It is never sent toward the sandbox.
 */
export const FORWARD_REQUEST_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "prefer",
  "paypal-request-id",
  "paypal-partner-attribution-id",
  "paypal-mock-response",
] as const;

export type ForwardedRequestHeader = (typeof FORWARD_REQUEST_HEADERS)[number];

/**
 * The RESPONSE header naming the API Requests row a proxied call was recorded
 * as, on every answer the proxy records. A saved workflow (#361) links each
 * step's result to exactly the row its call produced, including a GET that
 * carries no PayPal-Request-Id to match on. PayPal Emulator's own id, never sent to
 * the target: it names a local row, the way `x-paypal-emulator-cassette` names a
 * local file. Here rather than in the route for the reason above.
 */
export const LOG_ID_HEADER = "x-paypal-emulator-log-id";

/**
 * The RESPONSE header naming why a verify-webhook-signature call answered
 * FAILURE (#1268): one of the VerificationFailureReason codes in
 * lib/webhook-policy.ts. PayPal's own answer gives no reason, so the body
 * stays PayPal's `{"verification_status":"FAILURE"}` byte for byte and the
 * reason rides here, the way `x-paypal-emulator-verified-by` marks a
 * poll-mode answer. Never on a SUCCESS, and never on a sandbox answer.
 */
export const VERIFICATION_REASON_HEADER =
  "x-paypal-emulator-verification-reason";

/**
 * The RESPONSE headers the proxy records on the API Requests row (#1220):
 * the ones that drive rate-limit, idempotency and cassette debugging after
 * the fact. PayPal's correlation id, its rate-limit wait, and PayPal
 * Emulator's own markers for an idempotent replay, a cassette outcome, an
 * unreadable cassette entry, a poll-mode verification it answered and why a
 * verification answered FAILURE.
 * https://developer.paypal.com/api/rest/responses/
 * https://developer.paypal.com/api/rest/reference/rate-limiting/
 * https://developer.paypal.com/api/rest/reference/idempotency/
 *
 * Recording them changes nothing on the wire: the proxy already hands every
 * one back to the caller. LOG_ID_HEADER is deliberately absent, because it
 * names the row it would be stored in.
 *
 * Widening this list is a decision, like FORWARD_REQUEST_HEADERS above:
 * every entry is stored and shown on the Requests page and in its exports,
 * so a header that can carry a credential or a cookie never belongs here.
 */
export const RECORDED_RESPONSE_HEADERS = [
  "content-type",
  "paypal-debug-id",
  "retry-after",
  "x-paypal-emulator-idempotent-replay",
  "x-paypal-emulator-cassette",
  "x-paypal-emulator-cassette-unreadable",
  "x-paypal-emulator-verified-by",
  VERIFICATION_REASON_HEADER,
] as const;

/**
 * The recorded subset of an answer's headers, names lowercased. Takes the
 * plain object the proxy builds its answer from, whatever case its keys
 * arrived in (a cassette stores PayPal's headers as PayPal sent them).
 */
export function recordedResponseHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if ((RECORDED_RESPONSE_HEADERS as readonly string[]).includes(key)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The REQUEST header a sender inside PayPal Emulator names itself with when it calls
 * the recording proxy (#1052). The proxy records the value in
 * `api_logs.origin`, the way it records `x-paypal-emulator-scenario` in
 * `scenario_id`, and every reader that means "the developer's app" (Health's
 * API counts, the Overview's Connect your app tick, the recurring-errors
 * source) leaves a row that carries one out.
 *
 * PayPal Emulator's alone: it is not in FORWARD_REQUEST_HEADERS and must never be
 * added there, so PayPal is never told which part of PayPal Emulator sent a call. A
 * call with no header, which is every call the developer's app makes and
 * every row recorded before the column existed, stores NULL and is the
 * developer's. The proxy does pass a recognized value on to the EMULATOR
 * (#1268), which is PayPal Emulator itself: that is how a verify call from
 * the API Explorer or a workflow is kept from stamping a delivery as
 * verified by the developer's handler.
 *
 * Any local caller can send it. That is acceptable because the only thing it
 * can do is take the sender's own calls out of the "your app" counts, and
 * out of the handler-verified stamp, which is what it is for.
 */
export const ORIGIN_HEADER = "x-paypal-emulator-origin";

/**
 * Every sender inside PayPal Emulator that dials the proxy, and the bundled example
 * store (examples/nextjs-checkout), which is not the developer's app either.
 * A value outside this list is not recorded: a stored origin is a claim about
 * who sent the call, and an unknown word claims nothing a reader can name.
 *
 * The last two never arrive as a header. `mcp` and `dashboard` are the
 * writes an MCP tool or a dashboard action sends itself without passing
 * through the proxy, recorded in-process by lib/api-log-record.ts with the
 * origin lib/call-origin.ts answers (#1239). They are listed here so the
 * stored value reads back as a known sender with its own label; a local
 * caller that sends one as a header only takes its own call out of the
 * "your app" counts, like any other value.
 */
export const PAYPAL_EMULATOR_ORIGINS = [
  "explorer",
  "replay",
  "workflow",
  "test-lab",
  "example-store",
  "mcp",
  "dashboard",
] as const;

export type PayPalEmulatorOrigin = (typeof PAYPAL_EMULATOR_ORIGINS)[number];

/**
 * What a stored `api_logs.origin` reads back as: one of PAYPAL_EMULATOR_ORIGINS, or
 * `unlisted` for a value this build does not know, which a later build that
 * added a sender wrote into the same data directory. Unlisted is still
 * PayPal Emulator's: the SQL readers leave every non-NULL origin out of "your app",
 * and the in-memory readers (the error inbox, the request detail) must agree
 * rather than fall back to filing the row as the developer's.
 */
export type RecordedOrigin = PayPalEmulatorOrigin | "unlisted";

/**
 * How each known sender is named. Its own map, without `unlisted`, so a list
 * of the senders a developer can pick (the Requests page's "Sent by" filter,
 * lib/request-filters.ts) can be built from it without a value no filter
 * offers riding along.
 */
export const PAYPAL_EMULATOR_ORIGIN_LABELS: Record<
  PayPalEmulatorOrigin,
  string
> = {
  explorer: "API Explorer",
  replay: "Request replay",
  workflow: "Workflow run",
  "test-lab": "Test Lab scenario",
  "example-store": "Example store",
  mcp: "MCP tool",
  dashboard: "Dashboard action",
};

/** How each sender is named wherever a recorded call says who sent it. */
export const RECORDED_ORIGIN_LABELS: Record<RecordedOrigin, string> = {
  ...PAYPAL_EMULATOR_ORIGIN_LABELS,
  unlisted: "Unlisted PayPal Emulator sender",
};

/** The sender a header names, or undefined for none or an unknown word. */
export function parsePayPalEmulatorOrigin(
  value: string | null | undefined,
): PayPalEmulatorOrigin | undefined {
  return PAYPAL_EMULATOR_ORIGINS.find((origin) => origin === value);
}

/**
 * The sender a stored column names. NULL (any non-string) is the
 * developer's app; any string is PayPal Emulator's, known or not, exactly as the SQL
 * readers' `origin IS NULL` draws the line.
 */
export function parseRecordedOrigin(
  value: unknown,
): RecordedOrigin | undefined {
  if (typeof value !== "string") return undefined;
  return parsePayPalEmulatorOrigin(value) ?? "unlisted";
}

/**
 * The header a PayPal Emulator sender adds to its call through the proxy. Spread
 * LAST into the request's headers, so no header a draft, a replay's edited
 * lines or a workflow step carried can name a different sender.
 */
export function paypalEmulatorOriginHeader(
  origin: PayPalEmulatorOrigin,
): Record<typeof ORIGIN_HEADER, PayPalEmulatorOrigin> {
  return { [ORIGIN_HEADER]: origin };
}
