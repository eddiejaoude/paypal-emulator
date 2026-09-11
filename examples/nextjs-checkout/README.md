# Next.js checkout demo

A small customer storefront that demonstrates PayPal Studio from a separate Next.js application. It creates and captures an Orders v2 payment through Studio's recording proxy, uses Studio's local buyer approval page, and verifies forwarded webhook deliveries.

This project is deliberately independent from the parent Studio application. It has its own dependencies, lockfile, configuration, source, and validation commands. It imports nothing from the parent repository.

## Run the demo

Use two terminals from a cold clone.

### 1. Start Studio

From the repository root:

```bash
npm ci
STUDIO_OFFLINE=1 STUDIO_FORWARD_URL=http://127.0.0.1:2998/api/webhooks/paypal npm run dev
```

Studio opens at [http://127.0.0.1:2999](http://127.0.0.1:2999).

### 2. Start the storefront

From this directory:

```bash
npm ci
npm run dev
```

The storefront opens at [http://127.0.0.1:2998](http://127.0.0.1:2998).

The offline defaults need no environment file. Copy `.env.example` to `.env.local` only when overriding the Studio URL, demo origin, credentials, or webhook id. Never commit `.env.local`.

## Try the flow

1. Select **Continue to PayPal** in the storefront.
2. Approve or cancel on Studio's local buyer page.
3. After approval, select **Capture payment** in the storefront.
4. Open Studio's **API Requests**, **Payments**, and **Webhooks** screens to inspect the complete exchange.

The demo uses the approval URL returned by Orders v2. It does not load PayPal's hosted browser SDK because that SDK validates emulator-created order ids against paypal.com. See Studio issue #308 for the investigation.

The create-order request still uses the deprecated top-level `application_context` field as a narrow Studio compatibility exception. New PayPal integrations should use `payment_source.paypal.experience_context`; Studio's emulator and this demo must migrate together so the local approve and cancel redirects keep working. See PayPal's [Payments v1 to v2 migration guide](https://developer.paypal.com/api/rest/integration/payments-api/v1-v2-migration).

## Debug a rejected webhook

`/api/webhooks/paypal` logs one structured line per stage of a delivery, and every line of the same delivery carries the same generated `requestId`:

- `paypal_webhook_received` and `paypal_webhook_verified` at info level.
- `paypal_webhook_rejected` at warn level, with `stage` set to `parse` for a body that is not JSON, or `verification` for the three cases that answer 401: signature inputs the delivery never sent, a signature PayPal refused, and a Studio that could not be reached or answered with an error. `reason` names which one it was, and carries the same message the 401 response body returns. Every rejection lists the signature inputs the delivery lacked in `missingSignatureMetadata`, by header or configuration name, so a body that is both malformed and unsigned says so at the parse stage.
- `paypal_webhook_body_read_error` and `paypal_webhook_verification_error` at error level, for a failure that is not the delivery's fault. Both rethrow, so the response is a 500.

Each line carries the event id and type when the body parses, each truncated to its first 64 characters followed by an ellipsis because the body is still unverified, the transmission id and time, the authentication algorithm, the certificate URL without its query string, and whether the webhook id came from `PAYPAL_WEBHOOK_ID` or Studio's `x-studio-webhook-id` header. A certificate URL that will not parse is logged as the word `unparseable` rather than as an address. The body, the transmission signature, the webhook id value, and the credentials are never logged.

## Validate independently

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
npm run test
```

`npm run dev` and `npm run start` both bind to `127.0.0.1:2998`.
