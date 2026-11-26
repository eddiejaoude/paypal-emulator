# Next.js subscriptions example

A small SaaS app that sells one plan as a PayPal subscription through PayPal Emulator. It creates a Subscriptions v1 subscription, sends the buyer to PayPal Emulator's approval page, reads `subscription_id` when the buyer comes back, and decides who has access from verified webhooks alone: activation, every renewal, a failed payment, the outstanding balance, and cancellation.

This project is deliberately independent from the parent PayPal Emulator application. It has its own dependencies, lockfile, configuration, source, and validation commands. It imports nothing from the parent repository, and it calls PayPal with `fetch` only: no PayPal SDK and no helper library, so every request in `src/lib/paypal.ts` reads like PayPal's reference.

## Run it from a cold clone

Two terminals.

### 1. Start PayPal Emulator

From the repository root, offline, with webhooks forwarded to this app's handler:

```bash
npm ci
PAYPAL_EMULATOR_OFFLINE=1 PAYPAL_EMULATOR_FORWARD_URL=http://127.0.0.1:2996/api/webhooks/paypal npm run dev
```

PayPal Emulator opens at [http://localhost:2999](http://localhost:2999).

### 2. Create the plan

Open PayPal Emulator's [Catalog](http://localhost:2999/dashboard/catalog) page and select **Apply to offline emulator**. That applies the repository's `paypal.catalog.ts`, whose `pro-monthly` plan (USD 20 a month after a 14-day free trial) gets the id `P-OFFLINE-PRO_MONTHLY-USD` offline, the same on every machine. This app sells that plan unless `PAYPAL_PLAN_ID` names another.

Until the plan exists, the pricing page says so and links to the Catalog page instead of offering **Subscribe**.

### 3. Start the app

From this directory:

```bash
npm ci
npm run dev
```

The app opens at [http://127.0.0.1:2996](http://127.0.0.1:2996). The offline defaults need no environment file. Copy `.env.example` to `.env.local` only to override one, and never commit `.env.local`.

## Try the flow

1. Select **Subscribe** on the pricing page. The app gets a token (`POST /v1/oauth2/token`), creates the subscription (`POST /v1/billing/subscriptions`) with `application_context.return_url` and `cancel_url`, and redirects to the subscription's `approve` link once it has checked that the link points at PayPal Emulator.
2. Select **Approve subscription** on PayPal Emulator's buyer page. PayPal Emulator activates the subscription, delivers `BILLING.SUBSCRIPTION.ACTIVATED` to this app, and returns the buyer to `/subscribe/return?subscription_id=I-…`.
3. Open **Account**. It shows PayPal's status (`GET /v1/billing/subscriptions/{id}`), the access the webhook handler recorded, every payment, and every event the handler applied.
4. Bill the subscription from PayPal Emulator's [Subscriptions](http://localhost:2999/dashboard/subscriptions) page. The subscriber's **Simulate** menu offers **End trial** while the trial runs, then **Renew now**, **Advance to date…**, **Fail payment**, **Refund last payment** and **Reverse last payment**. Each one reaches this app as a webhook; select **Check for updates** on the account page to see what the handler did.
5. After **Fail payment**, the account page offers **Pay outstanding balance**. The app reads `billing_info.outstanding_balance` from PayPal, collects it with `POST /v1/billing/subscriptions/{id}/capture`, then resumes billing with `POST /v1/billing/subscriptions/{id}/activate`, because a captured balance leaves the subscription `SUSPENDED` and a suspended subscription is never billed again. The `BILLING.SUBSCRIPTION.ACTIVATED` and `PAYMENT.SALE.COMPLETED` deliveries restore access. A subscription that is `SUSPENDED` with nothing owed (suspended from PayPal Emulator's Subscriptions page, or paid by a capture whose activate failed) gets **Resume billing** instead, which calls `POST /v1/billing/subscriptions/{id}/activate` on its own.
6. Select **Cancel subscription** (`POST /v1/billing/subscriptions/{id}/cancel`). The `BILLING.SUBSCRIPTION.CANCELLED` delivery revokes access.

Selecting **Cancel and return** on the buyer page instead lands on `/subscribe/cancel`: nothing billed, no access granted.

## How the webhook handler decides access

`src/app/api/webhooks/paypal/route.ts` reads the raw body, answers `400` when it is not JSON, and verifies the delivery with `POST /v1/notifications/verify-webhook-signature` before anything is stored. A delivery that fails verification answers `401` and changes nothing. The webhook id is `PAYPAL_WEBHOOK_ID` when it is set, and otherwise the `x-paypal-emulator-webhook-id` header PayPal Emulator states on every delivery it forwards.

`src/lib/webhook-events.ts` then applies the event. Each family names the subscription in a different place:

| Event                                                            | Subscription found through       | Access afterwards                    |
| ---------------------------------------------------------------- | -------------------------------- | ------------------------------------ |
| `BILLING.SUBSCRIPTION.ACTIVATED`                                 | `resource.id`                    | Granted                              |
| `PAYMENT.SALE.COMPLETED`                                         | `resource.billing_agreement_id`  | Granted, and the sale recorded once  |
| `BILLING.SUBSCRIPTION.PAYMENT.FAILED`                            | `resource.id`                    | Past due                             |
| `BILLING.SUBSCRIPTION.SUSPENDED`                                 | `resource.id`                    | Revoked until the next payment       |
| `BILLING.SUBSCRIPTION.CANCELLED`, `BILLING.SUBSCRIPTION.EXPIRED` | `resource.id`                    | Revoked for good                     |
| `PAYMENT.SALE.REFUNDED`, `PAYMENT.SALE.REVERSED`                 | `resource.sale_id`, via the sale | Unchanged; the payment is marked     |
| Anything else, or a subscription this app did not create         | none                             | Unchanged; answered `204` and logged |

A renewal is a sale, not a subscription event, so its id is the sale's own and the subscription is in `billing_agreement_id`. The handler records each sale id once and applies each event id once, because PayPal retries a delivery it believes failed. What a refund or reversal means for access is a product decision, so this example records it against the payment and leaves access alone.

State lives in `data/subscriptions.json` (gitignored), so a restart keeps it and nothing needs a database. The account page shows the subscription this app created last. A real app keys subscriptions by its own user instead.

Every call to PayPal Emulator carries `x-paypal-emulator-origin: example-store`, so PayPal Emulator keeps this example's calls out of what it counts as your own app. Delete it when copying `src/lib/paypal.ts` into a real integration.

## Configuration

| Variable                                    | Default                                         | Why you would set it                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYPAL_API_BASE`                           | `http://127.0.0.1:2999/api/paypal`              | PayPal Emulator on another port. It must stay loopback HTTP                                                                           |
| `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` | `paypal-emulator-mock` / `paypal-emulator-mock` | Credentials of your own                                                                                                               |
| `PAYPAL_PLAN_ID`                            | `P-OFFLINE-PRO_MONTHLY-USD`                     | Sell a different plan                                                                                                                 |
| `DEMO_APP_URL`                              | `http://127.0.0.1:2996`                         | The origin PayPal Emulator returns the buyer to                                                                                       |
| `PAYPAL_WEBHOOK_ID`                         | the forwarded `x-paypal-emulator-webhook-id`    | Required for deliveries PayPal makes directly, which carry no PayPal Emulator header; otherwise the delivery names its own webhook id |
| `DEMO_DATA_DIR`                             | `data`                                          | Keep the subscription store somewhere else                                                                                            |

## Validate independently

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run test
```

`npm run test` runs the unit tests, one per webhook branch plus failed verification, a body that is not JSON and a replayed sale, then Playwright against `tests/support/paypal-emulator-stub.mjs`, a stand-in for PayPal Emulator that also plays the Simulate menu. Run `npx playwright install chromium` once before the first Playwright run.

`npm run dev` and `npm run start` both bind to `127.0.0.1:2996`.
