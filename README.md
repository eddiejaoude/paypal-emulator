# PayPal Emulator

A local developer dashboard for your PayPal integration. Run it alongside your app to inspect payments, subscriptions, webhooks, and customers, fire real API calls, and test your webhook handler without a deploy. PayPal's [webhook simulator](https://developer.paypal.com/api/rest/webhooks/simulator) only posts to a listener it can reach on HTTPS port 443, and its events cannot be resent, and cannot be verified through PayPal's verify-webhook-signature endpoint. PayPal Emulator delivers signed events to your app on localhost, verifies them on its own copy of that endpoint, and resends them.

> **Not affiliated with PayPal.** This is an independent, MIT-licensed developer tool. PayPal and the PayPal logo are trademarks of PayPal, Inc. This project is not endorsed by, sponsored by, or associated with PayPal, Inc.; it merely integrates with PayPal's public APIs.

> **Beta.** PayPal Emulator is in beta. Features may change between releases.

> **Runs on your machine.** PayPal Emulator binds to `127.0.0.1` and has no authentication, so do not expose it to a network. Nothing is deployed and there is no hosted service behind it: no PayPal Emulator account, no backend, no telemetry, and the database is a local SQLite file in every mode. What talks to PayPal depends on the **API target**: the **local emulator** makes no calls to PayPal for any normal operation, and **PayPal sandbox** sends your API data to PayPal's sandbox. Three deliberate acts reach out whatever the target is: **saving a sandbox app** verifies the pair with PayPal before storing it, **tunnel mode** routes webhook traffic through Cloudflare, and **Check PayPal status** reads PayPal's public status list from paypal-status.com once per press, with no credentials and no API data. **Poll mode** calls PayPal on an interval and needs the sandbox target (it refuses to start on the emulator); see [what leaves your machine](http://localhost:2999/docs/modes).

> **Sandbox and offline only.** PayPal Emulator has no live mode and cannot be pointed at production: every call resolves to PayPal's sandbox or to the built-in emulator. Declaring live intent (`PAYPAL_ENVIRONMENT=live`, or `PAYPAL_EMULATOR_ALLOW_LIVE` set to anything at all) refuses to run rather than being quietly downgraded: `npm run dev` exits at boot, and a built server refuses the first request instead of serving it (see [SECURITY.md](SECURITY.md) for the threat model).

> **Works with zero setup.** Clone, `npm install`, `npm run dev`. The first run asks for a PayPal sandbox app, and **Start offline instead** skips it: PayPal Emulator then runs fully offline against a built-in PayPal API emulator and seeded sample data, so you, and anyone who clones your repo, can start building immediately.

---

## What it does

- **Runs fully offline** in offline mode, with a built-in PayPal API emulator and a complete seeded dataset serving every page, so you can build with no PayPal account and no internet
- **Syncs your PayPal data** (transactions via Transaction Search, billing plans, webhook endpoints) into a local SQLite database and shows it in a clean dashboard; subscribers accumulate from webhook events. Orders v2 orders and reporting transactions stay [distinct records](#two-payment-models-orders-and-transactions), so nothing is displayed that PayPal never sent
- **Opens a public tunnel** via Cloudflare and auto-registers it as a PayPal webhook endpoint, so webhook events hit your machine in real time. The tunnel itself starts on either API target; the registration needs a stored sandbox app **and** the sandbox target. Or use **poll mode** (no tunnel, sandbox target only): PayPal Emulator pulls new events from PayPal's API every few seconds and works behind any firewall
- **Forwards those events** to your local app's webhook handler so you can test it without ngrok config or a deployed URL
- **Lets you fire real API calls** from the Test Lab (`/dashboard/sandbox`): create orders, create subscriptions, and simulate webhook events seeded with your actual data
- **Puts PayPal's whole published API behind one form** in the API Explorer (`/dashboard/explorer`): pick an operation from PayPal's own OpenAPI documents, fill the fields it declares, and send it at the API target you are on. The response and the recorded request land together, redacted like every other call
- **Saves and reruns PayPal lifecycles** as Workflows (`/dashboard/workflows`): ordered requests with `{{variable}}` values carried from one answer into the next request, assertions on status, fields, response shape, latency and webhooks, a pause for buyer approval, and a retry that keeps each step's `PayPal-Request-Id`. They run against the local emulator and PayPal's sandbox, never live PayPal

---

## Run offline (no PayPal account)

Pick **Start offline instead** on the first run (or set `PAYPAL_EMULATOR_OFFLINE=1` to pin it, which is what CI wants) and PayPal Emulator boots in **offline mode**:

- The dashboard is populated with a complete sample dataset (orders, plans, subscribers, webhooks).
- A local **PayPal API emulator** is served at `http://localhost:2999/api/mock`.
- Point your own app's server-side integration at PayPal Emulator and build a full create → capture → webhook flow with no account. `npm run dev` prints the values below once as PayPal Emulator starts (under `[paypal-emulator] Wire your app to PayPal Emulator:`), with the API target, the webhook forward target, the **Webhook id** and **Cert URL** a handler verifies emulator deliveries with (`PAYPAL_WEBHOOK_ID=WH-MOCK-EP-EMULATOR` and the `PAYPAL-CERT-URL` they carry) and the MCP endpoint; on the sandbox target the credentials line says where to get your sandbox pair instead of printing one, and the webhook id line names the endpoint PayPal delivers to.

```env
# .env in YOUR app — point it at PayPal Emulator
PAYPAL_API_BASE=http://localhost:2999/api/paypal
PAYPAL_CLIENT_ID=paypal-emulator-mock
PAYPAL_CLIENT_SECRET=paypal-emulator-mock
```

`/api/paypal` is the [recording proxy](#recording-api-proxy): it follows **PayPal Emulator's own API target**, so it forwards to the emulator while that is the target and to PayPal's sandbox once you switch. It is the last **base URL** your app needs, and every call it makes lands on the API Requests page. Adding a sandbox app does not reroute it by itself; switching the API target does. The **credentials are still yours to supply**: the proxy forwards your `Authorization` header unchanged and never signs a call with the sandbox app selected in the header, so moving to the sandbox means replacing the two `paypal-emulator-mock` values above with your real sandbox pair. Pointing straight at `/api/mock` works too. It skips the recording, and it is emulator-only: with PayPal Emulator on PayPal's sandbox that route answers `409 PAYPAL_EMULATOR_LOCAL_EMULATOR_DISABLED` rather than serving sample records.

The emulator is **stateful** and follows the real Orders flow: an order you create is stored and must be **approved** before it can be captured; capturing an unapproved order returns the same `422 ORDER_NOT_APPROVED` real PayPal sends. Opening the order's `approve` link in a **browser** shows a mini checkout where the "buyer" can **Approve or Cancel**. Pass `application_context.return_url` / `cancel_url` on create and the page redirects back into your app with `?token=&PayerID=` (approve) or `?token=` (cancel), so your `onCancel` path is testable offline. Scripts and SDKs fetching the same link (`Accept: */*`) still approve instantly. A captured order can be refunded by its capture id, everything shows up live in PayPal Emulator's Payments tab, and capturing fires `PAYMENT.CAPTURE.COMPLETED`, then `CHECKOUT.ORDER.COMPLETED`, to your `PAYPAL_EMULATOR_FORWARD_URL` (PayPal documents the second for marketplaces and platforms only, so fulfill on the first: see [the emulator docs](app/docs/emulator/page.mdx)). Open the **Connect** tab in PayPal Emulator for copy-paste snippets and the one-variable switch to PayPal's real sandbox.

### Failure simulation: magic amounts

The unhappy path is the hard part of a PayPal integration, so the emulator can simulate it deterministically: the **cents** of an order's amount select a failure scenario at capture time. Any other cents value behaves normally.

| Amount ends in | Scenario            | Behaviour                                                                                                                                            |
| -------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.19`          | Instrument declined | Capture always fails `422 INSTRUMENT_DECLINED`; implement the restart-the-approval recovery                                                          |
| `.09`          | Capture denied      | Capture returns `201` but the capture's status is `DECLINED`, and `PAYMENT.CAPTURE.DENIED` fires                                                     |
| `.29`          | Rate limited        | First capture attempt returns `429 RATE_LIMIT_REACHED` (+ `Retry-After`), and the retry succeeds                                                     |
| `.59`          | Server error        | First capture attempt returns `500`, and the retry succeeds                                                                                          |
| `.99`          | Slow response       | Capture succeeds after an 8s delay, which exercises client timeouts                                                                                  |
| `.79`          | Disputed            | Capture succeeds, then the buyer opens a dispute and `CUSTOMER.DISPUTE.CREATED` fires                                                                |
| `.49`          | eCheck              | Capture returns `201` but the capture is `PENDING` (reason `ECHECK`), and `PAYMENT.CAPTURE.PENDING` fires; settle or bounce it from the Payments row |

### Subscription lifecycle & time-travel

Creating a subscription returns `APPROVAL_PENDING` with an `approve` link, exactly like production. It only becomes `ACTIVE` (and `BILLING.SUBSCRIPTION.ACTIVATED` only fires) after the buyer approves, which offline is the same approve link/page orders use. The emulator serves the real lifecycle endpoints (`POST /v1/billing/subscriptions/{id}/suspend`, `/cancel`, `/activate`) with production's guards (only ACTIVE can suspend, only SUSPENDED can activate, cancel is terminal) and `204 No Content` responses, each firing the matching `BILLING.SUBSCRIPTION.*` webhook. The Subscriptions page adds per-subscriber buttons for these, plus offline-only **time-travel** simulations: **Renew now** (fires `PAYMENT.SALE.COMPLETED` with `billing_agreement_id`, advances the next billing date by one plan interval), **Advance to date…** (bills every cycle due by a date you pick, in order, each sale dated the cycle it pays for, ending a trial first when it ends by then) and **Fail payment** (simulates PayPal exhausting its payment retries: fires `BILLING.SUBSCRIPTION.PAYMENT.FAILED`, then `BILLING.SUBSCRIPTION.SUSPENDED`; a failed payment alone never suspends). These are the renewal events production only produces on real time. With real credentials, the same buttons call the real Subscriptions API.

**Plan changes (revise)** follow production's two-step flow: `POST /v1/billing/subscriptions/{id}/revise` (or the row's **Change plan** button) returns an approve link, the subscription stays on its current plan until the buyer approves, and approval fires `BILLING.SUBSCRIPTION.UPDATED`, the event your handler must catch to re-map entitlements. **Trials** work end to end too: subscribe to a plan with a TRIAL billing cycle (one is seeded; create your own via `POST /v1/billing/plans`) and it activates with **no payment**, next billing at trial end. Then **End trial** fires the first real `PAYMENT.SALE.COMPLETED` at full price, and **Fail payment** during the trial rehearses the classic trial-end churn.

### Authorize → capture → void

Both Orders v2 intents work end-to-end. `intent: AUTHORIZE` orders follow production's flow: approve, then `POST /v2/checkout/orders/{id}/authorize` reserves the funds (fires `PAYMENT.AUTHORIZATION.CREATED`, order shows **AUTHORIZED**), then either `POST /v2/payments/authorizations/{auth_id}/capture` moves them (fires `PAYMENT.CAPTURE.COMPLETED`; the capture is refundable as usual) or `.../void` releases them with a `204` (fires `PAYMENT.AUTHORIZATION.VOIDED`). An AUTHORIZE order that names a card `payment_source` skips the approval and the authorize call: it is authorized in its create call, as sandbox does (a saved card or wallet `vault_id` is treated the same way, following that card measurement), so a later `/authorize` on it is `422 ORDER_ALREADY_AUTHORIZED`. Real guards throughout: capturing an AUTHORIZE order directly is `422 ACTION_DOES_NOT_MATCH_INTENT`, capturing a voided authorization is `422 AUTHORIZATION_VOIDED`, voiding a captured one is `422 PREVIOUSLY_CAPTURED`. The Test Lab's order tester is intent-aware and walks all three steps.

### Disputes

The **Disputes** page shows buyer disputes against captured payments, modeled on the Customer Disputes v1 API. Offline, disputes come from the `.79` magic amount (a capture that disputes itself) or the "Simulate a dispute" form, firing `CUSTOMER.DISPUTE.CREATED` at your handler. The emulator serves the real read/act surface: `GET /v1/customer/disputes` with its filters, `GET /v1/customer/disputes/{id}`, the merchant's responses (`POST …/send-message`, `…/make-offer`, `…/provide-evidence` as multipart, `…/escalate`, and the buyer's `…/accept-offer`), `POST …/accept-claim` (buyer wins, capture refunded, `PAYMENT.CAPTURE.REFUNDED` + `CUSTOMER.DISPUTE.RESOLVED` fire) and the sandbox-only `POST …/adjudicate` for settling either way. Row actions on the page drive the same endpoints. Full lifecycle: [docs/disputes](app/docs/disputes/page.mdx).

### Webhook signature verification: real, even offline

Every emulator delivery is **signed the way PayPal signs**: `SHA256withRSA` over PayPal's documented string (`transmission_id|transmission_time|webhook_id|crc32(rawBody)`) with a per-install RSA key PayPal Emulator generates once into its data dir, and `PAYPAL-CERT-URL` points at the emulator's own certificate route, served unauthenticated as PEM. So **PayPal's official Node verification snippet verifies a local delivery with nothing changed**, and returns `false` the moment the body, transmission id, timestamp or webhook id is tampered with. Offline `WEBHOOK_ID` is `WH-MOCK-EP-EMULATOR` unless you registered an endpoint of your own.

Prefer the postback path? The emulator's `POST /v1/notifications/verify-webhook-signature` **recomputes the signature instead of blindly answering SUCCESS**, for the certificate scheme and for the offline HMAC that poll-mode forwards and replayed samples carry (`HMAC-SHA256(key, transmission_id|transmission_time|sha256(rawBody))`, documented key `paypal-emulator-offline-signing-key`). Either way your handler's rejection path is testable offline: untampered verifies `SUCCESS`, anything modified verifies `FAILURE`, exactly like production. Pass the parsed body you received as `webhook_event`, unmodified. A `FAILURE` keeps PayPal's bare body and says why in an `x-paypal-emulator-verification-reason` header (`body-modified` for a re-serialized body, `webhook-id-mismatch` for the wrong endpoint id, and six more), and every delivery's drawer says whether your handler verified it, by that call or by fetching the signing certificate. See [docs/webhooks](app/docs/webhooks/page.mdx).

### Recording API proxy

Point your app at `PAYPAL_API_BASE=http://localhost:2999/api/paypal` and PayPal Emulator becomes a recording proxy: one base URL that follows PayPal Emulator's own API target, forwarding to the emulator while that is the target and to PayPal's sandbox once you switch (so switching never touches the base URL, though the credentials your app sends are still its own; the proxy relays your `Authorization` header verbatim and never substitutes the selected sandbox app's), while the **API Requests** page records every call: method, path, status, latency, request/response bodies, and PayPal's `debug_id` when things fail. Credentials are forwarded but never stored: Authorization header values are masked, and so is anything credential-bearing in a body: a minted `access_token`, a `client_secret`, a raw card number. Bodies cross as bytes, so a binary payload (a QR code PNG, dispute evidence) reaches PayPal intact and is recorded as a placeholder rather than mangled.

The dashboard treats those records as live evidence rather than decorative motion. Typed transfer pulses distinguish outbound API calls, inbound webhooks, and sync results; newly arrived rows receive one restrained highlight, while the first render stays still. Expanding an API Request reveals its request, target, response, and correlations as one trace. The same feedback becomes a static tint when the operating system requests reduced motion.

Recording is not all it does. Against PayPal's sandbox, an Orders v2 answer that carries the amount also puts that order on the Payments page immediately, marked as one PayPal Emulator observed rather than one PayPal has reported: the row is listed there hours before Transaction Search publishes it, and it stays out of the Overview figures until it does. Every successful capture and authorize carries the amount. A create carries it only when your app asked PayPal for the full representation, because the minimal create answer is an id, a status and links with no money in it, and PayPal Emulator will not invent a currency: that order is listed when you capture or authorize it.

### Cassettes: record a sandbox session, replay it offline

Settings → Testing has a three-state **Cassette** control: **Off**, **Record** (sandbox only) and **Replay** (offline only). Recording writes one file per session to `<data dir>/cassettes/<timestamp>.json` through the proxy's own masking, so a token, `client_secret` or card number never reaches disk; replaying serves the recorded status, headers and body back byte-for-byte (except that a JSON answer's API links come back on the proxy's own base, as they did when the call was recorded), matched on method + path + normalized body (object key and query order normalized, the clock fields normalized, ids and amounts kept). A cassette miss falls through to the emulator, or (with **Strict replay** on, which is what CI wants) is refused with `599 PAYPAL_EMULATOR_CASSETTE_MISS`. Replayed calls carry `x-paypal-emulator-cassette: replay` and show a `cassette` chip on the API Requests page. See [docs/cassettes](app/docs/cassettes/page.mdx).

### Scripted scenarios: one-click stories

Test Lab's **Scenarios** cards generate coherent multi-step histories with correctly ordered webhooks fired at your handler: a subscriber's first quarter (activation, renewals, a failed payment, a suspension, a recovery), purchase then refund, a chargeback the buyer wins, both authorization outcomes, and a decline, retry and recovery gauntlet. One click turns your handler's happy-path test into an integration test against a month of payment life. Offline only, and every run shows a step-by-step log of what was fired. See [docs/scenarios](app/docs/scenarios/page.mdx).

### Recorded journeys

A recorded journey is the opposite claim: one checkout your own application drove, from the call it made to the webhook your handler answered. Choose a source on the Journeys page, press **Start recording**, and check out. PayPal Emulator stamps the session id on every call its proxy records, then checks off six steps (listening, order created, buyer approved, capture, webhook verified and handler answered) from the evidence it holds. Every settled step names the recorded call, delivery or resource state behind it; a step with nothing behind it says which of four states it holds (waiting, failed, not configured, not expected) rather than guessing; and a wait never ages into a failure, because time is not evidence. Saving keeps the journey however far it got, labeled complete, failed or incomplete, and its calls are exempt from the 500-row request log cap so its evidence cannot be swept. See [docs/journeys](app/docs/journeys/page.mdx).

While a recording is open, a persistent header chip shows its elapsed time on every dashboard page and flashes only when a proxied call or webhook adds evidence. Open the chip to return to the recorder.

### Idempotency: `PayPal-Request-Id`

Send a `PayPal-Request-Id` header on POST and PATCH requests (a PayPal best practice) and the emulator honors it like production: a retry with the same id does not run the call again, so there is no duplicate order and no duplicate webhook, and it answers with the resource **as it is now**, marked with `x-paypal-emulator-idempotent-replay: 1`. The replay status, whether the body is re-read or the original bytes, and how long the id is remembered are decided per operation in `lib/emulator/idempotent-replay.ts`, whose every row says whether PayPal documents that answer or PayPal Emulator approximates it. Transient failures (429/5xx) are never cached, so retrying them with the same id re-executes.

> **Sample data implies the local emulator.** Clicking **Load sample data** sets PayPal Emulator's API target to the local emulator even when a sandbox app is selected, so a demo never fires a real API call. **Nothing is deleted:** PayPal Emulator points every store at `offline.db` and seeds it only if it is empty, so your synced sandbox rows stay in that app's own file. To go back, use **API target** at the foot of the sidebar, or open the sync menu (top-right) and click **Switch to PayPal sandbox & sync** to switch and pull that app's data in one step. On PayPal's sandbox the emulator route (`/api/mock`) is disabled, so sample records cannot leak into real data.

**How the local emulator reads at a glance:**

- The sidebar's **API target** and the header sync chip turn **violet** and read **Local emulator** / **Sample data**, so sample data is never mistaken for a fresh sync of real data. Per-type syncs are paused.
- The header's **Sandbox app** chip still names whichever app is selected, with a violet **not in use** marker beside it: the selection is saved for PayPal sandbox mode and authenticates nothing while the emulator is answering. A **✓** there means those credentials were verified with PayPal when they were last tested; it is not a live connection.
- The **Webhooks** page and **Activity** feed are pre-populated with sample events that reference the seeded orders and subscribers, so handler lookups resolve against real rows.
- The **Connect** tab leads with the official `@paypal/paypal-server-sdk` (what you ship to sandbox/production), offers `paypal-emulator-redirect.mjs`, a Node preload that runs that same SDK against the emulator with no change to your code, and provides a drop-in fetch client as the other way to talk to the emulator offline. Its last flavor, **HTTP (any language)**, is for everything that is not Node: a curl token exchange and create-order call against the recording proxy, the one assignment that points PayPal's Python server SDK at PayPal Emulator, and plain HTTP for PHP, Java and .NET, whose SDKs fix their hosts in code.

## Run the independent Next.js checkout demo

`examples/nextjs-checkout` is a separate customer storefront that exercises PayPal Emulator across a real application boundary. It has its own package, lockfile, configuration, and source. It imports nothing from PayPal Emulator.

Start both from the repository root with one command:

```bash
npm run demo
```

It runs `npm ci` in `examples/nextjs-checkout` the first time (when its `node_modules` is missing), then starts PayPal Emulator with `PAYPAL_EMULATOR_OFFLINE=1` and `PAYPAL_EMULATOR_FORWARD_URL` aimed at the storefront's webhook handler, and the storefront beside it. Each server's output is prefixed with its name, and both URLs print once both answer. Ctrl+C stops both. If either one stops on its own, for example because its port is already in use, the other is stopped too and the command exits non-zero with that server's error above it. Because `PAYPAL_EMULATOR_OFFLINE=1` pins the API target to the local emulator, switching to a PayPal sandbox app means stopping it and starting PayPal Emulator with `npm run dev`.

To run them in two terminals instead, start PayPal Emulator from the repository root:

```bash
PAYPAL_EMULATOR_OFFLINE=1 PAYPAL_EMULATOR_FORWARD_URL=http://127.0.0.1:2998/api/webhooks/paypal npm run dev
```

In another terminal, install and start the demo:

```bash
cd examples/nextjs-checkout
npm ci
npm run dev
```

While the storefront is not running, the dashboard sidebar says so under **Open example store**.

Open [127.0.0.1:2998](http://127.0.0.1:2998). Create the fixed-price order, approve it on PayPal Emulator's local buyer page, and capture it back in the storefront. PayPal Emulator records the API calls, payment, and signed webhook throughout the flow.

The storefront runs on port `2998`; PayPal Emulator remains on `2999`. See the [demo README](examples/nextjs-checkout/README.md) for configuration and validation commands.

## Run PayPal's v6 web SDK sample against PayPal Emulator

PayPal's own [v6 web SDK sample](https://github.com/paypal-examples/v6-web-sdk-sample-integration) hard-codes PayPal's sandbox host, so its server cannot be pointed at a base URL. Its server half still runs against the emulator unmodified: two `paypal-emulator-mock` credentials and `NODE_OPTIONS=--import ../../paypal-emulator-redirect.mjs` in the sample's root `.env`. Its PayPal button needs one line changed: PayPal's browser SDK looks the order up on paypal.com, so the page's SDK `<script src>` loads PayPal Emulator's shim from `http://localhost:2999/api/sdk-shim/v6/1/core` instead. The shim covers PayPal one-time payments, subscriptions and saving PayPal, approved on PayPal Emulator's checkout page, and reports every other payment method ineligible. The [docs page](app/docs/examples/paypal-v6-sample/page.mdx) has the recipe, the script swap and its limits, and a create, approve and capture walkthrough.

---

## Two payment models: orders and transactions

The Payments page lists two genuinely different PayPal objects. PayPal Emulator keeps them apart instead of flattening one into the other, and tags every row with its `kind`:

|                         | **Order** (`kind: "order"`)                                                                                                                             | **Transaction** (`kind: "transaction"`)                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| PayPal API              | Orders v2: `POST /v2/checkout/orders`                                                                                                                   | Transaction Search: `GET /v1/reporting/transactions`                                                     |
| What it is              | A checkout resource you created                                                                                                                         | A reporting record of a transaction event: pending, denied, successful, or reversed                      |
| PayPal id               | PayPal Emulator's `ORD-…` offline; PayPal's own order id for one observed on the sandbox                                                                | PayPal's `transaction_id` (not necessarily a capture id, and not unique)                                 |
| PayPal Emulator row key | The order id itself: an Orders v2 id identifies one thing                                                                                               | Derived from the immutable reporting fields: transaction id, event code, initiation date, reference pair |
| `intent`                | **Real**: `CAPTURE` or `AUTHORIZE`; it gates the lifecycle                                                                                              | **None**: the reporting API does not report one                                                          |
| Where it comes from     | The offline emulator as you build against it, the recording proxy watching one your app created, or PayPal Emulator fetching one after a buyer approval | A sync against your sandbox account (sample rows stand in offline)                                       |

Transaction Search returns no intent, so a synced row showing `CAPTURE` would be a value PayPal never sent. PayPal Emulator stores `NULL` and the UI says **Transaction**. An order's intent, by contrast, is real data: the table shows `Order · CAPTURE` / `Order · AUTHORIZE`, and it still decides whether the row offers **Capture** or **Authorize**. A reporting record gets no lifecycle buttons at all: its `transaction_id` is not guaranteed to identify a capture, so PayPal Emulator never calls order or capture endpoints with one (the server actions refuse it too).

### When one transaction id covers several rows

PayPal's Transaction Search reference says it outright, on the `transaction_id` search parameter: "A transaction ID is not unique in the reporting system. The response can list two transactions with the same ID. One transaction can be balance affecting while the other is non-balance affecting." Each row instead carries its own `transaction_event_code`, "a five-digit transaction event code that classifies the transaction type based on money movement and debit or credit". Treating `transaction_id` as a primary key is therefore not a bet on an undocumented edge case; it loses against documented behaviour, and losing means one row silently overwriting another.

PayPal Emulator therefore asks for those rows: the sync sends `balance_affecting_records_only=N`. The parameter defaults to `Y`, which returns balance-affecting rows only, the very filter that would hide the second row of PayPal's own example. So a sync can bring in rows that move no balance: a payment fee (`T0107`), a hold, a pending authorization. They appear on the Payments page as ordinary reporting **Transaction** rows, each with its own event code, beside the payment they belong to, which is what your PayPal account statement shows too.

So PayPal Emulator keys each row itself, by a **row key** derived only from the reporting fields PayPal documents as fixed: the transaction id, the event code, `transaction_initiation_date` ("when work on a transaction began") and the reference pair (`paypal_reference_id` is "PayPal exclusive. Cannot be altered.").

That initiation date gets stored in UTC. PayPal reports it "in the time zone of the account", and PayPal Emulator sorts, ranges and date-filters that column as text, so an offset timestamp would order by its wall clock instead of its instant. The **key** keeps hashing the string PayPal sent, so a link you saved before this change still resolves to the same row.

`transaction_updated_date` is deliberately left out. PayPal defines it as "the date and time when the transaction was last changed", so it moves exactly when the key must not: a row reported pending today and successful tomorrow keeps the key, and the URL, it already had, and the next sync updates it in place. The same goes for the status, the amounts, the fee and the payer.

Where two rows agree on every one of those fixed fields, PayPal Emulator drops exact repeats (rows identical in every field PayPal sent, which paging can return twice) and numbers what is left `~2`, `~3` in the order PayPal returned them. So rows that differ in anything PayPal reported are never merged, and a replayed response produces identical keys.

PayPal Emulator's URLs and database use the row key; the Payments table, the detail header and search all still show (and match) PayPal's `transaction_id`, each behind a label saying whose id it is. A link carrying a bare `transaction_id` still resolves as long as exactly one row answers to it; when several do, PayPal Emulator shows you the list rather than guessing.

A reporting record's relationship to another PayPal resource is the pair PayPal actually sends: `paypal_reference_id` and `paypal_reference_id_type`. Both are kept verbatim, and the reference is called an _order_ only when the type is `ODR`; `TXN`, `SUB`, and `PAP` are labeled as the transaction, subscription, or pre-approved payment they are.

---

## Quick setup

**You need Node.js 24 (Active LTS) and npm 11.** `.nvmrc` pins the exact version the pre-push gate and CI run: run `nvm use` (or `fnm use`) in the repo root and you get the same Node, and the same bundled npm, as every check. The gate refuses to start on another Node major. Node 20 reached end-of-life in March 2026 and Node 22 is in maintenance, so `engines` requires `>=24`, and `.npmrc` sets `engine-strict` so that `npm install` on an older Node stops with `EBADENGINE` instead of warning.

### 1. Clone the repo

```bash
git clone https://github.com/eddiejaoude/paypal-emulator.git paypal-emulator   # private: needs a GitHub account with access
cd paypal-emulator
npm install
```

Publishing or forking this template? Stamp your repo URL into this README, `package.json`, and the issue templates in one go:

```bash
npm run set-repo-url -- https://github.com/you/your-repo
```

The `cloudflared` binary is **not** downloaded automatically. The upstream package fetches whatever release is newest and verifies nothing, so PayPal Emulator does the download itself against a per-platform SHA-256 pin and deletes any binary the dependency planted without that provenance. Run `npm run tunnel:install` once to fetch the pinned release from Cloudflare's GitHub releases (or set `CLOUDFLARED_AUTO_INSTALL=1` during `npm install`, e.g. in CI). Everything except the tunnel works without it.

### 2. Start PayPal Emulator

```bash
npm run dev
```

Open [localhost:2999](http://localhost:2999): the landing page opens, with the dashboard one click away (or go straight to [localhost:2999/dashboard](http://localhost:2999/dashboard)).

### 3. Add a sandbox, or start offline

The first run lands on a short wizard, because PayPal Emulator has no credentials until you give it some.

- **Add a sandbox**: paste the Client ID and Secret of a PayPal **sandbox** app ([where to find them](#getting-your-paypal-credentials)), give it a name, and PayPal Emulator exchanges them for a token against PayPal's sandbox before storing anything. If PayPal refuses the pair, nothing is saved and the wizard says so, which is what catches a Live-tab credential rather than letting it fail hours later.
- **Start offline instead**: every step of the wizard carries this until a sandbox is connected. It lands on a populated dashboard with no PayPal account at all.

Either way there is nothing to restart: credentials go into PayPal Emulator's data directory (`.paypal-emulator/state.json`, mode 0600 on POSIX, plaintext; see [SECURITY.md](SECURITY.md)), not into `.env.local`. On Windows that mode is not enforced: neither the write mode nor `chmod` sets an ACL there, so the file inherits the data directory's ACL. Add another sandbox app at any time with **+** in the header, switch between them from the chip beside it, and manage the whole list from **Settings → Sandbox**, which is also where an app is deleted (optionally with its synced data). Those three places (the first-run wizard, the header **+**, and Settings → Sandbox) are the only ways PayPal Emulator is ever given a credential: a `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` pair left in `.env.local` is not read at all.

Only the **first-run wizard's** add also switches PayPal Emulator to PayPal's sandbox. A later add (from the header **+** or Settings) stores and selects the app and leaves the API target where it is, so adding credentials never silently reroutes a running demo. Change the target yourself with **API target** at the foot of the sidebar, or with **Switch to PayPal sandbox & sync** in the header's sync menu. Saving an app always verifies the pair against PayPal's sandbox first, whichever target is current.

`.env.local` is now optional and holds no credentials. The webhook forward target is the **Forward target** in Settings, under Webhooks & sync, and the same field is step 2 of **Connect**: it takes your app's handler on this machine (`localhost`, `127.0.0.1` or `[::1]`) and applies to the next event with no restart (see [Testing webhooks end-to-end](#testing-webhooks-end-to-end)). `PAYPAL_EMULATOR_FORWARD_URL` is the override for a host Settings will not accept, such as one on your LAN or in a container. It takes precedence, and the field is locked while it is set. To use it, copy `.env.example` to `.env.local` and set it there:

```bash
cp .env.example .env.local
```

```env
# Optional: forward to a host Settings will not accept (overrides Settings)
PAYPAL_EMULATOR_FORWARD_URL=http://192.168.1.20:3000/api/webhooks/paypal
```

On a freshly-switched sandbox the pages are empty until the first sync, and each one says why: that app has its own database, and sample rows belong to the local emulator. Open the sync menu in the header and click **Sync sandbox data** to pull that app's transactions, plans and webhook endpoints into its own database. Note that the reported payment rows come from Transaction Search, which is an opt-in feature you enable on the app at developer.paypal.com, and that a payment takes a while to show up in PayPal's reporting API. An order your app captures or authorizes through the recording proxy does not wait for that: it is listed on the Payments page straight away, marked as one PayPal Emulator observed rather than one PayPal has reported, and it stays out of the Overview figures until the reporting row lands. A create is listed the same way when your app asked PayPal for the full representation, because the minimal create answer carries no money and PayPal Emulator will not invent a currency: that order is listed when you capture or authorize it.

---

## Getting your PayPal credentials

1. Go to [developer.paypal.com/dashboard](https://developer.paypal.com/dashboard)
2. Select **Apps & Credentials**. New accounts already have a **Default Application** under **REST API apps**
3. Make sure you're on the **Sandbox** tab
4. Click your app (or create one if you don't have one yet)
5. Copy the **Client ID** and **Secret**

Your sandbox app comes with two test accounts automatically:

- **Business account**: receives payments in your integration
- **Personal account**: the buyer that approves orders and subscriptions

You can view and manage these at [developer.paypal.com/dashboard/accounts](https://developer.paypal.com/dashboard/accounts).

---

## Workflows

### Syncing your data

Open the sync menu in the header and click **Sync sandbox data**. PayPal Emulator fetches your transactions, billing plans, and webhook endpoints from the PayPal API and writes them to a local SQLite database, one file per environment, so no two datasets ever mix: a single shared `.paypal-emulator/offline.db` for the local emulator (every sandbox app sees the same emulator rows, because the emulator never reads which app is selected), and one `.paypal-emulator/sandbox.<profileId>.db` for each sandbox app you have added. Subscribers aren't fetched (PayPal has no list-subscribers API); they accumulate in real time as `BILLING.SUBSCRIPTION.*` webhook events arrive, which is why a sandbox profile never shares a file with another: those rows cannot be re-fetched, so two accounts mixed into one file could never be separated again.

Each database runs in SQLite's write-ahead log mode, so recent writes can sit in a `<name>.db-wal` file beside it. PayPal Emulator folds that log into the `.db` when it opens the file and when you stop the server, but a copy or backup of a data dir must include the `-wal` files, especially one taken while PayPal Emulator is running.

The database persists across restarts so the dashboard loads instantly. To reset one environment, open **Settings → Maintenance → Danger zone** ([localhost:2999/dashboard/settings?tab=maintenance#danger-zone](http://localhost:2999/dashboard/settings?tab=maintenance#danger-zone)) and click **Reset all data**. It deletes the current environment's synced PayPal records, subscribers, received webhook events and sync history, and everything else PayPal Emulator recorded for that environment: disputes, shipment trackers, saved payment methods, recorded API requests, journeys, workflow runs and health history. It keeps the data of the sandbox profiles you are not in, your sandbox apps and their credentials, your saved workflows and the shared settings. Subscribers only ever arrive by webhook, so a sandbox reset loses them unless you restore its backup. Offline reloads the sample data straight away; for a sandbox app, click **Sync sandbox data** again. A test suite or a coding agent runs the same reset with `POST /api/paypal-emulator/reset` or the MCP tool `reset_data`, described in the [Control API](http://localhost:2999/docs/control-api) docs.

Before it deletes anything, the reset saves a copy of the environment's database in the same data directory as `<file>.<UTC time>.bak`, for example `offline.db.20261029T021500.123Z.bak` or `sandbox.<profileId>.db.20261029T021500.123Z.bak`; a copy whose time repeats an existing one gets `-1`, `-2` and so on before `.bak` rather than replacing it. It keeps the two newest copies of each database file and deletes older ones; a reset of an environment that holds no rows writes no copy, so it cannot push the last useful one out. Deleting a profile with **Also delete its data** deletes its copies too. To restore one, stop PayPal Emulator, copy the `.bak` file over the database file it was taken from (for example `cp .paypal-emulator/offline.db.20261029T021500.123Z.bak .paypal-emulator/offline.db`), delete that file's `-wal` and `-shm` files if they are there, and start PayPal Emulator again.

If PayPal Emulator cannot open Settings, stop it and delete only that environment's database files from the data directory (`.paypal-emulator/` by default, or the directory `PAYPAL_EMULATOR_DATA_DIR` points at): `offline.db` for the local emulator, or `sandbox.<profileId>.db` for a sandbox app, together with the `-wal` and `-shm` files beside it. Then start PayPal Emulator again. Do not delete the whole data directory: it also holds `state.json`, so deleting it also deletes your stored sandbox credentials, along with every other environment's database and the subscribers in it, the offline webhook signing key, your saved workflows and your recorded cassettes.

Deleting a profile keeps its database file: tick **Also delete its data** in the delete prompt when you want the rows gone too. Adding a sandbox under a name you used before mints a **new** profile id, and therefore a new file, so a kept file is never re-attached to a different PayPal account. **Reset all data** sweeps the files of profiles that no longer exist and names each one in its confirmation, except when `.paypal-emulator/state.json` cannot be read: PayPal Emulator then cannot tell which files are orphaned, so it sweeps none of them and says so in the server log.

Two settings shape what that fetch asks for. The **sync window** (Settings → Webhooks & sync) is how many days back Transaction Search covers, and the **transaction filters** on the Payments page (status, event type, currency) are PayPal's own `transaction_status` / `transaction_type` / `transaction_currency` parameters. They narrow what PayPal RETURNS, so a row they exclude is never fetched and never stored; the line under the controls always names what the next sync will ask for. They are saved as settings rather than put in the URL, precisely because they act on the next fetch and not on the table you are looking at.

The **Sandboxes** page compares every stored sandbox app without changing the
active dashboard. It renders each existing local `sandbox.<profileId>.db` first;
an app with no file reads **Never synced** and the page does not create one.
**Check PayPal** is observational: it fetches transactions in the configured
sync window and filters, plans, webhook endpoints and remote-only balances,
then labels the checked result with its timestamp. **Sync this sandbox** fetches
again and applies the current PayPal answer through the normal replacement,
sync metadata and history path. Subscribers, received deliveries and API
request history stay local evidence and are labeled **Not comparable** because
PayPal exposes no equivalent list API. Check all and Sync all use bounded
execution, preserve each app's result when another fails, and never activate a
profile. **Open sandbox** is the explicit whole-dashboard switch.

The **Overview** also shows your account balance per currency, from `GET /v1/reporting/balances`, the one figure on that page that comes from PayPal rather than from the rows PayPal Emulator synced. PayPal states that balances can lag up to three hours, so the card prints the `last_refresh_time` it was given. Offline the emulator answers it from the payments PayPal Emulator holds, and the card says `emulator` so the number is never mistaken for a real account.

### Credentials: sandbox profiles, the inspector, and the test

Settings → Sandbox carries three tools for the commonest failure in a PayPal integration, a 401 you cannot explain:

- **Token inspector**: every `POST /v1/oauth2/token` the recording proxy saw, with its `app_id`, its granted scopes and a live countdown to expiry. The access token itself is never stored: the proxy redacts the OAuth response by allow-list on the way in, so what you see is what survives that (`token_type`, `expires_in`, `scope`, `app_id`, `nonce`, and the OAuth error fields).
- **Test credentials**: runs an exchange right now, with no cache, against whichever API base the current mode resolves to, and explains a refusal in plain words. A 401 here is almost always credentials from the wrong tab of the developer dashboard, and the explainer says so. PayPal's own answer (its JSON, error code and debug id) is written to the terminal running PayPal Emulator under the short reference the card names, never into the card.
- **Sandbox profiles**: several sandbox apps, switchable in a click from the header chip, wherever you are; **Settings → Sandbox** lists them, adds one, and is where one is deleted. A profile is the ONLY way PayPal Emulator holds a PayPal credential: there is no environment fallback of any kind, and adding one requires PayPal's sandbox to accept the pair first, so every stored profile is a pair that has authenticated at least once. PayPal Emulator records the `app_id` PayPal reported and when it last worked, next to the name and notes you typed, because two sandbox apps are otherwise indistinguishable. **Secrets live in PayPal Emulator's data directory (`.paypal-emulator/state.json`, mode 0600 on POSIX, plaintext), and PayPal Emulator never writes to your `.env.local`.** Switching profiles drops the cached access token immediately, so the next call is made as the app you just chose, and it moves the tunnel's webhook registration to that app. Each profile also has its own database file (`.paypal-emulator/sandbox.<profileId>.db`), so two sandbox accounts never share a dataset. Profiles are shared across environments and survive **Reset all data** (which clears one environment's database, not your settings); delete a profile from the same card to remove its secret, and tick **Also delete its data** there when you want its database file gone too.

### Editing a webhook endpoint

The **Webhooks** page can change which events a registered endpoint receives, in place, via `PATCH /v1/notifications/webhooks/{id}`. That keeps the webhook id (the id every stored delivery, every `verify-webhook-signature` call and PayPal's own simulator refer to), which deleting and re-registering does not.

### Testing webhooks end-to-end

This is where PayPal Emulator shines. The full flow:

1. Set the **Forward target** in Settings → Webhooks & sync, or in step 2 of **Connect**, to your app's webhook handler (e.g. `http://localhost:3000/api/webhooks/paypal`). It applies to the next event with no restart. The field accepts this machine only; for another host, set `PAYPAL_EMULATOR_FORWARD_URL` in `.env.local` instead, which takes precedence. Connect step 2 also has the handler for Next.js, Laravel and Django, the webhook id and certificate URL to verify with, and **Fire PAYMENT.CAPTURE.COMPLETED at my handler**, which shows your handler's status, latency and answer with a link to the delivery
2. Click **Enable tunnel** in the header: PayPal Emulator spins up a Cloudflare Quick Tunnel and registers it as a webhook endpoint with your PayPal app automatically
3. Trigger a payment or subscription event in your integration
4. PayPal sends the webhook to the tunnel → PayPal Emulator verifies the signature with PayPal → PayPal Emulator forwards it to your local handler → your handler's answer goes back to PayPal, so a handler that fails gets PayPal's own retries and every redelivery reaches it again ([details](http://localhost:2999/docs/webhooks#acknowledgment-and-redelivery))
5. Watch the event appear in real time on the **Webhooks** page, including the payload, delivery status, and any forwarding errors
6. From the payload drawer, **Copy TS type** to get generated TypeScript interfaces for the exact payload delivered, or **Download fixture** to save the body as JSON for your test suite

No Cloudflare account needed. The tunnel URL changes on each restart (Quick Tunnels are ephemeral), but PayPal Emulator re-registers it with PayPal automatically.

**PayPal Emulator fails closed.** A delivery whose signature verification returns `FAILURE`, or one that arrives through the public tunnel with no confirmed signature, is **stored and shown with its rejection reason, and never forwarded to your app**. "Received", "verified", "forwarded" and "processed" are tracked as four independent states, so a rejected event is never reported as delivered. Verified deliveries, offline PayPal Emulator-signed events, and polled events forward exactly as before. The one escape hatch, `PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true`, is for local development only; see [the webhook docs](http://localhost:2999/docs/webhooks) or `.env.example`.

**A PayPal outage doesn't lose events.** If PayPal Emulator can't _reach_ PayPal to check a signature, that isn't a failure: it's a missing answer. The delivery is held as `verification-pending`, nothing is forwarded, and PayPal Emulator answers with a retryable status so PayPal redelivers (a 2xx would tell PayPal the event was handled and it would never send it again). When a redelivery verifies, the held event is promoted, applied to PayPal Emulator's data once, and relayed to your handler; you can also hit **Re-verify signature** in the UI to ask PayPal yourself.

**No tunnel possible?** Open the chevron next to **Enable tunnel** and pick **Poll PayPal**: PayPal Emulator pulls new events from PayPal's API every few seconds and forwards them identically, with no inbound connectivity needed (the chip shows orange while polling). It needs the **PayPal sandbox** API target and a stored sandbox app; on the emulator it refuses to start, because the emulator already delivers to your forward URL and PayPal holds no history to poll. Signature verification still works: forwards are PayPal Emulator-signed, and the `/api/paypal` proxy answers `verify-webhook-signature` for them locally (real tamper-detection included), so a handler that verifies through PayPal Emulator's API base behaves identically to tunnel mode, with no dev-only branching. Duplicates are impossible: events are deduped durably by PayPal's event id (plus a cross-mode check against tunnel-received deliveries).

Poll mode is built for busy windows and flaky ones. PayPal's webhooks-events list paginates by HATEOAS links only, so PayPal Emulator follows `next` until the window is exhausted (up to 20 pages per pass, and it says so in the log rather than truncating quietly) before moving its watermark, so a busier-than-one-page window is relayed in full, in creation order. That watermark is **persisted**, so restarting PayPal Emulator resumes where the last session stopped instead of skipping whatever arrived while it was down (clamped to PayPal's ~30-day event history). And a failing PayPal is not re-requested every tick: consecutive failures back the relay off exponentially from the configured interval up to a minute, honoring any `Retry-After` PayPal sent, resetting on the first success; the header chip shows the wait.

The tunnel also **self-heals**: brief network drops are absorbed by cloudflared itself, and if the process dies outright (crash, machine sleep), PayPal Emulator respawns it with backoff (up to 8 attempts over ~2 minutes) and re-registers the webhook on the fresh URL. The header chip shows an amber **"Tunnel reconnecting…"** state while this happens, and turns into a clear error if recovery gives up. Events PayPal sends during the downtime window don't reach PayPal Emulator (they remain visible on PayPal's side).

### Firing test events from the Test Lab

The **Test Lab** page (`/dashboard/sandbox`) lets you make real API calls and test your webhook handler without needing to trigger a full payment flow:

- **Orders**: create an order via the Orders v2 API, get the approval URL, then capture it
- **Subscriptions**: create a subscription against one of your billing plans
- **Webhook Simulator**: fire a mock webhook event seeded with a real order or subscription from PayPal Emulator. The payload contains the actual resource ID, amount, and customer email so your handler can do a real database lookup

### Handler coverage report

The **Webhooks** page includes a per-event-type coverage report: which of the must-handle event types PayPal Emulator tracks (captures, pending settlements, refunds, reversals, denials, subscription lifecycle, plan changes, renewals, expiries, disputes) your handler has actually **accepted** (returned 2xx for), which it rejects, which were never forwarded, which PayPal Emulator refused to forward (failed verification), and which it has never seen, with each gap linking straight to the Test Lab simulator preseeded with that event type. Seeded sample events are excluded, so coverage reflects your real handler, not fixtures.

> The Test Lab names its target (**Local emulator** or **PayPal sandbox**) at the top of the page and beside its response console, so you can see where an action lands before you press it. Emulator-only tools (magic amounts, the idempotency card, scripted scenarios) appear only there, and PayPal's test-card guidance only on the sandbox.

---

## Log in with PayPal, offline

PayPal Emulator also serves a mock Log in with PayPal provider for development: a consent page at `/connect` where you pick one of three synthetic identities, the `authorization_code` grant on `POST /v1/oauth2/token`, and both Identity v1 user-info paths. Register your app's client id, secret and exact callback URL in `PAYPAL_EMULATOR_LOGIN_CLIENTS` (see [Configuration](#configuration)), then give any OAuth 2.0 library the three URLs. The identities are synthetic and prove nothing about any PayPal account, and a login token is refused on every payment route. The [Log in with PayPal guide](http://localhost:2999/docs/log-in-with-paypal) walks through the flow with curl and covers the request rules, the errors and the switch to PayPal's Sandbox.

`examples/nextjs-login` is an independent Next.js app on port `2997` that signs its users in through the provider with Better Auth; its [README](examples/nextjs-login/README.md) has the commands. For NextAuth.js v4 and Auth.js v5, the guide has a [configuration snippet for each](http://localhost:2999/docs/log-in-with-paypal#nextauthjs-and-authjs), run against the provider before it was written down. Supabase Auth cannot use the provider offline today, because it refuses loopback provider URLs; the [Supabase page](http://localhost:2999/docs/examples/supabase-login) explains why and configures PayPal's Sandbox instead.

---

## Configuration

There are no credential variables here, and none is consulted: PayPal sandbox credentials are added in the dashboard (the first-run wizard, the header **+**, or Settings → Sandbox) and stored in `.paypal-emulator/state.json`. A `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` pair left in `.env.local` is ignored outright, so deleting those two lines changes nothing. Everything below is optional. A `PAYPAL_EMULATOR_*` variable that PayPal Emulator does not read is reported at startup, one line per name, so a misspelled one does not go unnoticed.

| Variable                             | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYPAL_EMULATOR_OFFLINE`            | No       | Set to `1` to pin the local emulator: sample data whatever sandbox apps are stored, no first-run wizard, a locked API target, and a sync menu that only offers **Reload samples**. Remove it **and restart** to switch                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PAYPAL_EMULATOR_MCP`                | No       | Set to `1` to turn the [MCP endpoint](#mcp-server) on at startup, for a coding agent with no toolbar to click. Exactly `1`; any other value leaves it to the MCP chip in the header (**MCP off** / **MCP on**). While set, the chip cannot turn it off and nothing is written: remove it **and restart** to go back to what the chip last stored. The endpoint's Host and Origin checks are unchanged                                                                                                                                                                                                                                                                     |
| `PAYPAL_ENVIRONMENT`                 | No       | Refuses startup when set to `live`; PayPal Emulator never targets live. Nothing else reads it; pin offline with `PAYPAL_EMULATOR_OFFLINE=1` instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PAYPAL_EMULATOR_FORWARD_URL`        | No       | Overrides the **Forward target** in Settings, for a host Settings will not accept (your LAN or a container). Takes precedence and locks that field. Works offline too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PAYPAL_EMULATOR_TRUSTED_HOSTS`      | No       | Comma-separated host names or IP literals (`10.0.2.2,paypal-emulator,[fd00::1]`, no port, no wildcard) that PayPal Emulator answers in addition to `localhost`, `127.0.0.1` and `[::1]`: for an app in another container, the Android emulator, or a phone on your LAN. Widens the Host check only: the Origin check and the tunnel gate are unchanged, and a reachable bind is still your own start command. Anyone who can reach the port under a listed name gets the same access as localhost. Printed at startup; see [SECURITY.md](SECURITY.md) and [/docs/modes](http://localhost:2999/docs/modes#reaching-paypal-emulator-from-a-container-emulator-or-phone)     |
| `PAYPAL_EMULATOR_LOGIN_CLIENTS`      | No       | Registers the mock [Log in with PayPal](http://localhost:2999/docs/log-in-with-paypal) clients: a JSON array of objects with exactly `client_id`, `client_secret` and `redirect_uris` (1 to 20 clients, each with 1 to 10 redirect URIs matched exactly). The code exchange checks the pair against it. Unset, the `/connect` consent page says no client is registered. Restart after changing it                                                                                                                                                                                                                                                                        |
| `PORT`                               | No       | Set by Next.js, not by you: the port PayPal Emulator is listening on, which `-p 2999` in the `dev` and `start` scripts decides. PayPal Emulator builds its own address from it, so after a port change (edit `-p` in `package.json`, or run `npx next dev -p 4000 -H 127.0.0.1`) the proxy URL on Connect, the Health emulator probe and the tunnel all follow with no other setting. The `npm run catalog:*` CLI is a separate process and reads `PAYPAL_EMULATOR_URL` instead, so set that as well, and `npm run demo` waits for PayPal Emulator on 2999 (`scripts/demo.mjs`), so it needs the `dev` script left at 2999. A `PORT` line in `.env.local` changes nothing |
| `PAYPAL_EMULATOR_MOCK_URL`           | No       | Override the local emulator URL, used for self-calls; its origin is the one in the proxy URL Connect shows. Defaults to `/api/mock` on the port PayPal Emulator is listening on (`http://localhost:2999/api/mock` under the npm scripts). Not needed for a port change; a loopback value still wins over the port                                                                                                                                                                                                                                                                                                                                                         |
| `PAYPAL_EMULATOR_ALLOW_LIVE`         | No       | Refuses to run if set: PayPal Emulator never targets live                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PAYPAL_EMULATOR_FORWARD_UNVERIFIED` | No       | Development-only escape hatch: forward deliveries that FAIL signature verification. Off by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PAYPAL_EMULATOR_PAYPAL_API_BASE`    | No       | Testing seam: point PayPal Emulator's PayPal client at a loopback stand-in. Loopback-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID`  | No       | Testing seam: seed the registered tunnel webhook id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PAYPAL_EMULATOR_E2E`                | No       | Testing seam: set to `1` to expose the e2e-only routes (the throw routes that force an error boundary, and the CSP probe that renders a stored payload unescaped), and to leave out the wiring block PayPal Emulator prints at startup (as `CI` does). Only the e2e suite's `offline` server sets it. Off in any normal build                                                                                                                                                                                                                                                                                                                                             |
| `PAYPAL_EMULATOR_POLL_INTERVAL_MS`   | No       | Poll-mode check interval (default 10000, clamped 2000 to 60000)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS` | No       | How long after their last sync billing plans and webhook endpoints are refreshed when a tab comes back into view, in milliseconds (default 300000, five minutes). Testing seam: the e2e suite shortens it                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `E2E_PORT`                           | No       | Base of the descending port window the e2e suite binds (default 3999). Read by `playwright.config.ts` and the specs, never by PayPal Emulator                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PW_PR_EVIDENCE`                     | No       | Test-only switch: `1` turns on the pull request evidence mode for a focused Playwright run (video, trace, pinned viewport, color scheme, motion, timezone and clock). See CONTRIBUTING, "Pull request evidence"                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PW_PR_EVIDENCE_PHASE`               | No       | Test-only: `before` or `after`, the half of the pair an evidence run captures. `captureEvidence` writes to the ignored `pr-evidence/<phase>/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PAYPAL_EMULATOR_DATA_DIR`           | No       | Where PayPal Emulator keeps its local data (databases + `state.json`). Relative to the repo root, defaults to `.paypal-emulator`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PAYPAL_EMULATOR_CATALOG_FILE`       | No       | Path to the catalog-as-code source file. Relative to the working directory, or absolute; a blank value is refused rather than treated as a filename. Defaults to `paypal.catalog.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `PAYPAL_EMULATOR_CATALOG_LOCKFILE`   | No       | Path to the catalog lockfile that records what was applied to sandbox. Same rules as `PAYPAL_EMULATOR_CATALOG_FILE`. Defaults to `paypal.catalog.lock.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `PAYPAL_EMULATOR_URL`                | No       | Only read by the `npm run catalog:*` CLI: the running PayPal Emulator it talks to. Defaults to `http://127.0.0.1:2999`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CLOUDFLARED_AUTO_INSTALL`           | No       | Set to `1` to let `npm install` download the `cloudflared` binary (opt-in, e.g. in CI). Off by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CLOUDFLARED_VERSION`                | No       | Which `cloudflared` release `npm run tunnel:install` fetches. Defaults to the pinned version in `scripts/postinstall.cjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CLOUDFLARED_SHA256`                 | No       | SHA-256 of the cloudflared asset for your platform. Only needed with a `CLOUDFLARED_VERSION` the script has no digest for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

---

## Features

The complete inventory lives in one place: [`lib/features.ts`](lib/features.ts), rendered as a matrix at [`/docs/features`](http://localhost:2999/docs/features), with one row per capability and the page that covers it. The landing page's feature cards are drawn from that same list, so the two can never drift, and this README no longer keeps a third copy that quietly goes stale.

By area:

- **The offline emulator**: Orders v2 end-to-end with production's guards, authorize → capture → void, partial refunds, buyer approval page, OAuth token exchange, a mock Log in with PayPal provider with synthetic identities, `PayPal-Request-Id` idempotency, failure simulation via magic amounts, pending eCheck captures, disputes, and a seeded dataset that demonstrates all of it. Most requests are validated against **PayPal's own published OpenAPI documents** (vendored at a pinned commit in `lib/emulator/openapi/specs`) before they are served, so a request that would 400 in sandbox 400s here first, with PayPal's `INVALID_REQUEST` envelope and its documented `details[].issue` names. Which operations those are, which are validated by their handler instead, and which are validated by nothing is answered per operation by the [compatibility evidence matrix](http://localhost:2999/docs/compatibility), alongside the deliberate differences, the contract coverage and the last sandbox comparison each one has. Missing evidence there reads `not verified` rather than as a blank.
- **Subscriptions & billing**: the Subscriptions v1 lifecycle, time-travel (renewals, failed payments, trials), plan changes, the plan/subscriber list, and catalog-as-code
- **Webhooks**: Cloudflare tunnel with auto-registration, poll mode, fail-closed forwarding, real signature verification offline, handler coverage, the event feed and payload tools, resend, endpoint management, and the scripted scenarios
- **Your integration, observed**: the overview dashboard, payments with timelines, orders and reporting transactions kept distinct, customers, the recording API proxy and its request inspector, recorded journeys, `Cmd+K` search, and pagination
- **Tooling & automation**: the MCP server, the Connect wizard, the mode-aware Test Lab, the API Explorer over PayPal's published operation catalog, saved API workflows, test cards and sandbox accounts, and these docs served locally
- **Environments & operations**: environment switching, a local database per environment, sync and sync history, per-mode health checks with 14 days of API and webhook behavior history, the redacted diagnostic bundle, and reset

---

## MCP server

PayPal Emulator exposes every tool it has to AI coding agents (Claude Code, Cursor, …) over the **Model Context Protocol**. Click **MCP off** in the header to enable the endpoint, or start PayPal Emulator with `PAYPAL_EMULATOR_MCP=1`, then point your agent at it:

```bash
claude mcp add --transport http paypal-emulator http://127.0.0.1:2999/api/mcp
```

The agent can now drive the same things you drive from the dashboard (`sync`, `set_mode`, `start_tunnel`, `create_order` / `capture_order` / `refund_order`, `create_subscription`, `catalog_apply`), stand in for the buyer offline (`approve_order`, `approve_subscription`, `cancel_approval`), and read back what your integration did (`list_payments`, `list_webhook_events`, `get_status`, `get_health`). Its `initialize` answer tells the agent how PayPal Emulator is wired: call `get_status` first, the base URL and credentials for the app under test, and the create, approve, capture sequence. It uses the **Streamable HTTP** transport (a route handler in PayPal Emulator's own server, no extra process), mirrors PayPal Emulator's current mode, and is **off by default**. It's bound to `127.0.0.1`, rejects cross-origin requests, and has only offline and sandbox to switch between, so there is no live mode a tool call could reach. Full tool list and details: [`/docs/mcp`](http://localhost:2999/docs/mcp).

---

## Project structure

```
paypal-emulator/
├── proxy.ts                     # Host gate: tunnel traffic may only POST the webhook route
├── paypal.catalog.ts            # Catalog-as-code source (override with PAYPAL_EMULATOR_CATALOG_FILE)
├── playwright.config.ts         # One e2e PayPal Emulator server per environment a spec needs, and the projects
├── app/
│   ├── page.tsx                 # Landing page
│   ├── error.tsx                # Route error boundary
│   ├── global-error.tsx         # The root boundary — a crash in the layout itself
│   ├── actions/                 # 30 Server Action modules + the shared result helper
│   ├── api/
│   │   ├── paypal/[...path]/    # Recording proxy — the one base URL your app points at
│   │   ├── mock/[...path]/      # PayPal API emulator (what the proxy forwards to offline)
│   │   ├── mcp/                 # MCP server over Streamable HTTP, off by default
│   │   ├── catalog/[action]/    # What the `npm run catalog:*` CLI talks to (PAYPAL_EMULATOR_URL)
│   │   ├── webhooks/paypal/     # Receives tunnel events, verifies, forwards to your app
│   │   ├── paypal-emulator/              # sync-status, search, activity (+ seen), health, workflows (+ run), csp-report, and the SSE stream
│   │   └── health/              # forward-target and example-store: is your app, or the bundled store, up?
│   ├── approve/                 # Buyer approval page — offline's stand-in for paypal.com
│   ├── connect/                 # Log in with PayPal consent page: offline's stand-in for paypal.com/connect
│   ├── setup/                   # Optional credential wizard (offline needs none)
│   ├── docs/                    # The MDX docs served at /docs — an index plus 33 pages
│   ├── paypal-emulator-throw/            # Throws on render, to prove the boundary; see PAYPAL_EMULATOR_E2E
│   ├── paypal-emulator-csp-probe/        # Renders a stored payload unescaped, to prove the CSP refuses it; see PAYPAL_EMULATOR_E2E
│   └── dashboard/
│       ├── page.tsx             # Overview stats
│       ├── @modal/              # Parallel slot: /approve intercepted as a dialog
│       ├── activity/            # Full activity feed, grouped by payment or subscription, paginated
│       ├── connect/             # Point your app at PayPal Emulator; offline → sandbox
│       ├── payments/            # Payments list + timeline (+ detail pages)
│       ├── subscriptions/       # Billing plans + subscribers (+ per-subscription pages)
│       ├── customers/           # Customer profiles (payments + subs joined on email), with their vault
│       ├── disputes/            # Disputes list + the responses each one accepts
│       ├── invoices/            # Invoicing v2 list (+ per-invoice pages)
│       ├── payouts/             # Payout batches and their items (+ per-batch pages)
│       ├── webhooks/            # Event feed, payload inspector, endpoint manager
│       ├── requests/            # Recording proxy log + error explainer
│       ├── journeys/            # Recorded journeys: the list, the guided recording, one saved journey
│       ├── sandbox/             # Test Lab: API tester + webhook simulator
│       ├── explorer/            # API Explorer: any published PayPal operation, as a form
│       ├── workflows/           # Saved API workflows: the list, one workflow's runs and definition
│       ├── catalog/             # Catalog-as-code browser, editor and apply
│       ├── accounts/            # Sandbox buyer/seller accounts, test cards
│       ├── health/              # Readiness checks (mode-aware) and behavior history
│       ├── logs/                # Sync run history
│       ├── paypal-emulator-throw/        # The same throw, inside the dashboard layout
│       └── settings/            # Credentials, sync controls, chaos, cassettes, data management
├── components/
│   ├── landing/                 # The landing page's flow diagram (@xyflow/react)
│   ├── layout/
│   │   ├── sidebar.tsx          # Grouped nav with foldable sections + activity feed + unseen badges
│   │   ├── activity-icon.tsx    # One icon + color map per feed item type
│   │   ├── nav-items.ts         # The nav pages, labels and groups — one definition
│   │   ├── header/              # The top bar: search, sync chip, relay + MCP toggles
│   │   └── command-palette.tsx  # Cmd+K search over pages, actions and records
│   ├── dashboard/               # Page-specific client components
│   │   ├── test-lab/            # Test Lab: one module per panel + the shared console
│   │   ├── explorer/            # API Explorer: operation picker, schema form, response
│   │   ├── workflows/           # Workflows: create, run controls, run view, definition editor
│   │   ├── webhooks/            # Event feed, payload drawer, endpoints, coverage strip
│   │   └── catalog/             # Catalog editor state, validation and generated code
│   ├── approval/                # The approval card and its Approve / Cancel buttons
│   ├── login/                   # The Log in with PayPal consent form and its two choices
│   ├── docs/                    # The docs nav + the matrix /docs/features renders
│   ├── dev/                     # throw-on-render, what the two throw routes render
│   └── ui/                      # Badge, StatCard, empty states, shared primitives
├── lib/
│   ├── emulator/
│   │   ├── handlers.ts          # Public entry — re-exports the router
│   │   ├── handlers/            # One module per PayPal API (orders, payments, …) + router.ts
│   │   ├── events.ts            # Webhook envelopes, delivery, lifecycle transitions
│   │   ├── openapi/             # PayPal's published request contracts (pinned) + the validator
│   │   └── seed.ts              # Sample dataset seeding for offline mode
│   ├── catalog/                 # Catalog-as-code: load, diff, apply, codegen, lockfile
│   ├── explorer/                # The generated operation catalog + request building
│   ├── workflow.ts              # Saved workflows: the declarative format, templates, assertions
│   ├── workflow-runner.ts       # Runs a workflow: pauses, resumes, retries with the same request ids
│   ├── workflow-store.ts        # Workflow definitions as files, runs per environment
│   ├── mcp/                     # The MCP server, its tools and their validation
│   ├── db.ts                    # LibSQL (SQLite) singleton + schema
│   ├── env.ts                   # Mode resolution (offline/sandbox) + config helpers
│   ├── paypal.ts                # Data layer — reads SQLite after sync, falls back to mock
│   ├── paypal-api.ts            # PayPal REST API client (real HTTP, used by sync + sandbox)
│   ├── sync-store.ts            # SQLite read/write + sync_meta tracking
│   ├── webhook-store.ts         # Received-event persistence + forward attempts
│   ├── tunnel.ts                # cloudflared process manager
│   ├── activity.ts              # Activity feed builder — sidebar panel and page
│   ├── activity-groups.ts       # Correlates the feed into the Activity page's expandable groups
│   ├── activity-store.ts        # Ingest-time unseen count + the seen watermark
│   ├── event-bus.ts             # In-process events → SSE stream
│   ├── format.ts                # Date, currency, duration formatters
│   └── mock.ts                  # Static fallback sample data (pre-sync only)
├── scripts/
│   ├── check-docs.mjs           # npm run check:docs — the documentation drift gate
│   ├── populated-data-dir-gate.mjs  # npm run test:unit:populated: the unit suite against a data dir with data in it
│   ├── audit-gate.mjs           # npm run audit:prod: production dependency advisories, PayPal Emulator and every example app
│   ├── example-gate.mjs         # npm run examples:check | examples:e2e: the example apps' checks, and the one list of examples
│   ├── coverage-merge.mjs       # npm run coverage:merge — unit + e2e into one report
│   ├── coverage-gate.mjs        # npm run coverage:gate — the floors and the patch gate
│   ├── git-env.mjs              # Child environment without inherited GIT_* variables
│   ├── coverage-e2e.mjs         # Builds coverage/e2e once the servers have flushed, then checks e2e.lines
│   ├── coverage-common.mjs      # Shared configuration for the three coverage scripts
│   ├── flaky-report.mjs         # Names the specs that failed and then passed on retry
│   ├── catalog.mjs              # npm run catalog:status | plan | apply
│   ├── vendor-openapi.mjs       # npm run paypal:vendor | paypal:check, the pinned PayPal documents
│   ├── openapi-drift.mjs        # npm run paypal:drift, is the pin still what upstream main serves?
│   ├── set-repo-url.mjs         # npm run set-repo-url — stamps a fork's own URL
│   ├── clean.mjs                # npm run clean: removes build, test and coverage output, never .paypal-emulator
│   ├── demo.mjs                 # npm run demo: PayPal Emulator and the checkout demo together, offline
│   ├── route-bundle.mjs         # npm run bundle:routes: First Load JS per route, read from an existing .next/
│   ├── postinstall.cjs          # Opt-in cloudflared download (npm run tunnel:install)
│   └── workflows-run.mjs        # npm run workflows:run: saved workflows, headless, for local CI
├── tests/
│   ├── unit/                    # Vitest project `unit` — logic, stores, policies, scripts
│   ├── component/               # Vitest project `component` — one component or hook
│   ├── contract/                # Opt-in contracts against PayPal's sandbox (credentials)
│   └── support/                 # Shared helpers: temp data dirs, indexed reads
├── examples/
│   ├── nextjs-checkout/         # Independent storefront demo (npm run demo)
│   └── nextjs-login/            # Independent Log in with PayPal demo, with Better Auth
├── e2e/
│   ├── support/                 # The port map, the coverage fixture, the loopback fakes
│   └── visual.spec.ts-snapshots/ # The committed macOS and Linux baselines
└── types/
    └── index.ts                 # Shared types — incl. the Order / PaymentTransaction split
```

---

## Documentation

PayPal Emulator ships its own docs at [localhost:2999/docs](http://localhost:2999/docs). MDX pages cover every feature: the emulator's API surface, magic amounts, idempotency, the webhook pipeline and signing contract, subscriptions, disputes, the scripted scenarios, recorded journeys, the recording proxy, cassette record & replay, the mock Log in with PayPal provider, and the MCP server. The Docs link lives in the dashboard sidebar footer.

---

## Testing

The e2e suite and the pre-push gate run Chromium and WebKit projects, so install both browser engines once per machine (and again after a Playwright upgrade) before your first `npm test` or push. Without them the run builds the app first and then fails on a missing browser executable.

```bash
npx playwright install --with-deps chromium webkit
```

```bash
npm test                  # full Playwright e2e suite
npm run test:ui           # interactive Playwright UI mode
npm run test:unit         # vitest unit + component projects (status mappings, currency-safe aggregates)
npm run test:unit:populated # the unit suite in a throwaway worktree whose .paypal-emulator/ has data: the case #285 broke
npm run test:e2e:coverage # the e2e suite under coverage — what the coverage gate merges
npm run check:docs        # documentation drift: env table + .env.example, the known PAYPAL_EMULATOR_* names, module-load env reads, the project tree, links, routes, anchors, placeholders, architecture citations
npm run examples:check    # every example app under examples/: format:check, lint, typecheck, test:unit (npm ci first when needed)
npm run examples:e2e -- origin/main # each example app's Playwright suite, when origin/main...HEAD changes one of its triggers; no base runs all
npm run test:contract     # opt-in: contracts against PayPal's sandbox + emulator drift (needs credentials)
npm run clean             # removes .next, coverage, .coverage, playwright-report, test-results, .tmp-*; never .paypal-emulator
npm run bundle:routes     # First Load JS per route from the build manifests (raw, gzip, page only); defaults to the two journeys routes
```

`npm run bundle:routes` measures whatever `.next/` holds and never builds, so run `npm run build` first; a stale build gives stale numbers, and a missing build or route exits non-zero naming the missing file. Pass routes as their `app/` page paths to measure others, quoting any with brackets so the shell leaves them alone: `npm run bundle:routes -- /dashboard/webhooks '/dashboard/payments/[id]'`. Sizes are in kB of 1024 bytes. Next.js 16 no longer prints First Load JS in `next build` output, so this is the number to quote before and after a bundle change.

The e2e suite runs one PayPal Emulator server per environment a spec needs, each on its own port. Two data directories sit side by side at the repository root and have different owners: `.paypal-emulator/` is your developer data (databases, webhook history, cassettes, the offline signing key and your sandbox credentials), and `.paypal-emulator-e2e/` is disposable test data. Each of the 12 servers owns one child of `.paypal-emulator-e2e/` (`.paypal-emulator-e2e/offline/`, `.paypal-emulator-e2e/switch/`, `.paypal-emulator-e2e/visual/`, …, named in `e2e/support/data-dirs.mjs`) and wipes it when it boots. The wipe refuses, before deleting anything, every path that is not one of those children: `.paypal-emulator/` and anything in it, the repository root, `.paypal-emulator-e2e/` itself, its siblings, a `..` path, and a symbolic link. So nothing the suite does touches your real `.paypal-emulator/` data, nor your working tree: each server's catalog file and catalog lockfile are pointed inside that same throwaway directory, and a reporter compares `git status --porcelain` from before the run to after and fails the run if anything moved. `.paypal-emulator-e2e/` can be deleted whenever no e2e run is going. A machine that ran the suite before #830 also carries stale test data that no reset touches now, because the wipe refuses `.paypal-emulator-e2e/` itself: the flat `.paypal-emulator-*` directories at the root (`.paypal-emulator-switch/`, `.paypal-emulator-visual/`, …), and the old offline server's data directly in `.paypal-emulator-e2e/`, which is every entry there that is not one of the 12 children (`offline.db` and its `-wal`/`-shm` files, `state.json`, `paypal.catalog.generated.ts`, `paypal.catalog.lock.json`, `cassettes/`). All of it is disposable and stays gitignored; delete it once no test server is running. Nothing migrates those databases.

Most specs run against the offline server on port 3999. Four more carry dummy credentials with every PayPal call routed to a loopback fake (`e2e/support/fake-paypal.mjs`), the only way a successful sync, a registered tunnel webhook, cassette recording and a _failed_ first sync can each be proven. So the suite never reads your credentials and never leaves the machine. The environment-switch server used to be the exception, and it made more calls than anyone had counted: two token exchanges per forward switch (the first-sync attempt, plus the Overview's balance card, whose one-entry 60-second cache the mode flip invalidates) and one more per uncached `/dashboard` render. It now gets those same 401s from a fake of its own (#229). `playwright.config.ts` explains each server, and `E2E_PORT` shifts the whole port window when 3999 is busy.

It covers the dashboard pages, the stateful emulator lifecycle (create → approve → capture → refund, including the real 422 error shapes and the subscription APPROVAL_PENDING → approve → ACTIVE flow), the webhook receive/replay/retry route, the tunnel host gate, the MCP endpoint (enable from the toolbar → initialize → tools/list → tools/call), and the surface audits: axe over every route the app ships, a Pixel 7 project, a WebKit project, and the frozen-clock visual baselines. Unit tests cover the PayPal Transaction Search status mapping, the per-currency revenue/refund/fee aggregates against a real temporary SQLite database, the order/transaction split (reporting rows carry no intent, reference id + type survive a round trip), and the MCP JSON-RPC protocol layer and tool-registry contract.

**No CI run guards `main`.** GitHub Actions is off for this repository (the monthly allowance is spent, which is a decision rather than an outage), so the workflows under `.github/workflows/` are kept for when it returns, and nothing runs on a push or a pull request. The local gate is the machine of record instead, and `.husky/pre-push` is where it runs: thirteen steps, printing each one as `[pre-push N/13]` and aborting the push on the first failure. The steps are `format:check`, `check:docs`, `lint`, `typecheck`, a refusal of any focused test (`playwright test --forbid-only --list`), `test:unit` with `--allowOnly=false`, `test:unit:populated` (the same suite in a throwaway worktree whose `.paypal-emulator/` has data in it), `build`, `audit:prod`, `examples:check` (every example app's `format:check`, `lint`, `typecheck` and `test:unit`), `test:e2e:coverage`, then `coverage:merge` and `coverage:gate` against a freshly fetched `origin/main`, and last `examples:e2e`, which runs an example app's Playwright suite only when the branch changes that example or the emulator code it signs in against, and names every suite it skipped and why. Those are `ci.yml`'s gates in `ci.yml`'s order, minus the flake report (inert with no retries), plus the two focused-test guards, which CI gets from `$CI` and a laptop does not, and plus what the example apps' own workflows run. A full run is about five minutes on an M4 Pro, four of them Playwright, and a few more when an example's suite runs. It refuses rather than pretends: the gates measure your working tree, so a dirty tree or a push of anything but HEAD is turned away, and so is a push over an SSH connection with no keepalive to outlive those five minutes, which is how a green gate used to end in a lost push and exit 141 (#307). It adds no bypass of its own; git's `--no-verify` is for a branch you already know is broken. `core.hooksPath` is the tracked `.husky` directory and both hooks are committed executable, so the gate runs in every clone after one `npm install` (whose `prepare` script writes that config), and in every linked worktree of it without an install having happened there: it used to be husky's gitignored `.husky/_`, and a worktree that was never `npm install`ed pushed with no gates and no message at all (#288). [CONTRIBUTING.md](./CONTRIBUTING.md#before-you-open-a-pr) walks through each step.

**Secrets are scanned on your machine, by both hooks.** Before anything else, `.husky/pre-commit` runs [gitleaks](https://github.com/gitleaks/gitleaks) over the staged changes and `.husky/pre-push` runs it over every commit the push would publish, both with `.gitleaks.toml`, which adds PayPal client secret and access token rules to gitleaks' defaults. A hit refuses the commit or push and names the file, line and rule without printing the value, and a machine without gitleaks is refused with the install line rather than skipped: install it with `brew install gitleaks` before your first commit. GitHub secret scanning is not enabled on this repository, so these hooks are the control; see [SECURITY.md](./SECURITY.md#secret-scanning) and [CONTRIBUTING.md → Secret scanning](./CONTRIBUTING.md#secret-scanning).

### Run saved workflows headlessly in local CI

A saved workflow (see [Workflows](http://localhost:2999/docs/workflows)) also runs without the dashboard, so a PayPal lifecycle your integration depends on fails a local CI step when it regresses:

```bash
npm run build                                   # after each PayPal Emulator update: the command starts PayPal Emulator from this build
npm run workflows:run -- wf-0123456789ab flows/refund.json
npm run workflows:run -- --format junit --output workflow-results.xml flows/refund.json
npm run workflows:run -- --cassettes fixtures/cassettes flows/refund.json
npm run workflows:run -- --sandbox --profile "Checkout app" flows/refund.json
```

Each argument is a saved workflow id, read from `.paypal-emulator/workflows/` (or `--data-dir`), or the path of an exported definition file. Every invocation starts its own PayPal Emulator from the existing build, on a free loopback port with a fresh temporary data directory, so two runs at once share no database, port, idempotency key or cassette, and your own PayPal Emulator and `.paypal-emulator/` are never touched. The run goes through the same runner as the **Run workflow** button (a thin route, `POST /api/paypal-emulator/workflows/run`, calls the same Server Action), so it reports the assertions the run page would show.

- **Target.** The Local emulator by default. `--cassettes <dir>` replays a copy of those cassettes in strict mode instead, and a call with no recording fails its step. `--sandbox --profile <id or label>` runs against the PayPal sandbox with that one stored sandbox app; both flags are required. Nothing can target live PayPal: the command loads the `.env` files `next start` would (`.env.local` among them) and refuses to start when `PAYPAL_ENVIRONMENT=live` or `PAYPAL_EMULATOR_ALLOW_LIVE` is set in the shell or in one of them.
- **Buyer approval is not headless.** A workflow with an approval step (the checkout example has one) is reported as `unsupported` and nothing is sent. Run it from the Workflows page, where the run pauses for the buyer.
- **Output.** Progress goes to stderr. Results go to stdout, or to `--output <file>`: JSON by default (`"format": "paypal-emulator-workflow-results"`), or JUnit XML with `--format junit`. Each step carries its outcome, its assertions, its duration and HTTP status, and its `PayPal-Request-Id`, recorded request id and debug id. No credential, token, header, or request or response body is written, and free text is cut at 500 characters.
- **Exit status.** `0` when every workflow passed. `1` when any failed (a request error, a failed assertion, a cassette miss, or an operation the emulator does not serve), was unsupported, or could not run, including a workflow still running after 300 seconds, the most one workflow may take; the first failure is named in the progress and the results. `2` when the command itself failed: bad arguments, no build, a PayPal Emulator that did not boot, or results it could not write. `130` when you interrupt it; no results are written then.

The run's data directory is deleted when the command ends. `--keep-data-dir` keeps it for inspection; after a sandbox run it holds that app's credentials, so delete it when you are done.

### Emulator drift: the sandbox contract suite

The emulator's promise is "answer like PayPal", and the only way to keep that
honest is to ask PayPal. `npm run test:contract` runs one set of contracts
(token exchange, order create for both intents, idempotent replay, the
validation errors, products, plans, subscription create, webhook endpoint CRUD,
`simulate-event`, signature verification and the representative 401/404/422)
against **PayPal's sandbox** and against the emulator, then fails with a diff
naming the field that differs.

It is **opt-in**: sandbox only (any other host is refused before a request is
made), no schedule, never part of `npm test` or `npm run test:unit`, and it
skips with setup instructions when no credentials are configured. Set
`PAYPAL_CONTRACT_REQUIRED=1` where that skip would be a lie: the run then fails
and names the prerequisite it is missing, rather than passing green with
nothing exercised. Every run leaves a redacted `contract-report.txt` behind
with the counts, the commit and the drift it found, and the manual Action
uploads it whether the run passed or failed. Its emulator half runs on every
change inside the ordinary unit suite. Setup, cost/safety and what a run leaves
in the sandbox account:
[CONTRIBUTING.md → PayPal sandbox contract suite](./CONTRIBUTING.md#paypal-sandbox-contract-suite).

---

## Tech stack

- [Next.js](https://nextjs.org): App Router, Server Components, Server Actions
- [React 19](https://react.dev)
- [TypeScript 5](https://typescriptlang.org): strict mode
- [Tailwind CSS v4](https://tailwindcss.com)
- [@libsql/client](https://github.com/tursodatabase/libsql-client-ts): local SQLite via LibSQL
- [@next/mdx](https://github.com/vercel/next.js/tree/canary/packages/next-mdx) + [remark-gfm](https://github.com/remarkjs/remark-gfm): every page under `/docs` is MDX, tables and all
- [@xyflow/react](https://reactflow.dev): the landing page's flow diagram
- [Geist](https://vercel.com/font): the typeface, self-hosted from the `geist` package rather than fetched at runtime
- [cloudflared](https://github.com/JacobLinCool/node-cloudflared): tunnel binary, opt-in download via `npm run tunnel:install`

No external database. No auth service. No hosted service behind PayPal Emulator. Credentials live in PayPal Emulator's own data directory, are read server-side only, and are sent nowhere except PayPal's own API.

---

## PayPal API references used by PayPal Emulator

| Feature                  | API                                                                                      |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| One-off payments         | [Orders v2](https://developer.paypal.com/docs/api/orders/v2/)                            |
| Captures, refunds, voids | [Payments v2](https://developer.paypal.com/docs/api/payments/v2/)                        |
| Shipment tracking        | [Orders v2: Add Tracking](https://developer.paypal.com/docs/api/orders/v2/#orders_track) |
| Transaction history      | [Transaction Search v1](https://developer.paypal.com/docs/api/transaction-search/v1/)    |
| Account balances         | [Balances](https://developer.paypal.com/docs/api/transaction-search/v1/#balances_get)    |
| Recurring billing        | [Subscriptions v1](https://developer.paypal.com/docs/api/subscriptions/v1/)              |
| Products a plan sells    | [Catalog Products v1](https://developer.paypal.com/docs/api/catalog-products/v1/)        |
| Invoices                 | [Invoicing v2](https://developer.paypal.com/docs/api/invoicing/v2/)                      |
| Payouts                  | [Payouts v1](https://developer.paypal.com/docs/api/payments.payouts-batch/v1/)           |
| Buyer disputes           | [Customer Disputes v1](https://developer.paypal.com/docs/api/customer-disputes/v1/)      |
| Saved payment methods    | [Payment Method Tokens v3](https://developer.paypal.com/docs/api/payment-tokens/v3/)     |
| Webhook management       | [Webhooks v1](https://developer.paypal.com/docs/api/webhooks/v1/)                        |
| Webhook simulation       | [Simulate Event](https://developer.paypal.com/docs/api/webhooks/v1/#simulate-event)      |

Coverage is operation-specific rather than all-or-nothing by API family. The emulator serves the core flows listed above, but Transaction Search, PayPal's `simulate-event`, and operations in several otherwise supported families still require sandbox. The [emulator and sandbox coverage table](http://localhost:2999/docs/emulator#coverage-compared-with-paypal-sandbox) lists route-complete, partial, and unserved APIs, every missing operation, sandbox-only PayPal Emulator features, and fidelity limits. Served request contracts use slices of PayPal's own OpenAPI documents, vendored under `lib/emulator/openapi/specs/` at a pinned commit. For what is known about one operation rather than one family, the [compatibility evidence matrix](http://localhost:2999/docs/compatibility) carries a row per served operation, and says `not verified` where the repository holds no evidence.

---

## License

[MIT](./LICENSE)
