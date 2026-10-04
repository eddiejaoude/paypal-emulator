/**
 * The request headers Studio's recording proxy forwards to the target.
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
 * customer data, and Studio only ever targets the sandbox or its own emulator
 * (`getApiBase`, lib/env.ts), both of which honour it. Dropping it here made
 * the emulator's own support for the header unreachable through the proxy,
 * which is the one base URL Studio tells an app to use (#351).
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 *
 * Client-safe: one array of literal strings, no `server-only` import, so the
 * Explorer's pure request builder can read it in the browser.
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
 * carries no PayPal-Request-Id to match on. Studio's own id, never sent to
 * the target: it names a local row, the way `x-studio-cassette` names a
 * local file. Here rather than in the route for the reason above.
 */
export const LOG_ID_HEADER = "x-studio-log-id";
