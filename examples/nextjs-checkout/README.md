# Next.js checkout demo

A small customer storefront that demonstrates PayPal Emulator from a separate Next.js application. It creates and captures an Orders v2 payment through PayPal Emulator's recording proxy, uses PayPal Emulator's local buyer approval page, and verifies forwarded webhook deliveries.

This project is deliberately independent from the parent PayPal Emulator application. It has its own dependencies, lockfile, configuration, source, and validation commands. It imports nothing from the parent repository.

## Run the demo

Install PayPal Emulator's dependencies once with `npm ci` at the repository root. Then one command, also from the repository root, installs this demo on its first run and starts it beside PayPal Emulator, offline, with webhooks forwarded to this app's handler:

```bash
npm run demo
```

Ctrl+C stops both, and a second Ctrl+C stops them at once. To start them yourself, use two terminals from a cold clone.

### 1. Start PayPal Emulator

From the repository root:

```bash
npm ci
PAYPAL_EMULATOR_OFFLINE=1 PAYPAL_EMULATOR_FORWARD_URL=http://127.0.0.1:2998/api/webhooks/paypal npm run dev
```

PayPal Emulator opens at [http://127.0.0.1:2999](http://127.0.0.1:2999).

### 2. Start the storefront

From this directory:

```bash
npm ci
npm run dev
```

The storefront opens at [http://127.0.0.1:2998](http://127.0.0.1:2998).

The offline defaults need no environment file. Copy `.env.example` to `.env.local` only when overriding the PayPal Emulator URL, demo origin, credentials, or webhook id. Never commit `.env.local`.

## Try the flow

1. Select **Continue to PayPal** in the storefront.
2. Approve or cancel on PayPal Emulator's local buyer page.
3. After approval, select **Capture payment** in the storefront.
4. Open PayPal Emulator's **API Requests**, **Payments**, and **Webhooks** screens to inspect the complete exchange.

The demo uses the approval URL returned by Orders v2. It does not load PayPal's hosted browser SDK because that SDK validates emulator-created order ids against paypal.com. See PayPal Emulator issue #308 for the investigation.

The create-order request still uses the deprecated top-level `application_context` field and reads the order's `approve` link. New PayPal integrations should use `payment_source.paypal.experience_context` and follow the `payer-action` link, which the local emulator now answers the way sandbox does; moving this demo to that shape is PayPal Emulator issue #894. See PayPal's [Payments v1 to v2 migration guide](https://developer.paypal.com/api/rest/integration/payments-api/v1-v2-migration).

## Choose where the API calls go

A **payment target** control sits in the bar at the very top of the app, above the storefront and on every page, because it governs every request the demo makes rather than the shop alone. It selects between two targets and nothing else:

| Target                                    | Where the demo's outbound calls go                         | Credentials                                                                             |
| ----------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| PayPal Emulator recording proxy (default) | `PAYPAL_API_BASE`, which has to be a loopback HTTP address | None. PayPal Emulator answers for the emulator's documented `paypal-emulator-mock` pair |
| PayPal sandbox                            | `https://api-m.sandbox.paypal.com`                         | Your own sandbox `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`                          |

The choice is a session cookie, so it survives navigation, resets when the browser closes, and needs no restart. Any other address is refused with the reason, and production PayPal is not a target at all.

The page says which target it is describing, not PayPal Emulator always: the "Behind this checkout" steps, the note under the checkout button, the footer, the error copy, and the link that inspects the exchange all follow the active target, and each variant names the other one and where to switch. The copy for both lives in `CHECKOUT_TARGET_COPY` (`src/lib/paypal.ts`), one record per target, so a target cannot be half described.

What the sandbox target does cover: create order, capture, and webhook signature verification run against real PayPal, so the handler code in `src/lib/paypal.ts` is exercised as a normal integration rather than only against PayPal Emulator.

What it does not change: **how inbound webhook deliveries arrive**. PayPal delivers to a public URL, and this app listens on `127.0.0.1:2998`, which has none, so something has to bridge the two whichever target is selected. PayPal Emulator does it with a Cloudflare Quick Tunnel that it registers as the webhook endpoint on your PayPal app, and any other tunnel pointed at port 2998 works as well: the difference is only that PayPal Emulator's forward carries `x-paypal-emulator-forwarded` and another tunnel's does not.

That is why the webhook route ignores the selector and reads the delivery instead. A delivery carrying `x-paypal-emulator-forwarded` is verified through PayPal Emulator, so the exchange is recorded and an emulator delivery can be verified at all; any other delivery, including one that came through your own tunnel, is verified directly against PayPal. An order is captured against the target that created it, because the signed checkout cookie carries the target rather than reading the selector a second time.

Sandbox mode refuses to run without credentials instead of falling back to `paypal-emulator-mock`, and the message names the variable to set. Switch back to PayPal Emulator to keep working offline.

## Debug a rejected webhook

`/api/webhooks/paypal` logs one structured line per stage of a delivery, and every line of the same delivery carries the same generated `requestId`:

- `paypal_webhook_received` and `paypal_webhook_verified` at info level.
- `paypal_webhook_rejected` at warn level, with `stage` set to `parse` for a body that is not JSON, or `verification` for the three cases that answer 401: signature inputs the delivery never sent, a signature PayPal refused, and a PayPal Emulator that could not be reached or answered with an error. `reason` names which one it was, and carries the same message the 401 response body returns. Every rejection lists the signature inputs the delivery lacked in `missingSignatureMetadata`, by header or configuration name, so a body that is both malformed and unsigned says so at the parse stage.
- `paypal_webhook_body_read_error` and `paypal_webhook_verification_error` at error level, for a failure that is not the delivery's fault. Both rethrow, so the response is a 500.

Each line carries the event id and type when the body parses, each truncated to its first 64 characters followed by an ellipsis because the body is still unverified, the transmission id and time, the authentication algorithm, the certificate URL without its query string, and whether the webhook id came from `PAYPAL_WEBHOOK_ID` or PayPal Emulator's `x-paypal-emulator-webhook-id` header. A certificate URL that will not parse is logged as the word `unparseable` rather than as an address. The body, the transmission signature, the webhook id value, and the credentials are never logged.

One of those verification failures is a PayPal Emulator that never answered, and the client logs its own line for that: `paypal_request_failed`, at error level, from `src/lib/paypal.ts`. It is not a webhook line. `requestJson()` logs it for any request a target never answered, so the token exchange, order creation, and capture on the storefront path produce it too. Each line carries the target, the request path, the `address` the request was really sent to, and whether it timed out. The fetch error is passed to `console.error` whole rather than as a `cause` field of its own, so the reason the socket failed, an `ECONNREFUSED` for example, is nested inside that error. The sentence the demo shows names the same address and the variable that set it, so a demo pointed at another port never asks you to check the default one.

A target that answers with an error carrying a PayPal `debug_id` gets a `paypal_api_error` line at error level instead, with the target, the request path, the status, the error name, the first issue PayPal reported, and that `debugId`. The path names the call that failed, so a webhook line says whether it was the token exchange or the signature verification. Both client lines carry the caller's `requestId`, so they join the webhook lines of the same delivery: search the terminal for the `requestId` of a `paypal_webhook_rejected` line and the PayPal error behind it is the other line with that id, even when two deliveries arrive together. On the storefront path the `requestId` is the `PayPal-Request-Id` sent with create order or capture. The order lookups on the return and success pages each generate their own, which keeps the lines of two lookups apart, and the `path` of a lookup line holds the order id, the `token` in the page's URL, so search for that order id to find the error behind a failed page. Only the id, the target, and the path are added: the credentials, the access token, the request body, and the signature stay out of every line. Two requests that need a token at the same moment share one token exchange, so a failed exchange is logged once, under the `requestId` of the request that started it. The request that joined it logs `paypal_token_exchange_shared` at warn level with its own `requestId`, the target, and the starter's id in `sharedWith`: search for that id to find the error.

## Validate independently

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run test
```

The end-to-end suite in `npm run test` runs against the real PayPal Emulator: it builds the repository root and starts it through the test helper (`@paypal-emulator/test`, installed from `../../packages/test`) on port 4999, so run `npm ci` in the repository root once first.

`npm run dev` and `npm run start` both bind to `127.0.0.1:2998`.
