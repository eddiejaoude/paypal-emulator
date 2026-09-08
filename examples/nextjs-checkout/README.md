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

## Validate independently

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
```

`npm run dev` and `npm run start` both bind to `127.0.0.1:2998`.
