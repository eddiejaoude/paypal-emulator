/**
 * PayPal's v6 web SDK sample, served inside the browser (#620).
 *
 * The pages under e2e/fixtures/paypal-v6-sample are PayPal's own, copied from
 * paypal-examples/v6-web-sdk-sample-integration at a318bcf (Apache-2.0, the
 * LICENSE file beside them). `app.js` is byte-for-byte PayPal's. `index.html`
 * differs in one place, the SDK `<script src>`, and an HTML comment at the top
 * of the file says so, as Apache-2.0 section 4(b) asks of a changed file
 * (#1424). The comment never spells the placeholder, because
 * `serveV6Sample` replaces its first occurrence only: the copies say
 * `PAYPAL_EMULATOR_SDK_SHIM_URL`, which `serveV6Sample` fills with the PayPal
 * Emulator under test's shim URL, because the port is the test server's and
 * not 2999.
 *
 * The pages are served from SAMPLE_ORIGIN by `context.route`, so no second
 * server runs and nothing listens there. Their `/paypal-api/*` calls are
 * answered by a stand-in for the sample's Node server: each route sends the
 * request body that the sample's own handler sends (server/node/src/routes at
 * the same commit) to the local emulator. Not through the recording proxy the
 * sample's `paypal-emulator-redirect.mjs` preload uses (#308): every call there lands
 * on the shared server's API Requests log, and e2e/seed-showcase.spec.ts,
 * which runs later on the same server, looks for the seeded rows on its first
 * page. The server half, preload and proxy included, is already proven
 * against the real sample on #308; what these specs prove is the browser
 * half, which is the sample's code running on PayPal Emulator's shim.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  APIRequestContext,
  APIResponse,
  BrowserContext,
  Route,
} from "@playwright/test";
import { MOCK, authed } from "./api";

/** Where the sample's pages appear to be served from. Loopback, like the sample's own `localhost:8080`. */
export const SAMPLE_ORIGIN = "http://localhost:8080";

const FIXTURES = path.join(__dirname, "..", "fixtures", "paypal-v6-sample");

/** The sample pages the specs load, by the folder their copy lives in. */
export const SAMPLE_PAGES = {
  oneTimePayment: "paypalPayments/oneTimePayment/recommended",
  subscriptions: "paypalSubscriptions/recommended",
  savePayment: "paypalPayments/savePayment",
  venmo: "venmoPayments/oneTimePayment",
} as const;

export type SamplePage = keyof typeof SAMPLE_PAGES;

export function samplePageUrl(page: SamplePage): string {
  return `${SAMPLE_ORIGIN}/${SAMPLE_PAGES[page]}/index.html`;
}

/** The sample's product catalog (server/node/src/productCatalog.ts), the two items its default cart holds. */
const DEFAULT_CART = [
  { sku: "1blwyeo8", name: "World Cup Ball", price: "75.00", quantity: 2 },
  {
    sku: "i5b1g92y",
    name: "Professional Basketball",
    price: "55.00",
    quantity: 1,
  },
];

/**
 * `createOrderForOneTimePaymentRouteHandler`'s body, in the wire spelling
 * the server SDK sends: the default cart, CAPTURE, USD, with an item
 * breakdown. 2 x 75.00 + 55.00 = 205.00, the amount #308 recorded.
 */
function oneTimeOrderBody(): Record<string, unknown> {
  const total = DEFAULT_CART.reduce(
    (cents, item) =>
      cents + Math.round(Number(item.price) * 100) * item.quantity,
    0,
  );
  const value = (total / 100).toFixed(2);
  return {
    intent: "CAPTURE",
    purchase_units: [
      {
        amount: {
          currency_code: "USD",
          value,
          breakdown: { item_total: { currency_code: "USD", value } },
        },
        items: DEFAULT_CART.map(({ sku, name, price, quantity }) => ({
          sku,
          name,
          quantity: String(quantity),
          unit_amount: { currency_code: "USD", value: price },
        })),
      },
    ],
  };
}

async function relay(route: Route, res: APIResponse): Promise<void> {
  await route.fulfill({
    status: res.status(),
    contentType: "application/json",
    body: await res.body(),
  });
}

async function json(res: APIResponse): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/** One `/paypal-api/*` route of the sample's server, answered through PayPal Emulator. */
async function answerSampleApi(
  route: Route,
  request: APIRequestContext,
  apiPath: string,
): Promise<void> {
  const headers = await authed(request);
  const referer = route.request().headers()["referer"] ?? SAMPLE_ORIGIN;

  if (apiPath === "auth/browser-safe-client-id") {
    // PAYPAL_SANDBOX_CLIENT_ID from the sample's .env, the pair #308 documents.
    await route.fulfill({ json: { clientId: "paypal-emulator-mock" } });
    return;
  }
  if (apiPath === "auth/browser-safe-client-token") {
    const res = await request.post(`${MOCK}/v1/oauth2/token`, {
      headers: {
        Authorization: `Basic ${Buffer.from("paypal-emulator-mock:paypal-emulator-mock").toString("base64")}`,
      },
      form: { grant_type: "client_credentials", response_type: "client_token" },
    });
    const minted = await json(res);
    await route.fulfill({
      status: res.status(),
      json: {
        accessToken: minted.access_token,
        expiresIn: Number(minted.expires_in),
        scope: String(minted.scope),
        tokenType: minted.token_type,
      },
    });
    return;
  }
  if (apiPath === "checkout/orders/create-order-for-one-time-payment") {
    await relay(
      route,
      await request.post(`${MOCK}/v2/checkout/orders`, {
        headers: { ...headers, Prefer: "return=minimal" },
        data: oneTimeOrderBody(),
      }),
    );
    return;
  }
  const capture = /^checkout\/orders\/([^/]+)\/capture$/.exec(apiPath);
  if (capture) {
    await relay(
      route,
      await request.post(`${MOCK}/v2/checkout/orders/${capture[1]}/capture`, {
        headers: { ...headers, Prefer: "return=minimal" },
      }),
    );
    return;
  }
  if (apiPath === "vault/create-setup-token-for-paypal-save-payment") {
    await relay(
      route,
      await request.post(`${MOCK}/v3/vault/setup-tokens`, {
        headers,
        // createSetupTokenForPayPalSavePaymentRouteHandler's body.
        data: {
          payment_source: {
            paypal: {
              experience_context: {
                cancel_url: referer,
                return_url: referer,
                vault_instruction: "ON_PAYER_APPROVAL",
              },
              usage_type: "MERCHANT",
            },
          },
        },
      }),
    );
    return;
  }
  if (apiPath === "vault/payment-token/create") {
    const { vaultSetupToken } = route.request().postDataJSON() as {
      vaultSetupToken: string;
    };
    const res = await request.post(`${MOCK}/v3/vault/payment-tokens`, {
      headers,
      data: {
        payment_source: { token: { id: vaultSetupToken, type: "SETUP_TOKEN" } },
      },
    });
    const token = await json(res);
    const customer = token.customer as { id?: string } | undefined;
    await route.fulfill({
      status: res.status(),
      json: token.id
        ? {
            status: "SUCCESS",
            description:
              "Payment token saved to database for future transactions",
            paymentTokenId: token.id,
            customerId: customer?.id,
          }
        : { status: "ERROR", description: "Failed to create payment token" },
    });
    return;
  }
  if (apiPath === "billing/create-subscription") {
    const product = await json(
      await request.post(`${MOCK}/v1/catalogs/products`, {
        headers,
        data: {
          name: "Sample Subscription Product",
          description: "Sample product for subscription testing",
          type: "SERVICE",
          category: "SOFTWARE",
        },
      }),
    );
    const plan = await json(
      await request.post(`${MOCK}/v1/billing/plans`, {
        headers: { ...headers, Prefer: "return=minimal" },
        // createMonthlySubscriptionBillingPlan's plan.
        data: {
          product_id: product.id,
          name: "Sample Monthly Plan",
          description: "9.99/month subscription",
          status: "ACTIVE",
          billing_cycles: [
            {
              frequency: { interval_unit: "MONTH", interval_count: 1 },
              tenure_type: "REGULAR",
              sequence: 1,
              total_cycles: 0,
              pricing_scheme: {
                fixed_price: { currency_code: "USD", value: "9.99" },
              },
            },
          ],
          payment_preferences: {
            auto_bill_outstanding: true,
            setup_fee: { currency_code: "USD", value: "0.00" },
            payment_failure_threshold: 3,
          },
        },
      }),
    );
    await relay(
      route,
      await request.post(`${MOCK}/v1/billing/subscriptions`, {
        headers: { ...headers, Prefer: "return=minimal" },
        data: { plan_id: plan.id },
      }),
    );
    return;
  }
  await route.fulfill({
    status: 404,
    json: {
      name: "NOT_FOUND",
      message: `The stand-in serves no /paypal-api/${apiPath}`,
    },
  });
}

/**
 * Serve the sample from SAMPLE_ORIGIN for every page in `context`, the
 * checkout popup included. `shimUrl` is what fills the copies'
 * `PAYPAL_EMULATOR_SDK_SHIM_URL`.
 */
export async function serveV6Sample(
  context: BrowserContext,
  request: APIRequestContext,
  shimUrl: string,
): Promise<void> {
  // A page that context.route fulfils came from no address, so Chrome's
  // Local Network Access check treats it as public and refuses its loads
  // from PayPal Emulator on loopback ("Permission was denied for this request to
  // access the `loopback` address space"): the shim script, then the
  // approval fetch. The sample's own server on localhost:8080 is loopback
  // itself, which the check never asks about, so granting the permission
  // to SAMPLE_ORIGIN restores what a developer's browser does.
  await context.grantPermissions(["local-network-access"], {
    origin: SAMPLE_ORIGIN,
  });
  await context.route(`${SAMPLE_ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());

    if (pathname.startsWith("/paypal-api/")) {
      await answerSampleApi(
        route,
        request,
        pathname.slice("/paypal-api/".length),
      );
      return;
    }
    const file = pathname.startsWith("/client/shared/")
      ? path.join(FIXTURES, "shared", path.basename(pathname))
      : path.join(FIXTURES, pathname);
    // The browser's own /favicon.ico lands here too; the sample has none.
    if (!file.startsWith(FIXTURES + path.sep) || !existsSync(file)) {
      await route.fulfill({ status: 404 });
      return;
    }
    if (pathname.endsWith("/index.html")) {
      const html = (await readFile(file, "utf8")).replace(
        "PAYPAL_EMULATOR_SDK_SHIM_URL",
        shimUrl,
      );
      await route.fulfill({
        contentType: "text/html",
        // The sample's server sets this on every page
        // (middleware/crossOriginOpenerPolicyMiddleware.ts): the setting
        // PayPal's checkout popup needs, and so the one the shim's must
        // survive.
        headers: { "Cross-Origin-Opener-Policy": "same-origin-allow-popups" },
        body: html,
      });
      return;
    }
    await route.fulfill({ path: file });
  });
}
