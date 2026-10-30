/**
 * The connect wizard's snippet templates: the code a developer copies into
 * their own app to talk to the local emulator, then to PayPal's sandbox.
 *
 * Prose, not logic — lifted out of the wizard component (#189) so the file
 * that draws three tabbed steps is not also 200 lines of sample application.
 * The ones that name a URL are functions of it; the rest are constants.
 *
 * Every snippet is shown through <SnippetCard>, which highlights it — the
 * strings themselves carry no markup.
 */

import { SDK_CLIENT_EXPORT, SDK_CLIENT_FILE } from "@/lib/sdk-code/setup";

/**
 * The one SDK client an app constructs. Also the setup every generated SDK
 * call imports (#362), so it is shown beside those calls verbatim.
 */
export const sdkClient = `// ${SDK_CLIENT_FILE}: the official PayPal server SDK, pointed at the sandbox
import { Client, Environment } from "@paypal/paypal-server-sdk";

export const ${SDK_CLIENT_EXPORT} = new Client({
  clientCredentialsAuthCredentials: {
    oAuthClientId: process.env.PAYPAL_CLIENT_ID!,
    oAuthClientSecret: process.env.PAYPAL_CLIENT_SECRET!,
  },
  environment: Environment.Sandbox,
});`;

export const sdkInit = `${sdkClient}

// The SDK has no base URL setting: it always calls PayPal's own hosts. To run
// it offline against the local emulator, start your app with the
// paypal-emulator-redirect.mjs preload shown below. Your code stays as it is.`;

/**
 * The preload that runs PayPal's official server SDK against PayPal Emulator (#308).
 *
 * The SDK has no base URL (`Environment` is a two-value enum), and PayPal's
 * own v6 sample hard-codes the sandbox host for its hand-written calls too,
 * so the only seam left is the Node process itself. This wraps the two
 * doors every Node HTTP client leaves through, `https.request` (axios, and so
 * the SDK, through follow-redirects) and global `fetch`, rather than axios:
 * a bundler such as Next's inlines its own copy of axios, which a patch on
 * the installed package would never reach, while a Node builtin is never
 * bundled. Rewrites only the two sandbox API hosts, and patches nothing when
 * `PAYPAL_API_BASE` itself names any PayPal host, sandbox or live: a live
 * call is never quietly sent to the emulator, and a sandbox call is never
 * quietly sent to a live base URL left in the environment.
 *
 * Shipped as text the developer copies, so it is plain JavaScript with no
 * template literals of its own. tests/unit/paypal-emulator-redirect.test.ts loads this
 * exact string with `node --import`.
 */
export const paypalEmulatorRedirect = `// paypal-emulator-redirect.mjs: sends your app's PayPal sandbox API calls to PayPal
// PayPal Emulator, with no change to your code. For clients with no base URL setting,
// such as PayPal's official server SDK or a hard-coded sandbox URL.
//
// Load it before your app (Node 20.6 or later):
//   NODE_OPTIONS=--import=./paypal-emulator-redirect.mjs npm run dev
//
// It wraps https.request, https.get and fetch. A call to a PayPal sandbox API
// host goes to PAYPAL_API_BASE instead, with the same method, path, query,
// headers and body. Every other host is left alone, and when PAYPAL_API_BASE
// names a PayPal host itself, nothing is patched. Checked with
// @paypal/paypal-server-sdk 2.5.0 on Node 26 in two apps: PayPal's v6
// Express sample (axios 1.13) and a Next.js 16 route handler under next dev
// (axios 1.20).
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

const PAYPAL_HOSTS = new Set([
  "api-m.sandbox.paypal.com",
  "api.sandbox.paypal.com",
]);
const target = new URL(
  process.env.PAYPAL_API_BASE ?? "http://localhost:2999/api/paypal",
);
const prefix = target.pathname.replace(/\\/$/, "");

// The PayPal Emulator URL a PayPal request lands on, or null for any other host.
function redirected(protocol, hostname, path) {
  if (protocol !== "https:" || !PAYPAL_HOSTS.has(hostname)) return null;
  return new URL(prefix + path, target);
}

// PAYPAL_API_BASE already names PayPal, sandbox or live: there is nothing to
// redirect.
if (!/(^|\\.)paypal\\.com$/.test(target.hostname)) {
  const realRequest = https.request;
  const realFetch = globalThis.fetch;

  // Node accepts (url, options, callback), (url, callback) and
  // (options, callback). Only a request to a PayPal host is rebuilt.
  https.request = function request(input, options, callback) {
    const hasUrl = typeof input === "string" || input instanceof URL;
    const url = hasUrl ? new URL(input) : null;
    const opts = hasUrl
      ? typeof options === "object" && options !== null
        ? options
        : {}
      : (input ?? {});
    const done = typeof options === "function" ? options : callback;
    const host = String(opts.hostname ?? opts.host ?? url?.hostname ?? "");
    const path = opts.path ?? (url ? url.pathname + url.search : "/");
    const to = redirected("https:", host.replace(/:\\d+$/, ""), path);
    if (!to) return realRequest.apply(this, arguments);

    // The TLS agent, server name and port belong to PayPal's host.
    const {
      agent: _agent,
      host: _host,
      hostname: _hostname,
      port: _port,
      protocol: _protocol,
      servername: _servername,
      path: _path,
      ...rest
    } = opts;
    const send = to.protocol === "https:" ? realRequest : http.request;
    return send(
      {
        ...rest,
        protocol: to.protocol,
        hostname: to.hostname,
        port: to.port,
        path: to.pathname + to.search,
      },
      done,
    );
  };

  // Node's own https.get calls its internal request(), so it is rebuilt here.
  https.get = function get(...args) {
    const req = https.request(...args);
    req.end();
    return req;
  };
  // Named imports (import { request } from "node:https") see the change too.
  syncBuiltinESMExports();

  globalThis.fetch = function fetch(input, init) {
    let url;
    try {
      url = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      // Not an absolute URL: fetch reports that error itself.
      return realFetch(input, init);
    }
    const to = redirected(url.protocol, url.hostname, url.pathname + url.search);
    if (!to) return realFetch(input, init);
    return realFetch(input instanceof Request ? new Request(to, input) : to, init);
  };

  console.error("[paypal-emulator-redirect] PayPal sandbox API calls go to " + target.href);
}
`;

/**
 * How the preload is loaded. `PAYPAL_API_BASE` goes on the command line, not
 * in `.env`: the preload reads it before any framework has loaded that file.
 * The credentials are read by the app at request time, so `.env` is fine for
 * them, and they are the ones in the `.env` block above the flavor tabs.
 * One line, and `--import=` rather than a quoted value, because the shell
 * highlighter mistakes the command word in both other shapes (#621).
 */
export function sdkOfflineRun(proxyUrl: string): string {
  return `# Start your app with the preload. PAYPAL_API_BASE goes on the command
# line because the preload reads it before your framework loads .env.
# ${SDK_CLIENT_FILE} reads PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET from the
# .env shown above (PayPal Emulator accepts any non-empty pair).
PAYPAL_API_BASE=${proxyUrl} NODE_OPTIONS=--import=./paypal-emulator-redirect.mjs npm run dev`;
}

/**
 * The one line a page changes to run PayPal's v6 web SDK button offline: the
 * SDK `<script src>`, swapped for PayPal Emulator's shim (#620). Shown as the before
 * and after pair, because the way back to the sandbox is the same line.
 * Highlighted with the `html` snippet dialect (lib/highlight.ts).
 */
export function sdkShimScriptTag(shimUrl: string): string {
  return `<!-- Before: the v6 web SDK from PayPal, which only runs against paypal.com -->
<script async src="https://www.sandbox.paypal.com/web-sdk/v6/core" onload="onPayPalWebSdkLoaded()"></script>

<!-- After: the offline shim from PayPal Emulator. Swap back to test against the sandbox. -->
<script async src="${shimUrl}" onload="onPayPalWebSdkLoaded()"></script>`;
}

/**
 * The one `.env` step 1 shows above its flavor tabs, so every flavor gets the
 * same base URL: PayPal Emulator's recording proxy, which reaches the emulator offline
 * and records each call on API Requests. Pointing it at `/api/mock` instead
 * answered the same calls and recorded none of them (#1016).
 */
export function envOffline(proxyUrl: string): string {
  return `# .env (your app): every flavor below reads these. PAYPAL_API_BASE is
# PayPal Emulator's recording proxy: it reaches the emulator, and every call your app
# makes is recorded on API Requests. PayPal Emulator accepts any non-empty pair offline.
PAYPAL_API_BASE=${proxyUrl}
PAYPAL_CLIENT_ID=paypal-emulator-mock
PAYPAL_CLIENT_SECRET=paypal-emulator-mock`;
}

export const fetchClient = `// lib/paypal-offline.ts: one tiny client that works against the emulator
// AND PayPal. Through PayPal Emulator's proxy only the credentials change between
// offline and the sandbox.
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
      // Idempotency: if you retry this call, reuse the SAME id. PayPal then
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

export const serverAction = `// app/checkout/actions.ts: a Next.js Server Action
"use server";

import { createOrder, captureOrder } from "@/lib/paypal-offline";

export async function startCheckout(amount: string) {
  const order = await createOrder(amount); // hits the local emulator offline
  // persist order.id against the user's cart, then send them to approve it…
  return { id: order.id, status: order.status };
}

export async function finishCheckout(orderId: string) {
  const capture = await captureOrder(orderId);
  // capture.status === "COMPLETED". PayPal Emulator also fires the webhook to your app
  return capture;
}`;

/**
 * The HTTP flavor (#1031): the token exchange and one create-order call in
 * curl, the two requests any language's HTTP client reproduces. It reads the
 * `.env` above the flavor tabs instead of repeating it, and it has no
 * fallback host: the guard stops an empty or unset `PAYPAL_API_BASE` with a
 * message naming the value to use, so the calls can never reach PayPal's
 * sandbox with `paypal-emulator-mock` credentials. `proxyUrl` is the served recording
 * proxy, never a hard-coded port (#1020).
 *
 * Written to be PASTED, not only run as a script, which constrains it:
 * - The guard, the token exchange and the order are one `&&` list. Pasted at
 *   a prompt, a failed `:?` expansion aborts only the command it is in, so
 *   separate lines would carry on to a curl with no host after the message.
 * - One comment line, with no quote character in it. macOS zsh ships with
 *   `interactivecomments` off, so at a prompt a `#` line is a command, and
 *   an apostrophe in it opens a quote that swallows the lines after it.
 *   The card's prose explains the two calls instead.
 * - jq reads the token out of the first answer so the block runs as pasted,
 *   and the comment line names it, because without it the order goes out
 *   with an empty bearer token and the 401 reads as PayPal Emulator's fault.
 */
export function httpRecipe(proxyUrl: string): string {
  return `# Needs curl and jq. Run it from the app folder, next to the .env above.
set -a; . ./.env; set +a
: "\${PAYPAL_API_BASE:?set it to ${proxyUrl}, as in the .env above}" &&
ACCESS_TOKEN=$(curl -sS -X POST "$PAYPAL_API_BASE/v1/oauth2/token" \\
  -u "$PAYPAL_CLIENT_ID:$PAYPAL_CLIENT_SECRET" \\
  -d grant_type=client_credentials | jq -r .access_token) &&
curl -sS -X POST "$PAYPAL_API_BASE/v2/checkout/orders" \\
  -H "Authorization: Bearer $ACCESS_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"intent":"CAPTURE","purchase_units":[{"amount":{"currency_code":"USD","value":"10.00"}}]}' \\
  -w '\\nHTTP %{http_code}\\n'`;
}

/**
 * PayPal's Python server SDK pointed at PayPal Emulator (#1031). Like every PayPal
 * server SDK it has no base URL option, but unlike the PHP, Java and .NET
 * ones its host table is a public class-level dict
 * (`paypalserversdk/configuration.py`, `Configuration.environments`), and the
 * token exchange reads the same `Server.DEFAULT` entry as the API calls. So
 * one assignment before the client is built is the whole change. Checked
 * against paypal-server-sdk 2.4.0 and an offline PayPal Emulator, as #1031 records.
 */
export const pythonSdkOverride = `# app.py: PayPal's Python server SDK (pip install paypal-server-sdk).
# Run: set -a; . ./.env; set +a; python app.py
import os

from paypalserversdk.configuration import Configuration, Environment, Server
from paypalserversdk.http.auth.o_auth_2 import ClientCredentialsAuthCredentials
from paypalserversdk.models.amount_with_breakdown import AmountWithBreakdown
from paypalserversdk.models.checkout_payment_intent import CheckoutPaymentIntent
from paypalserversdk.models.order_request import OrderRequest
from paypalserversdk.models.purchase_unit_request import PurchaseUnitRequest
from paypalserversdk.paypal_serversdk_client import PaypalServersdkClient

# The one PayPal Emulator line. The SDK has no base URL option, so point its sandbox
# host at PAYPAL_API_BASE before building the client: the token exchange and
# every API call then go to PayPal Emulator.
Configuration.environments[Environment.SANDBOX][Server.DEFAULT] = os.environ["PAYPAL_API_BASE"]

client = PaypalServersdkClient(
    client_credentials_auth_credentials=ClientCredentialsAuthCredentials(
        o_auth_client_id=os.environ["PAYPAL_CLIENT_ID"],
        o_auth_client_secret=os.environ["PAYPAL_CLIENT_SECRET"],
    ),
    environment=Environment.SANDBOX,
)

order = client.orders.create_order({
    "body": OrderRequest(
        intent=CheckoutPaymentIntent.CAPTURE,
        purchase_units=[
            PurchaseUnitRequest(
                amount=AmountWithBreakdown(currency_code="USD", value="10.00"),
            ),
        ],
    ),
})
print(order.status_code, order.body.id)`;

/**
 * The forward target as PayPal Emulator's environment sets it: the
 * alternative Connect step 2 offers under its inline field (#1244), for a
 * scripted start or a host the field refuses. `forwardUrl` is the target in
 * effect, or null when there is none, so the block never names a target
 * PayPal Emulator is not using.
 */
export function forwardEnv(forwardUrl: string | null): string {
  return `# PayPal Emulator's environment, instead of the field above. It outranks the
# field. Restart PayPal Emulator after changing it.
PAYPAL_EMULATOR_FORWARD_URL=${forwardUrl ?? "<your handler URL>"}`;
}

// ─── Step 2: the webhook handler, per framework (#1240) ────────────────────
//
// One handler per framework, and every one does the same four things in the
// same order, because those are what a copied handler gets wrong:
//
//   1. Fails closed when PAYPAL_WEBHOOK_ID is unset: a 500 naming the
//      variable, never a silent 200 for an event nobody verified.
//   2. Reads the RAW body once. The signature covers the exact bytes PayPal
//      sent, so the body is parsed from that string, never re-serialised.
//   3. Verifies with the postback, because no PayPal server SDK has a verify
//      method: a token from /v1/oauth2/token, then verify-webhook-signature
//      with the five paypal-* headers, the webhook id and the raw body
//      spliced in as webhook_event (the shape lib/paypal-api.ts builds,
//      verifyPayPalWebhookSignature). Anything but SUCCESS answers 400.
//   4. Switches on four events: the capture, the activation, the renewal
//      (PAYMENT.SALE.COMPLETED, subscription id in billing_agreement_id, no
//      action for a one-off sale without one) and the failed renewal
//      (flagged, not revoked: PayPal retries, then suspends).
//
// Laravel and Django refuse a POST with no CSRF token, so their snippets
// carry the exemption and say why. Laravel reads its four values through
// config(), from a config/services.php entry, because env() answers null
// once `php artisan config:cache` (or `optimize`) has run on deploy
// (laravel.com/docs/12.x/configuration#configuration-caching). Every
// handler says once, above its switch, that PayPal redelivers an event with
// the same id, so each helper has to be idempotent. The helpers the branches
// call (markOrderPaid and friends) are the developer's own, as they always
// were. tests/unit/connect-snippets.test.ts holds every handler to this list.

export const nextWebhookHandler = `// app/api/webhooks/paypal/route.ts: your handler. It reads PAYPAL_API_BASE,
// PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET from step 1's .env, plus
// PAYPAL_WEBHOOK_ID, the value under "Verify deliveries" on this page.
const API = process.env.PAYPAL_API_BASE;

export async function POST(req: Request) {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) {
    // Fail closed: an event nobody verified is never acted on.
    return new Response("PAYPAL_WEBHOOK_ID is not set", { status: 500 });
  }

  // The signature covers the exact bytes PayPal sent, so read the raw body
  // once and parse it from that string.
  const rawBody = await req.text();
  if (!(await verified(req.headers, rawBody, webhookId))) {
    return new Response("Signature did not verify", { status: 400 });
  }
  const event = JSON.parse(rawBody);

  // PayPal redelivers an unacknowledged event with the same id, so each
  // helper must be a no-op the second time it sees its id (event.id is the key).
  switch (event.event_type) {
    case "PAYMENT.CAPTURE.COMPLETED": {
      // resource.id is the CAPTURE id. The order id you stored at create
      // time arrives in supplementary_data. PayPal and the emulator agree.
      const orderId =
        event.resource.supplementary_data?.related_ids?.order_id;
      await markOrderPaid(orderId, { captureId: event.resource.id });
      break;
    }
    case "BILLING.SUBSCRIPTION.ACTIVATED":
      await activateSubscription(event.resource.id);
      break;
    case "PAYMENT.SALE.COMPLETED": {
      // A renewal. The subscription id is billing_agreement_id, not
      // resource.id. A sale without one is a one-off payment, not a
      // subscription's, so there is nothing to extend.
      const subscriptionId = event.resource.billing_agreement_id;
      if (subscriptionId) {
        // The sale id is new for every payment: apply each renewal once.
        await extendSubscription(subscriptionId, { saleId: event.resource.id });
      }
      break;
    }
    case "BILLING.SUBSCRIPTION.PAYMENT.FAILED":
      // Flag it, do not revoke access: PayPal retries the payment, and sends
      // BILLING.SUBSCRIPTION.SUSPENDED if the retries run out.
      await flagPaymentFailed(event.resource.id);
      break;
  }

  return new Response("ok");
}

// No PayPal SDK has a verify method, so POST verify-webhook-signature with
// the delivery's paypal-* headers. The raw body goes in as webhook_event
// unchanged: a JSON round trip can reorder keys and break the signature.
async function verified(headers: Headers, rawBody: string, webhookId: string) {
  const auth = Buffer.from(
    \`\${process.env.PAYPAL_CLIENT_ID}:\${process.env.PAYPAL_CLIENT_SECRET}\`,
  ).toString("base64");
  const tokenRes = await fetch(\`\${API}/v1/oauth2/token\`, {
    method: "POST",
    headers: {
      Authorization: \`Basic \${auth}\`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const { access_token } = await tokenRes.json();

  const header = (name: string) => JSON.stringify(headers.get(name) ?? "");
  const body =
    \`{"auth_algo":\${header("paypal-auth-algo")},\` +
    \`"cert_url":\${header("paypal-cert-url")},\` +
    \`"transmission_id":\${header("paypal-transmission-id")},\` +
    \`"transmission_sig":\${header("paypal-transmission-sig")},\` +
    \`"transmission_time":\${header("paypal-transmission-time")},\` +
    \`"webhook_id":\${JSON.stringify(webhookId)},\` +
    \`"webhook_event":\${rawBody}}\`;
  const res = await fetch(\`\${API}/v1/notifications/verify-webhook-signature\`, {
    method: "POST",
    headers: {
      Authorization: \`Bearer \${access_token}\`,
      "Content-Type": "application/json",
    },
    body,
  });
  const result = await res.json();
  return result.verification_status === "SUCCESS";
}`;

export const laravelWebhookHandler = `<?php
// routes/web.php: your handler. It reads PAYPAL_API_BASE, PAYPAL_CLIENT_ID,
// PAYPAL_CLIENT_SECRET and PAYPAL_WEBHOOK_ID (the value under "Verify
// deliveries" on this page) through config/services.php (below): env()
// returns null here once php artisan config:cache has run. Laravel answers a
// POST with no CSRF token with a 419, so bootstrap/app.php (below) exempts
// this route. PayPal's signature is what authenticates it instead.
use Illuminate\\Http\\Request;
use Illuminate\\Support\\Facades\\Http;
use Illuminate\\Support\\Facades\\Route;

Route::post('/webhooks/paypal', function (Request $request) {
    $webhookId = config('services.paypal.webhook_id');
    if (! $webhookId) {
        // Fail closed: an event nobody verified is never acted on.
        return response('PAYPAL_WEBHOOK_ID is not set', 500);
    }

    // The signature covers the exact bytes PayPal sent: read the raw body.
    $rawBody = $request->getContent();

    // No PayPal SDK has a verify method, so POST verify-webhook-signature.
    // The raw body goes in as webhook_event unchanged, never re-encoded.
    $api = config('services.paypal.api_base');
    $token = Http::asForm()
        ->withBasicAuth(config('services.paypal.client_id'), config('services.paypal.client_secret'))
        ->post("$api/v1/oauth2/token", ['grant_type' => 'client_credentials'])
        ->json('access_token');
    $header = fn (string $name) => json_encode((string) $request->header($name, ''));
    $body = '{"auth_algo":' . $header('paypal-auth-algo')
        . ',"cert_url":' . $header('paypal-cert-url')
        . ',"transmission_id":' . $header('paypal-transmission-id')
        . ',"transmission_sig":' . $header('paypal-transmission-sig')
        . ',"transmission_time":' . $header('paypal-transmission-time')
        . ',"webhook_id":' . json_encode($webhookId)
        . ',"webhook_event":' . $rawBody . '}';
    $status = Http::withToken($token)
        ->withBody($body, 'application/json')
        ->post("$api/v1/notifications/verify-webhook-signature")
        ->json('verification_status');
    if ($status !== 'SUCCESS') {
        return response('Signature did not verify', 400);
    }

    $event = json_decode($rawBody, true);
    $resource = $event['resource'];
    // PayPal redelivers an unacknowledged event with the same id, so each
    // helper must be a no-op the second time it sees its id ($event['id'] is the key).
    switch ($event['event_type']) {
        case 'PAYMENT.CAPTURE.COMPLETED':
            // resource id is the CAPTURE id. The order id you stored at
            // create time arrives in supplementary_data.
            $orderId = $resource['supplementary_data']['related_ids']['order_id'] ?? null;
            markOrderPaid($orderId, $resource['id']);
            break;
        case 'BILLING.SUBSCRIPTION.ACTIVATED':
            activateSubscription($resource['id']);
            break;
        case 'PAYMENT.SALE.COMPLETED':
            // A renewal. The subscription id is billing_agreement_id. A sale
            // without one is a one-off payment, so there is nothing to
            // extend. The sale id is new for every payment: apply each once.
            if (! empty($resource['billing_agreement_id'])) {
                extendSubscription($resource['billing_agreement_id'], $resource['id']);
            }
            break;
        case 'BILLING.SUBSCRIPTION.PAYMENT.FAILED':
            // Flag it, do not revoke access: PayPal retries the payment, and
            // sends BILLING.SUBSCRIPTION.SUSPENDED if the retries run out.
            flagPaymentFailed($resource['id']);
            break;
    }

    return response('ok');
});`;

export const laravelServicesConfig = `<?php
// config/services.php: add the paypal entry to the array this file returns.
// The handler reads these through config(), which keeps working after
// php artisan config:cache, where env() outside a config file returns null.
return [
    // ...the services already here, unchanged
    'paypal' => [
        'api_base' => env('PAYPAL_API_BASE'),
        'client_id' => env('PAYPAL_CLIENT_ID'),
        'client_secret' => env('PAYPAL_CLIENT_SECRET'),
        'webhook_id' => env('PAYPAL_WEBHOOK_ID'),
    ],
];`;

export const laravelCsrfExempt = `<?php
// bootstrap/app.php: exempt the webhook route from CSRF. Without it, Laravel
// answers PayPal's POST with a 419 before your handler runs. Keep the rest of
// the file as it is and add the one line inside withMiddleware.
use Illuminate\\Foundation\\Application;
use Illuminate\\Foundation\\Configuration\\Middleware;

return Application::configure(basePath: dirname(__DIR__))
    // ->withRouting(...) and the rest, unchanged
    ->withMiddleware(function (Middleware $middleware): void {
        $middleware->validateCsrfTokens(except: ['webhooks/paypal']);
    })
    ->create();`;

export const djangoWebhookHandler = `# views.py: your handler. It reads PAYPAL_API_BASE, PAYPAL_CLIENT_ID and
# PAYPAL_CLIENT_SECRET from step 1's .env, plus PAYPAL_WEBHOOK_ID, the value
# under "Verify deliveries" on this page. Standard library only.
import base64
import json
import os
import urllib.request

from django.http import HttpResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST


def paypal_post(path, body, headers):
    url = os.environ["PAYPAL_API_BASE"] + path
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    with urllib.request.urlopen(request) as response:
        return json.load(response)


# Django answers a POST with no CSRF token with a 403, so the view is exempt.
# PayPal's signature is what authenticates it instead.
@csrf_exempt
@require_POST
def paypal_webhook(request):
    webhook_id = os.environ.get("PAYPAL_WEBHOOK_ID")
    if not webhook_id:
        # Fail closed: an event nobody verified is never acted on.
        return HttpResponse("PAYPAL_WEBHOOK_ID is not set", status=500)

    # The signature covers the exact bytes PayPal sent: read the raw body.
    raw_body = request.body.decode()

    # No PayPal SDK has a verify method, so POST verify-webhook-signature.
    # The raw body goes in as webhook_event unchanged, never re-encoded.
    pair = os.environ["PAYPAL_CLIENT_ID"] + ":" + os.environ["PAYPAL_CLIENT_SECRET"]
    token = paypal_post("/v1/oauth2/token", b"grant_type=client_credentials", {
        "Authorization": "Basic " + base64.b64encode(pair.encode()).decode(),
        "Content-Type": "application/x-www-form-urlencoded",
    })["access_token"]

    def header(name):
        return json.dumps(request.headers.get(name, ""))

    body = (
        '{"auth_algo":' + header("paypal-auth-algo")
        + ',"cert_url":' + header("paypal-cert-url")
        + ',"transmission_id":' + header("paypal-transmission-id")
        + ',"transmission_sig":' + header("paypal-transmission-sig")
        + ',"transmission_time":' + header("paypal-transmission-time")
        + ',"webhook_id":' + json.dumps(webhook_id)
        + ',"webhook_event":' + raw_body + "}"
    )
    result = paypal_post("/v1/notifications/verify-webhook-signature", body.encode(), {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
    })
    if result.get("verification_status") != "SUCCESS":
        return HttpResponse("Signature did not verify", status=400)

    event = json.loads(raw_body)
    event_type = event["event_type"]
    resource = event["resource"]
    # PayPal redelivers an unacknowledged event with the same id, so each
    # helper must be a no-op the second time it sees its id (event["id"] is the key).
    if event_type == "PAYMENT.CAPTURE.COMPLETED":
        # resource id is the CAPTURE id. The order id you stored at create
        # time arrives in supplementary_data.
        order_id = resource.get("supplementary_data", {}).get("related_ids", {}).get("order_id")
        mark_order_paid(order_id, capture_id=resource["id"])
    elif event_type == "BILLING.SUBSCRIPTION.ACTIVATED":
        activate_subscription(resource["id"])
    elif event_type == "PAYMENT.SALE.COMPLETED":
        # A renewal. The subscription id is billing_agreement_id. A sale
        # without one is a one-off payment, so there is nothing to extend.
        # The sale id is new for every payment: apply each renewal once.
        subscription_id = resource.get("billing_agreement_id")
        if subscription_id:
            extend_subscription(subscription_id, sale_id=resource["id"])
    elif event_type == "BILLING.SUBSCRIPTION.PAYMENT.FAILED":
        # Flag it, do not revoke access: PayPal retries the payment, and
        # sends BILLING.SUBSCRIPTION.SUSPENDED if the retries run out.
        flag_payment_failed(resource["id"])

    return HttpResponse("ok")`;

export const djangoUrls = `# urls.py: route PayPal's POST to the view.
from django.urls import path

from . import views

urlpatterns = [
    path("webhooks/paypal", views.paypal_webhook),
]`;

/**
 * Step 3's `.env`. The variant that keeps `PAYPAL_API_BASE` on the recording
 * proxy comes first, because the proxy follows PayPal Emulator's own API target: the
 * base URL from step 1 still works on the sandbox and every call stays
 * recorded. Going straight to PayPal is still offered, second and commented
 * out, so pasting the whole block keeps the recorded variant, and it says
 * that calls made that way are not recorded (#1016).
 */
export function sandboxAppEnv(proxyUrl: string): string {
  return `# .env (your app): switch from the emulator to PayPal's sandbox.
# Grab the values from your sandbox app at
# developer.paypal.com/dashboard → Apps & Credentials → Sandbox.
# PAYPAL_API_BASE stays on PayPal Emulator's recording proxy: once PayPal Emulator's API target
# is PayPal's sandbox, the proxy forwards there and still records every call.
PAYPAL_API_BASE=${proxyUrl}
PAYPAL_CLIENT_ID=<your sandbox client id>
PAYPAL_CLIENT_SECRET=<your sandbox secret>

# Or call PayPal's sandbox directly. PayPal Emulator does not record calls made this
# way, so they never appear on API Requests or Journeys. Use this line instead:
# PAYPAL_API_BASE=https://api-m.sandbox.paypal.com`;
}
