/**
 * The connect wizard's snippet templates: the code a developer copies into
 * their own app to talk to Studio's emulator, then to PayPal's sandbox.
 *
 * Prose, not logic — lifted out of the wizard component (#189) so the file
 * that draws three tabbed steps is not also 200 lines of sample application.
 * The two that name a URL are functions of it; the rest are constants.
 *
 * Every snippet is shown through <SnippetCard>, which highlights it — the
 * strings themselves carry no markup.
 */

export const sdkInit = `// lib/paypal.ts — the official PayPal server SDK (sandbox + production)
import { Client, Environment } from "@paypal/paypal-server-sdk";

export const paypal = new Client({
  clientCredentialsAuthCredentials: {
    oAuthClientId: process.env.PAYPAL_CLIENT_ID!,
    oAuthClientSecret: process.env.PAYPAL_CLIENT_SECRET!,
  },
  environment:
    process.env.PAYPAL_ENVIRONMENT === "live"
      ? Environment.Production
      : Environment.Sandbox,
});

// The SDK talks to PayPal's sandbox/production hosts. For offline development
// against the emulator, use the Fetch client tab: the same Orders/Subscriptions
// calls, pointed at PAYPAL_API_BASE. Ship the SDK for sandbox and live.`;

export function envOffline(mockUrl: string): string {
  return `# .env — point the fetch client at Studio's emulator (no account needed)
PAYPAL_API_BASE=${mockUrl}
PAYPAL_CLIENT_ID=studio-mock
PAYPAL_CLIENT_SECRET=studio-mock`;
}

export const fetchClient = `// lib/paypal-offline.ts — one tiny client that works against the emulator
// AND PayPal. Only PAYPAL_API_BASE changes between offline and live.
import { randomUUID } from "node:crypto";

const API = process.env.PAYPAL_API_BASE ?? "https://api-m.sandbox.paypal.com";

async function token(): Promise<string> {
  const auth = Buffer.from(
    \`\${process.env.PAYPAL_CLIENT_ID}:\${process.env.PAYPAL_CLIENT_SECRET}\`,
  ).toString("base64");

  const res = await fetch(\`\${API}/v1/oauth2/token\`, {
    method: "POST",
    headers: {
      Authorization: \`Basic \${auth}\`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    throw new Error(\`PayPal auth failed (\${res.status}): \${await res.text()}\`);
  }
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

export async function createOrder(value: string, currency = "USD") {
  const res = await fetch(\`\${API}/v2/checkout/orders\`, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${await token()}\`,
      "Content-Type": "application/json",
      // Idempotency: if you retry this call, reuse the SAME id — PayPal then
      // returns the original order instead of creating a duplicate.
      "PayPal-Request-Id": randomUUID(),
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: currency, value } }],
    }),
  });
  if (!res.ok) {
    throw new Error(\`Create order failed (\${res.status}): \${await res.text()}\`);
  }
  return res.json();
}

export async function captureOrder(orderId: string) {
  const res = await fetch(\`\${API}/v2/checkout/orders/\${orderId}/capture\`, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${await token()}\`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": randomUUID(),
    },
  });
  if (!res.ok) {
    throw new Error(\`Capture failed (\${res.status}): \${await res.text()}\`);
  }
  return res.json();
}`;

export const serverAction = `// app/checkout/actions.ts — a Next.js Server Action
"use server";

import { createOrder, captureOrder } from "@/lib/paypal-offline";

export async function startCheckout(amount: string) {
  const order = await createOrder(amount); // hits Studio's emulator offline
  // persist order.id against the user's cart, then send them to approve it…
  return { id: order.id, status: order.status };
}

export async function finishCheckout(orderId: string) {
  const capture = await captureOrder(orderId);
  // capture.status === "COMPLETED" — Studio also fires the webhook to your app
  return capture;
}`;

export function forwardEnv(forwardUrl: string): string {
  return `# .env (Studio) — where Studio delivers webhook events
STUDIO_FORWARD_URL=${forwardUrl}`;
}

export const webhookHandler = `// app/api/webhooks/paypal/route.ts — your handler
// With real PayPal, verify each delivery first: POST the forwarded paypal-*
// headers + your webhook id to /v1/notifications/verify-webhook-signature.
export async function POST(req: Request) {
  const event = await req.json();

  switch (event.event_type) {
    case "PAYMENT.CAPTURE.COMPLETED": {
      // resource.id is the CAPTURE id — the order id you stored at create
      // time arrives in supplementary_data. PayPal and the emulator agree.
      const orderId =
        event.resource.supplementary_data?.related_ids?.order_id;
      await markOrderPaid(orderId, { captureId: event.resource.id });
      break;
    }
    case "BILLING.SUBSCRIPTION.ACTIVATED":
      await activateSubscription(event.resource.id);
      break;
  }

  return new Response("ok");
}`;

export const goLiveEnv = `# .env (your app) — switch from the emulator to PayPal's sandbox.
# Grab the values from your sandbox app at
# developer.paypal.com/dashboard → Apps & Credentials → Sandbox.
PAYPAL_API_BASE=https://api-m.sandbox.paypal.com
PAYPAL_CLIENT_ID=<your sandbox client id>
PAYPAL_CLIENT_SECRET=<your sandbox secret>`;

export const goLiveStudioEnv = `# .env.local (Studio) — add the same credentials so this dashboard
# shows your real sandbox data instead of the offline sample set.
PAYPAL_CLIENT_ID=<your sandbox client id>
PAYPAL_CLIENT_SECRET=<your sandbox secret>
PAYPAL_ENVIRONMENT=sandbox`;
