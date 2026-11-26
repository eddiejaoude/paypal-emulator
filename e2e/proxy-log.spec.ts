import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { readFileSync } from "node:fs";
import { createClient } from "@libsql/client";
import { PROXY, authed, createOrder, mintToken } from "./support/api";
import { at } from "@/tests/support/at";
import { expectNoSeriousA11yViolations, fitToViewport } from "./support/axe";
import {
  expectSameDocumentURL,
  waitForSoftNavigation,
} from "./support/navigation";
import { focusByTab } from "./support/focus";
import {
  NO_CALLS_FOR_ID,
  NO_TIMELINE_FOR_ID,
  NO_TIMELINE_SHORT,
  PAYMENT_SEARCH_LABEL,
} from "@/lib/request-correlation";
import { SAMPLE_ORDERS, SAMPLE_RETRY_REQUEST_ID } from "@/lib/sample-ids";
import { PAYMENTS_V1_UPGRADE_GUIDE } from "@/lib/paypal-errors";
import { LOG_ID_HEADER } from "@/lib/proxy-headers";

/**
 * The recording API proxy: /api/paypal forwards to the current target and
 * records everything on the API Requests page — with credentials redacted.
 *
 * The proxy forwards the Authorization header untouched, so the emulator
 * behind it enforces the same bearer check every other call gets: these tests
 * mint a real token and send it, exactly as an SDK pointed at the proxy would.
 *
 * @action replayRecordedRequest
 * @action saveRequestViewAction
 * @action deleteRequestViewAction
 * @action dismissCredentialHintFor
 * @route /api/paypal/[...path]
 * @route /api/paypal-emulator/requests/seen
 */

/** A well-formed Basic header for the token exchange — offline the pair is not
 *  checked, only that both halves are present, like a real exchange. */
const BASIC = Buffer.from("e2e-proxy-client:e2e-proxy-secret").toString(
  "base64",
);

/** The colliding-id fixture's payer and reporting date. Synthetic, and its
 *  own so the assertions cannot match a seeded sample row. */
const COLLISION_PAYER = "collision.reported@example.com";
const COLLISION_REPORTED_AT = "2026-09-02T09:00:00.000Z";
/** This project's own throwaway database (see playwright.config.ts): where
 *  the colliding-id fixture writes, and where every proxied call is
 *  recorded. */
const OFFLINE_DB = `file:${E2E_DATA_DIRS.offline}/offline.db`;

/**
 * One call through the proxy from the developer's side, which is what
 * hasDeveloperProxyCall (lib/api-log-store.ts) counts and what folds the
 * page's setup callout (#1231): no `x-paypal-emulator-origin`, not a seeded
 * sample, not the credential test.
 */
async function recordDeveloperCall(request: APIRequestContext): Promise<void> {
  const proxied = await request.get(`${PROXY}/v1/reporting/balances`, {
    headers: await authed(request),
  });
  expect(proxied.status()).toBeLessThan(500);
}

test.describe("Recording API proxy", () => {
  test("forwards to the emulator and behaves identically", async ({
    request,
  }) => {
    // OAuth through the proxy — the Basic header is forwarded to the emulator
    const token = await request.post(`${PROXY}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: { grant_type: "client_credentials" },
    });
    expect(token.status()).toBe(200);
    expect(((await token.json()) as { token_type: string }).token_type).toBe(
      "Bearer",
    );

    // Full create → approve → capture flow through the proxy
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "26.00",
    });
    const approve = await request.get(`${PROXY}/approve?token=${id}`);
    expect(approve.status()).toBe(200);
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);
  });

  test("answers order links on the proxy, so following them is recorded (#1133)", async ({
    page,
    request,
  }) => {
    const created = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "29.00" } }],
      },
    });
    expect(created.status()).toBe(201);
    const order = (await created.json()) as {
      id: string;
      links: { rel: string; href: string }[];
    };
    const hrefs = new Map(order.links.map((link) => [link.rel, link.href]));
    const pathOf = (rel: string) => new URL(hrefs.get(rel) ?? "").pathname;
    // The API links are on the proxy; the buyer's approve link stays on the
    // emulator's own approval page, which is a page rather than an API.
    expect(pathOf("self")).toBe(`${PROXY}/v2/checkout/orders/${order.id}`);
    expect(pathOf("update")).toBe(`${PROXY}/v2/checkout/orders/${order.id}`);
    expect(pathOf("capture")).toBe(
      `${PROXY}/v2/checkout/orders/${order.id}/capture`,
    );
    expect(pathOf("approve")).toBe("/api/mock/approve");

    // Follow `self` as an SDK would: the href as given, nothing built by hand.
    const read = await request.get(hrefs.get("self") ?? "", {
      headers: await authed(request),
    });
    expect(read.status()).toBe(200);

    // Both calls are on API Requests: the create, and the read the link led to.
    await page.goto(`/dashboard/requests?resource=${order.id}`);
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(
      rows.filter({ hasText: `/v2/checkout/orders/${order.id}` }),
    ).toHaveCount(1);
  });

  test("idempotency headers pass through the proxy", async ({ request }) => {
    const requestId = `e2e-proxy-idem-${Date.now()}`;
    const data = {
      intent: "CAPTURE",
      purchase_units: [{ amount: { currency_code: "USD", value: "27.00" } }],
    };
    const first = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    const original = (await first.json()) as { id: string };

    const replay = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    expect(replay.headers()["x-paypal-emulator-idempotent-replay"]).toBe("1");
    expect(((await replay.json()) as { id: string }).id).toBe(original.id);
  });

  test("requests are recorded with status, latency, debug_id — and redacted credentials", async ({
    page,
    request,
  }) => {
    // The real bearer the SDK would send: valid, so the call passes auth and
    // reaches the business rule — and, being real, is exactly what must never
    // survive into the log.
    const token = await mintToken(request);

    // A failing call so a debug_id gets recorded (capture before approval)
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "28.00",
    });
    const failed = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(failed.status()).toBe(422);

    await page.goto("/dashboard/requests");

    // The failed capture is the newest row: 422, with a debug id. Exact,
    // because getByText is a substring match and a random debug id such as
    // mock-ZYRI4227PM3D (or a 422ms latency) contains the status too (#1087).
    const row = page
      .locator("tbody tr")
      .filter({ hasText: `/v2/checkout/orders/${id}/capture` })
      .first();
    await expect(row.getByText("422", { exact: true })).toBeVisible();
    await expect(row.getByText(/mock-/)).toBeVisible();

    // Expand: redacted auth header, request path, and the PayPal error body
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(page.getByText("Bearer ••••••••")).toBeVisible();
    await expect(page.getByText(/ORDER_NOT_APPROVED/).first()).toBeVisible();
    // The real token value must never appear anywhere on the page
    await expect(page.getByText(token)).toHaveCount(0);
  });

  test("a token exchange is recorded with the minted token masked", async ({
    page,
    request,
  }) => {
    const res = await request.post(`${PROXY}/v1/oauth2/token?e2e-mask=1`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: {
        grant_type: "client_credentials",
        client_secret: "E2E-CLIENT-SECRET-98765",
      },
    });
    expect(res.status()).toBe(200);

    // The caller still gets the real credential — the proxy is transparent.
    const token = ((await res.json()) as { access_token: string }).access_token;
    expect(token).toMatch(/OFFLINE-/);

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v1/oauth2/token?e2e-mask=1" })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();

    // What is worth seeing survives; the credentials do not — anywhere.
    await expect(page.getByText(/"token_type": "Bearer"/)).toBeVisible();
    await expect(page.getByText(/"expires_in": 32400/)).toBeVisible();
    await expect(page.getByText(token)).toHaveCount(0);
    await expect(page.getByText("E2E-CLIENT-SECRET-98765")).toHaveCount(0);
    await expect(
      page.getByText("grant_type=client_credentials&client_secret=••••••••"),
    ).toBeVisible();
  });

  test("a PayPal sandbox id sent to the emulator raises the hint, and Dismiss holds (#1192)", async ({
    page,
    request,
  }) => {
    const exchange = (clientId: string) =>
      request.post(`${PROXY}/v1/oauth2/token`, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:e2e-1192-secret`).toString("base64")}`,
        },
        form: { grant_type: "client_credentials" },
      });
    const hint = page.getByTestId("credential-target-hint");

    // Boundary first: the emulator's own pair on the emulator is no mismatch.
    expect((await exchange("paypal-emulator-mock")).status()).toBe(200);
    await page.goto("/dashboard/requests");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(hint).toHaveCount(0);

    // An id shaped like PayPal's (80 characters, built here, synthetic):
    // the emulator still answers 200, which is the problem the hint names.
    expect((await exchange(`AZ${"q".repeat(78)}`)).status()).toBe(200);
    const HINT =
      "Your app's last token request sent a PayPal sandbox client id to the local emulator. The emulator accepts any pair, so it worked, but nothing reached PayPal. To use PayPal's sandbox, switch the API target in the sidebar.";

    await page.goto("/dashboard");
    await expect(hint.getByRole("status")).toHaveText(HINT);

    await page.goto("/dashboard/requests");
    await expect(hint.getByRole("status")).toHaveText(HINT);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with the credentials hint shown",
    );

    // Keyboard only: Tab reaches Dismiss, Enter hides the hint and parks
    // focus on the main region.
    const dismiss = hint.getByRole("button", { name: "Dismiss" });
    await expect(dismiss).toHaveAttribute("data-hydrated", "true");
    await focusByTab(page, dismiss);
    await expect(dismiss).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(hint).toHaveCount(0);
    await expect(page.locator("#main")).toBeFocused();

    // Held across pages until a newer mismatching exchange.
    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(hint).toHaveCount(0);
  });

  test("a call's User-Agent and PayPal-Auth-Assertion are shown, and the assertion's merchant is named (#1243)", async ({
    page,
    request,
  }) => {
    // PayPal's own documented example assertion: unsigned, payer_id named.
    const assertion =
      "ew0KICAiYWxnIjogIm5vbmUiDQp9.ew0KICAiaXNzIjogImNsaWVudF9pZCIsDQogICJwYXllcl9pZCI6ICJtZXJjaGFudF9wYXllcl9pZCINCn0=.";
    const res = await request.post(`${PROXY}/v2/checkout/orders?e2e-caller=1`, {
      headers: {
        ...(await authed(request)),
        "User-Agent": "PayPal-Node-SDK/1.0",
        "PayPal-Auth-Assertion": assertion,
      },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "12.43" } }],
      },
    });
    expect(res.status()).toBe(201);

    // Reduced motion, so the trace panel is audited at rest rather than
    // mid-fade (its enter transition is motion-safe gated,
    // requests-client.tsx), as a11y.spec.ts audits an open row.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders?e2e-caller=1" })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(
      page.getByText("User-Agent: PayPal-Node-SDK/1.0"),
    ).toBeVisible();
    await expect(
      page.getByText(
        "Sent with PayPal-Auth-Assertion for payer_id merchant_payer_id, issued by client_id (unsigned). The proxy does not forward this header, so the call was answered as the account that owns the access token, not as that merchant.",
      ),
    ).toBeVisible();
    // The token itself is nowhere on the page.
    await expect(page.getByText(assertion)).toHaveCount(0);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with an assertion row expanded",
    );

    // Reachable from the keyboard, with a visible focus style.
    const link = page.getByRole("link", {
      name: "See which headers are forwarded",
    });
    await focusByTab(page, link);
    await expect(link).toBeFocused();
    const focusRing = await link.evaluate((el) => {
      const style = getComputedStyle(el);
      return `${style.outlineStyle} ${style.boxShadow}`;
    });
    expect(focusRing).not.toBe("none none");

    await link.press("Enter");
    await waitForSoftNavigation(page, /\/docs\/api-proxy#forwarded-headers$/);
    await expect(
      page.getByRole("heading", { name: "Forwarded headers" }),
    ).toBeVisible();
  });

  test("a long User-Agent wraps inside the drawer at 390px (#1243)", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const agent = `E2E-Long-Agent/${"x".repeat(200)}`;
    const res = await request.post(
      `${PROXY}/v2/checkout/orders?e2e-long-ua=1`,
      {
        headers: { ...(await authed(request)), "User-Agent": agent },
        data: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "12.44" } },
          ],
        },
      },
    );
    expect(res.status()).toBe(201);

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders?e2e-long-ua=1" })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    const line = page.getByText(`User-Agent: ${agent}`);
    await expect(line).toBeVisible();
    expect(await line.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  });

  test("records the body the caller decoded, for a gzipped answer and a plain one", async ({
    request,
  }) => {
    // From 16.4.6, Next.js gzips route handler answers for a client that
    // offers gzip (vercel/next.js#101280, #1364), and in this offline project
    // that happens on both legs. The proxy's own fetch to /api/mock offers
    // `gzip, deflate` and gets gzip back whatever the caller sent, and the
    // proxy's answer is gzipped again for a caller that offers gzip. The row
    // is written before that answer leaves, so the caller leg cannot put wire
    // bytes in it; the upstream leg can, if the proxy ever records an
    // upstream answer it did not decode. So each row is compared with the
    // text its caller got, and the two reads of one order with each other.
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "32.00",
    });
    const db = createClient({ url: OFFLINE_DB });
    const texts: string[] = [];
    try {
      for (const [acceptEncoding, encoding] of [
        ["gzip, deflate", "gzip"],
        ["identity", undefined],
      ] as const) {
        const res = await request.get(`${PROXY}/v2/checkout/orders/${id}`, {
          headers: {
            ...(await authed(request)),
            "Accept-Encoding": acceptEncoding,
          },
        });
        expect(res.status(), acceptEncoding).toBe(200);
        expect(res.headers()["content-encoding"], acceptEncoding).toBe(
          encoding,
        );
        const logId = res.headers()[LOG_ID_HEADER];
        expect(logId, acceptEncoding).toBeTruthy();
        const row = await db.execute({
          sql: `SELECT response_body FROM api_logs WHERE id = ?`,
          args: [logId ?? ""],
        });
        const text = await res.text();
        expect(row.rows[0]?.response_body, acceptEncoding).toBe(text);
        texts.push(text);
      }
    } finally {
      db.close();
    }
    expect(texts[1]).toBe(texts[0]);
  });

  test("a request body over the proxy's limit is refused with 413", async ({
    page,
    request,
  }) => {
    const res = await request.post(`${PROXY}/v2/checkout/orders?e2e-big=1`, {
      headers: { "content-type": "application/json" },
      data: "x".repeat(2 * 1024 * 1024),
    });

    expect(res.status()).toBe(413);
    expect(((await res.json()) as { name: string }).name).toBe(
      "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
    );

    // Refused, but still recorded — the Requests page is where a developer
    // finds out why their call never reached PayPal.
    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders?e2e-big=1" })
      .first();
    await expect(row.getByText("413", { exact: true })).toBeVisible();
  });

  test("failed requests get an inline plain-language explanation", async ({
    page,
    request,
  }) => {
    // Capture an unapproved order → PayPal's real 422 ORDER_NOT_APPROVED
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "31.00",
    });
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(422);

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: `/v2/checkout/orders/${id}/capture` })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();

    // The explainer decodes the error right under the response body
    await expect(page.getByText("What this error means")).toBeVisible();
    const panel = page
      .locator("section", { hasText: "What this error means" })
      .first();
    await expect(
      panel.getByText("ORDER_NOT_APPROVED", { exact: true }),
    ).toBeVisible();
    await expect(panel.getByText(/Likely cause:/)).toBeVisible();
    await expect(panel.getByText(/approve link/)).toBeVisible();
    await expect(
      panel.getByRole("link", { name: "PayPal docs (opens in a new tab)" }),
    ).toBeVisible();
  });

  test("a Payments v1 call is explained as the deprecated API, not as a bad id", async ({
    page,
    request,
  }) => {
    // What paypal-rest-sdk's Payment.create sends (#1032). The emulator does
    // not serve Payments v1, and its 404 stays the unserved-route answer.
    const path = "/v1/payments/payment?e2e-legacy-v1=1";
    const res = await request.post(`${PROXY}${path}`, {
      headers: await authed(request),
      data: { intent: "sale", payer: { payment_method: "paypal" } },
    });
    expect(res.status()).toBe(404);
    const body = (await res.json()) as {
      name: string;
      message: string;
      details: Array<{ issue: string }>;
    };
    expect(body.name).toBe("RESOURCE_NOT_FOUND");
    expect(body.details.map((d) => d.issue)).toEqual(["INVALID_RESOURCE_ID"]);
    expect(
      body.message.startsWith("No mock handler for POST /v1/payments/payment."),
    ).toBe(true);
    expect(body.message).toContain("deprecated Payments v1");

    await page.goto("/dashboard/requests");
    const row = page.locator("tbody tr").filter({ hasText: path }).first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();

    const panel = page
      .locator("section", { hasText: "What this error means" })
      .first();
    await expect(panel.getByText("Payments v1", { exact: true })).toBeVisible();
    await expect(panel.getByText(/deprecated Payments v1/)).toBeVisible();
    await expect(
      panel.getByRole("link", { name: "PayPal docs (opens in a new tab)" }),
    ).toHaveAttribute("href", PAYMENTS_V1_UPGRADE_GUIDE);
    // One explanation, and none of them blames the id.
    await expect(
      panel.getByRole("link", { name: "PayPal docs (opens in a new tab)" }),
    ).toHaveCount(1);
    await expect(
      panel.getByText("INVALID_RESOURCE_ID", { exact: true }),
    ).toHaveCount(0);
    await expect(panel.getByText(/id is malformed/)).toHaveCount(0);
    // Offline the explanation says it; the sandbox chip is for the call that
    // succeeds there, so an emulator row carries none.
    await expect(
      row.getByRole("link", { name: /^Legacy Payments v1/ }),
    ).toHaveCount(0);
  });

  test("recurring failures group into one inbox entry that opens exactly its calls", async ({
    page,
    request,
  }) => {
    // The same PayPal issue on two different orders: one endpoint once the
    // order id is folded, so one group however many other suites added to it.
    const ids: string[] = [];
    for (const amount of ["33.00", "34.00"]) {
      const { id } = await createOrder(request, { base: PROXY, amount });
      const capture = await request.post(
        `${PROXY}/v2/checkout/orders/${id}/capture`,
        { headers: await authed(request) },
      );
      expect(capture.status()).toBe(422);
      ids.push(id);
    }

    await page.goto("/dashboard/requests");
    await page.getByRole("link", { name: "Group recurring errors" }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Recurring errors" }),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/dashboard/requests/errors");

    const group = page
      .getByTestId("error-group")
      .filter({ hasText: "/v2/checkout/orders/{id}/capture" })
      .filter({ hasText: "ORDER_NOT_APPROVED" })
      .filter({ hasText: "Your app (recording proxy)" });
    await expect(group).toHaveCount(1);
    // Keyboard first: the summary is the disclosure's control.
    await group.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(group.getByText("Every call in this group")).toBeVisible();
    for (const id of ids) {
      await expect(
        group.getByText(`/v2/checkout/orders/${id}/capture`, { exact: true }),
      ).toBeVisible();
    }
    await expect(
      group.getByText("ORDER_NOT_APPROVED", { exact: true }).last(),
    ).toBeVisible();
    await expect(group.getByText(/Likely cause:/)).toBeVisible();

    const members = await group.locator("tbody tr").count();
    await group
      .getByRole("link", { name: /^Show these \d+ calls? in API Requests$/ })
      .click();
    await waitForSoftNavigation(
      page,
      /\/dashboard\/requests\?errorGroup=[0-9a-f]{16}$/,
    );
    await expect(page.getByText("Calls in one error group")).toBeVisible();
    const rows = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders/" });
    await expect(rows).toHaveCount(Math.min(members, 20));
    for (const id of ids) {
      await expect(
        rows.filter({ hasText: `/v2/checkout/orders/${id}/capture` }),
      ).toHaveCount(1);
    }

    // Beside an id the header names the id and the group is a chip, named by
    // the failure it stands for rather than by its handle, a hash nobody can
    // read.
    const handle = new URL(page.url()).searchParams.get("errorGroup") ?? "";
    await page.goto(
      `/dashboard/requests?resource=${ids[0]}&errorGroup=${handle}`,
    );
    await expect(page.getByText("Calls that named one resource")).toBeVisible();
    const chips = page.getByRole("list", { name: "Active filters" });
    await expect(
      chips.getByText(
        /POST \/v2\/checkout\/orders\/\{id\}\/capture on the .+: HTTP 422 ORDER_NOT_APPROVED/,
      ),
    ).toBeVisible();
    await expect(chips).not.toContainText(handle);
  });

  test("an error group link that names no group says so and offers the inbox", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests?errorGroup=0000000000000000");
    await expect(
      page.getByText("No recorded call belongs to this error group now."),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Open recurring errors" }),
    ).toHaveAttribute("href", "/dashboard/requests/errors");
  });

  test("the setup callout folds once the app has called the proxy, and opens to the one-URL config on PayPal Emulator's own port", async ({
    page,
    request,
  }) => {
    // The server is shared, so earlier specs have usually called the proxy
    // already; this one makes its own call so the folded state is not a
    // matter of run order (#1231). The same call the Overview's Connect
    // your app tick reads (e2e/first-session.spec.ts).
    await recordDeveloperCall(request);
    await page.goto("/dashboard/requests");
    const setup = page.getByTestId("requests-setup-disclosure");
    const summary = setup.locator("summary");
    await expect(summary).toHaveText("Point your app at the proxy");
    await expect(setup).not.toHaveAttribute("open", /.*/);
    // This server is not on 2999: PAYPAL_EMULATOR_MOCK_URL names its own port
    // (playwright.config.ts), and the callout is composed from it by
    // getProxyBaseUrl (lib/env.ts) rather than written as a literal (#1020).
    const port = new URL(page.url()).port;
    expect(port).not.toBe("2999");
    const snippet = `PAYPAL_API_BASE=http://127.0.0.1:${port}/api/paypal`;
    await expect(page.getByText(snippet, { exact: true })).toBeHidden();

    // Keyboard first: the summary is the disclosure's control. Focusing it
    // straight after load works because the page no longer streams behind
    // app/dashboard/loading.tsx (removed in a41d2431, #1295): it waited in
    // React's hidden `div#S:0` until its reveal, about 300ms after `load`,
    // and focus() on an element in a hidden container is a no-op.
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(setup).toHaveAttribute("open", /.*/);
    await expect(page.getByText(snippet, { exact: true })).toBeVisible();
    await expect(setup.getByRole("button", { name: "Copy" })).toBeVisible();
    await expect(page.getByText("the emulator", { exact: true })).toBeVisible();
  });

  test("the filters fold behind one disclosure that opens from the keyboard, and axe passes either way", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests");
    const filters = page.getByRole("region", { name: "Search and filter" });
    const disclosure = page.getByTestId("requests-filters-disclosure");
    const summary = disclosure.locator("summary");
    await expect(summary).toHaveText("Filters");
    await expect(disclosure).not.toHaveAttribute("open", /.*/);
    await expect(filters.getByLabel("Method", { exact: true })).toBeHidden();

    // From the search box, Tab reaches its Search button and then the
    // summary, and Enter opens it.
    await filters.getByLabel("Search", { exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(
      filters.getByRole("button", { name: "Search", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(summary).toBeFocused();

    // Workaround for an axe-core defect (#669, #730): the table's
    // overflow-x-auto wrapper is a scroll region inside the scrolling
    // <main>, and color-contrast throws on it below the fold instead of
    // checking the page. Upstream and the measurement are on fitToViewport.
    await fitToViewport(page, page.getByRole("main"));
    await expectNoSeriousA11yViolations(page, "/dashboard/requests");

    await page.keyboard.press("Enter");
    await expect(disclosure).toHaveAttribute("open", /.*/);
    await expect(filters.getByLabel("Method", { exact: true })).toBeVisible();
    await fitToViewport(page, page.getByRole("main"));
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with the filters open",
    );
  });

  test("a filter inside the disclosure opens it on arrival, and a search or a lookup alone does not", async ({
    page,
  }) => {
    const filters = page.getByRole("region", { name: "Search and filter" });
    const disclosure = page.getByTestId("requests-filters-disclosure");
    const summary = disclosure.locator("summary");
    const chips = filters.getByRole("list", { name: "Active filters" });

    await page.goto("/dashboard/requests?status=failed&target=sandbox");
    await expect(disclosure).toHaveAttribute("open", /.*/);
    await expect(summary).toHaveText("Filters (2 active)");
    await expect(filters.getByLabel("Status", { exact: true })).toHaveValue(
      "failed",
    );
    await expect(filters.getByLabel("Target", { exact: true })).toHaveValue(
      "sandbox",
    );
    await expect(chips.getByRole("listitem")).toHaveCount(2);
    await expect(chips).toContainText("Status:");
    await expect(chips).toContainText("Target:");

    await page.goto("/dashboard/requests?q=capture");
    await expect(disclosure).not.toHaveAttribute("open", /.*/);
    await expect(summary).toHaveText("Filters");
    await expect(filters.getByLabel("Search", { exact: true })).toHaveValue(
      "capture",
    );
    await expect(chips).toContainText("Search:");

    // A resource id is a field inside the disclosure, so it opens it, and
    // the header card still describes the lookup.
    await page.goto(`/dashboard/requests?resource=${SAMPLE_ORDERS.euro}`);
    await expect(disclosure).toHaveAttribute("open", /.*/);
    await expect(summary).toHaveText("Filters (1 active)");
    await expect(
      filters.getByLabel("Resource ID", { exact: true }),
    ).toHaveValue(SAMPLE_ORDERS.euro);
    await expect(page.getByText("Calls that named one resource")).toBeVisible();

    // A recorded call's id rides as a hidden input the header describes,
    // so it leaves the disclosure shut.
    await page.goto("/dashboard/requests?log=req-not-recorded-1231");
    await expect(disclosure).not.toHaveAttribute("open", /.*/);
    await expect(page.getByText("One recorded call")).toBeVisible();
  });

  test("a search keeps a filter already set inside the closed disclosure", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests?status=failed");
    const filters = page.getByRole("region", { name: "Search and filter" });
    const disclosure = page.getByTestId("requests-filters-disclosure");
    await disclosure.locator("summary").click();
    await expect(disclosure).not.toHaveAttribute("open", /.*/);

    const search = filters.getByLabel("Search", { exact: true });
    await search.fill("capture");
    await search.press("Enter");
    await waitForSoftNavigation(
      page,
      "/dashboard/requests?q=capture&status=failed",
    );

    await filters.getByLabel("Search", { exact: true }).fill("orders");
    await filters.getByRole("button", { name: "Search", exact: true }).click();
    await waitForSoftNavigation(
      page,
      "/dashboard/requests?q=orders&status=failed",
    );
  });

  test("the table is on screen without scrolling, and the search shares one row with its button on a phone", async ({
    page,
    request,
  }) => {
    // The folded setup card is what makes the room, so the state the
    // criterion names is set up here: one developer call recorded.
    await recordDeveloperCall(request);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto("/dashboard/requests");
    const header = page.getByRole("columnheader", {
      name: "Request",
      exact: true,
    });
    // The whole header cell, not part of it: the row is read without
    // scrolling.
    await expect(header).toBeInViewport({ ratio: 1 });
    const disclosure = page.getByTestId("requests-filters-disclosure");
    await expect(disclosure).not.toHaveAttribute("open", /.*/);
    const filters = page.getByRole("region", { name: "Search and filter" });
    await expect(filters.getByLabel("Method", { exact: true })).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    const search = filters.getByLabel("Search", { exact: true });
    const button = filters.getByRole("button", { name: "Search", exact: true });
    const field = await search.boundingBox();
    const submit = await button.boundingBox();
    if (!field || !submit) throw new Error("the search row did not render");
    // One row: the button sits beside the field, its top and bottom edges
    // on the field's.
    expect(submit.x).toBeGreaterThan(field.x + field.width - 1);
    expect(Math.abs(submit.y - field.y)).toBeLessThan(1);
    expect(Math.abs(submit.height - field.height)).toBeLessThan(1);
    await expect(disclosure).not.toHaveAttribute("open", /.*/);
  });

  test("the duration explanation opens on hover, focus and click, and Escape closes it", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests");
    const trigger = page.getByRole("button", {
      name: "How duration is measured",
    });
    await expect(trigger).toHaveAccessibleDescription(
      "Duration is the round trip to that target, and zero when PayPal Emulator answered the call itself: a cassette, a refusal, or a signature it verified on its own. PayPal Emulator's own recording is not counted in it.",
    );
    await expect(trigger).toHaveAttribute("aria-expanded", "false");

    await trigger.hover();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    // The panel opens below the line (side="bottom"), wholly on screen: above
    // it, it was drawn under the sticky header and banner and lost its first
    // lines.
    const panel = page.getByText(/^Duration is the round trip/);
    await expect(panel).toBeInViewport({ ratio: 1 });
    const triggerBox = await trigger.boundingBox();
    const panelBox = await panel.boundingBox();
    if (!triggerBox || !panelBox)
      throw new Error("the explanation did not render");
    expect(panelBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
    await page.mouse.move(0, 0);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");

    await trigger.focus();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");

    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  test("the keyboard reaches the page's controls in visual order, each with a visible focus and a 24px target", async ({
    page,
    request,
  }) => {
    await recordDeveloperCall(request);
    await page.goto("/dashboard/requests");
    const filters = page.getByRole("region", { name: "Search and filter" });
    const stops = [
      page.getByRole("button", { name: "How duration is measured" }),
      page.getByRole("link", { name: "Group recurring errors" }),
      page.getByRole("link", {
        name: "Compare sandbox answers with the emulator",
      }),
      page.getByTestId("requests-setup-disclosure").locator("summary"),
      filters.getByLabel("Search", { exact: true }),
      filters.getByRole("button", { name: "Search", exact: true }),
      page.getByTestId("requests-filters-disclosure").locator("summary"),
    ];
    // The search field draws focus with the shared field border rather than
    // an outline (components/ui/input.tsx), so its resting border is what a
    // focused one has to differ from.
    const restingBorder = await filters
      .getByLabel("Search", { exact: true })
      .evaluate((el) => getComputedStyle(el).borderColor);
    const [first, ...rest] = stops;
    if (!first) throw new Error("no stops to walk");
    await first.focus();
    for (const stop of [first, ...rest]) {
      if (stop !== first) await page.keyboard.press("Tab");
      await expect(stop).toBeFocused();
      const box = await stop.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
      const focusStyle = () =>
        stop.evaluate((el) => {
          const style = getComputedStyle(el);
          return el.localName === "input"
            ? style.borderColor
            : `${style.outlineStyle} ${style.outlineWidth}`;
        });
      if (await stop.evaluate((el) => el.localName === "input")) {
        // Polled: the field's border eases in over a color transition.
        await expect.poll(focusStyle).not.toBe(restingBorder);
      } else {
        expect(await focusStyle()).toBe("solid 2px");
      }
    }
  });

  test("a page past the end of the unfiltered list says how many there are", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests?page=999999");
    await expect(
      page.getByText(
        /^Page 999999 doesn't exist: PayPal Emulator has \d+ recorded calls? across \d+ pages?\.$/,
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Go to page 1" }),
    ).toHaveAttribute("href", "/dashboard/requests");
  });

  test("a rate-limited capture keeps its Retry-After and debug id on the row (#1220, #852)", async ({
    page,
    request,
  }) => {
    // `.29`: the emulator's first capture answers 429 with Retry-After, the
    // retry succeeds (lib/emulator/failures.ts).
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "12.29",
    });
    expect((await request.get(`${PROXY}/approve?token=${id}`)).status()).toBe(
      200,
    );
    const capturePath = `${PROXY}/v2/checkout/orders/${id}/capture`;
    const limited = await request.post(capturePath, {
      headers: await authed(request),
    });
    expect(limited.status()).toBe(429);
    const retried = await request.post(capturePath, {
      headers: await authed(request),
    });
    expect(retried.status()).toBe(201);

    await page.goto(`/dashboard/requests?resource=${id}`);
    const headersOf = async (status: string) => {
      const row = page
        .locator("tbody tr")
        .filter({ hasText: `/v2/checkout/orders/${id}/capture` })
        .filter({ has: page.getByText(status, { exact: true }) });
      await row.getByRole("button", { name: /Expand request POST/ }).click();
      const block = page
        .locator("section")
        .filter({ has: page.getByText("Response headers", { exact: true }) })
        .locator("pre");
      await expect(block).toBeVisible();
      const text = await block.innerText();
      await row.getByRole("button", { name: /Collapse request POST/ }).click();
      return text;
    };

    const limitedHeaders = await headersOf("429");
    expect(limitedHeaders).toContain("retry-after: 1");
    // The emulator sends Paypal-Debug-Id on every answer (#852): the body's
    // debug_id on the 429, a fresh id on the 201, whose body has none.
    expect(limitedHeaders).toMatch(/^paypal-debug-id: mock-\S{12}$/m);
    const capturedHeaders = await headersOf("201");
    expect(capturedHeaders).toContain("content-type: application/json");
    expect(capturedHeaders).toMatch(/^paypal-debug-id: mock-\S{12}$/m);
  });
});

/**
 * Correlating a recorded call with the resource it named, both ways (issue
 * #283 item 14, the narrow prerequisite of #356).
 *
 * This suite runs offline, so it is also the pin on the half a unit test
 * cannot reach: a call the proxy forwards to the EMULATOR stores the request
 * id it was sent, with target "emulator". The emulator route itself records
 * nothing, deliberately — a second writer there would double every proxied
 * offline call — so if that write ever moved out of the proxy, this is what
 * goes red.
 */
test.describe("Correlating calls with a resource", () => {
  /**
   * The state the colliding-id case writes straight to the database, and the
   * hook that puts it back however that test ends.
   *
   * Not a `finally` in the test body: a timeout abandons the body mid-await,
   * so the restore would be skipped, and a `reporting`-source row left in
   * the shared offline database is $64 on every later spec's Overview. This
   * hook runs on its own budget, as the cleanup in e2e/mcp.spec.ts does.
   *
   * `sync_meta` is part of that state: with no transactions sync recorded,
   * every payment read serves the SAMPLE set instead of the database
   * (lib/paypal.ts, samplesStandIn), so rows inserted here would be
   * invisible and the assertions would fail for a reason that has nothing to
   * do with the collision. Whatever the mark was is restored, because a spec
   * that ran before this one may have cleared it on purpose.
   */
  let collisionRowKeys: string[] = [];
  let collisionLogId: string | null = null;
  let priorSyncMark: { lastSynced: string | null; count: number } | null = null;

  test.afterEach(async () => {
    if (collisionLogId === null) return;
    const logId = collisionLogId;
    const rowKeys = collisionRowKeys;
    const mark = priorSyncMark;
    collisionLogId = null;
    collisionRowKeys = [];
    priorSyncMark = null;
    const db = createClient({ url: OFFLINE_DB });
    try {
      await db.batch(
        [
          {
            sql: `DELETE FROM synced_transactions
                   WHERE row_key IN (${rowKeys.map(() => "?").join(", ")})`,
            args: rowKeys,
          },
          {
            sql: `DELETE FROM api_log_resources WHERE log_id = ?`,
            args: [logId],
          },
          { sql: `DELETE FROM api_logs WHERE id = ?`, args: [logId] },
          mark === null
            ? {
                sql: `DELETE FROM sync_meta WHERE data_type = 'transactions'`,
                args: [],
              }
            : {
                sql: `INSERT OR REPLACE INTO sync_meta
                        (data_type, last_synced, record_count)
                      VALUES ('transactions', ?, ?)`,
                args: [mark.lastSynced, mark.count],
              },
        ],
        "write",
      );
    } finally {
      db.close();
    }
  });

  test("an emulated call stores its request id, and links to the timeline and back", async ({
    page,
    request,
  }) => {
    const requestId = `e2e-correlate-${Date.now()}`;
    const created = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "31.00" } }],
      },
    });
    expect(created.status()).toBe(201);
    const { id } = (await created.json()) as { id: string };

    // Approve and capture through the proxy, with no request id this time:
    // the two calls that name this order must both be correlated, whether or
    // not they carried an idempotency key.
    await request.get(`${PROXY}/approve?token=${id}`);
    const captured = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(captured.status()).toBe(201);

    // The resource filter is the list of calls that named this order: the
    // create (its answer carried the id) and the capture (its path did).
    await page.goto(`/dashboard/requests?resource=${id}`);
    await expect(page.getByText(`Order ${id}`)).toBeVisible();
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(
      page.getByText(/named in the path or the response body of 2 calls/),
    ).toBeVisible();

    // Offline, the call went to the emulator, and that is where the request
    // id was stored from.
    // The create, told from the capture by its path rather than by DOM order.
    const createRow = rows.filter({ hasNotText: "/capture" });
    await expect(createRow.getByText("emulator")).toBeVisible();
    await createRow
      .getByRole("button", { name: /Expand request POST/ })
      .click();
    await expect(
      page.getByText(`PayPal-Request-Id: ${requestId}`, { exact: true }),
    ).toBeVisible();
    // And the evidence for the link is on screen beside the id.
    await expect(page.getByText("(in the response body)")).toBeVisible();

    // Request row → timeline.
    await page
      .getByRole("link", { name: `Open timeline for ${id}` })
      .first()
      .click();
    await waitForSoftNavigation(page, new RegExp(`/dashboard/payments/${id}$`));
    await expect(
      page.getByRole("heading", { name: "Payment timeline" }),
    ).toBeVisible();

    // Timeline → the calls that produced it, reached by keyboard alone: the
    // payment's Logs tab holds them (#1223), two arrows right of Overview.
    await page.getByRole("tab", { name: "Overview" }).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/payments/${id}\\?tab=logs$`),
    );
    const back = page.getByRole("link", {
      name: /Open all 2 calls that named this id/,
    });
    await expect(back).toBeVisible();
    await back.press("Enter");
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/requests\\?resource=${id}`),
    );
    await expect(page.locator("tbody tr")).toHaveCount(2);
  });

  test("a colliding id links to the record of the kind the page is about", async ({
    page,
    request,
  }) => {
    // The bug (#384): the link carried the PayPal id, and
    // /dashboard/payments/<id> resolves on `row_key` before it falls back to
    // `transaction_id` — so where one string is both an Orders v2 id and a
    // reporting row's transaction_id, the link the ?kind=transaction view
    // emitted opened the ORDER.
    //
    // The order half comes through the proxy, so the row and its recorded
    // call are real. The reporting half is written straight to the database,
    // as the webhook specs write a legacy delivery: PayPal chooses the ids,
    // so a collision cannot be arranged through the API, and offline
    // Transaction Search reports the emulator's own rows and not this one.
    const { id } = await createOrder(request, { base: PROXY, amount: "33.00" });
    // Capture refuses an unapproved order with a 422, as PayPal's does.
    await request.get(`${PROXY}/approve?token=${id}`);
    const captured = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(captured.status()).toBe(201);

    const reportingRowKey = `${id.toLowerCase()}~T0006~e2ecollision01`;
    const feeRowKey = `${reportingRowKey}-fee`;
    const logId = `REQ-E2E-COLLIDE-${Date.now()}`;
    const db = createClient({ url: OFFLINE_DB });
    try {
      // Whatever the transactions mark is now, so afterEach can put it back.
      const marks = await db.execute(
        `SELECT last_synced, record_count FROM sync_meta
          WHERE data_type = 'transactions'`,
      );
      const mark = marks.rows[0];
      priorSyncMark = mark
        ? {
            lastSynced:
              mark.last_synced === null ? null : String(mark.last_synced),
            count: Number(mark.record_count),
          }
        : null;
      // Registered here: after the mark has been read, so the restore can
      // only ever run against one this test saw, and before the write below,
      // which is one transaction and so has either all landed or none of it.
      collisionRowKeys = [reportingRowKey, feeRowKey];
      collisionLogId = logId;

      await db.batch(
        [
          {
            sql: `INSERT INTO synced_transactions
                    (row_key, transaction_id, kind, event_code, status, amount,
                     currency, fee, customer, customer_name, created_at, raw,
                     source, first_seen_at)
                  VALUES (?, ?, 'transaction', 'T0006', 'COMPLETED', 64.00,
                          'USD', -2.16, ?, 'Rep Orted', ?, '{}', 'reporting',
                          ?)`,
            args: [
              reportingRowKey,
              id,
              COLLISION_PAYER,
              COLLISION_REPORTED_AT,
              COLLISION_REPORTED_AT,
            ],
          },
          {
            sql: `INSERT INTO api_logs
                    (id, method, path, status, duration_ms, target,
                     request_headers, request_body, response_body, created_at)
                  VALUES (?, 'GET',
                          '/v1/reporting/transactions?start_date=2026-09-02',
                          200, 88, 'emulator', '{}', '', ?, ?)`,
            args: [
              logId,
              JSON.stringify({
                transaction_details: [
                  { transaction_info: { transaction_id: id } },
                ],
              }),
              COLLISION_REPORTED_AT,
            ],
          },
          {
            sql: `INSERT INTO api_log_resources
                    (log_id, resource_id, resource_kind, source, created_at,
                     position)
                  VALUES (?, ?, 'transaction', 'response', ?, 0)`,
            args: [logId, id, COLLISION_REPORTED_AT],
          },
          // With no transactions sync recorded, every payment read serves
          // the sample set and these rows are invisible (lib/paypal.ts).
          {
            sql: `INSERT OR REPLACE INTO sync_meta
                    (data_type, last_synced, record_count)
                  VALUES ('transactions', ?, 1)`,
            args: [COLLISION_REPORTED_AT],
          },
        ],
        "write",
      );

      // The transaction view: one link, and it carries the reporting row's
      // key rather than the id both records answer to.
      await page.goto(`/dashboard/requests?resource=${id}&kind=transaction`);
      const timeline = page.getByRole("link", {
        name: "Open this payment's timeline",
      });
      await expect(timeline).toHaveAttribute(
        "href",
        `/dashboard/payments/${reportingRowKey}`,
      );

      // The Correlation panel is the second surface the issue names, and it
      // resolves each ref by the kind that call named it as.
      await page
        .getByRole("button", { name: /Expand request GET/ })
        .first()
        .click();
      await expect(
        page.getByRole("link", { name: `Open timeline for ${id}` }),
      ).toHaveAttribute("href", `/dashboard/payments/${reportingRowKey}`);

      // A SOFT navigation: the panel above only opens once the page has
      // hydrated, so Enter is the router's, and the URL moves only once the
      // router has the page's payload, a server round trip.
      // waitForSoftNavigation waits that out, and any loader after it, so
      // the assertions below measure the page, not the machine (#508).
      await timeline.press("Enter");
      await waitForSoftNavigation(
        page,
        `**/dashboard/payments/${reportingRowKey}`,
      );
      // The reporting row, told from the order by what only it shows.
      await expect(
        page.getByText("PayPal transaction ID", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(COLLISION_PAYER).first()).toBeVisible();
      await expect(page.getByText("Intent", { exact: true })).toHaveCount(0);

      // The order view of the same string still opens the order, whose row
      // key IS that string.
      await page.goto(`/dashboard/requests?resource=${id}&kind=order`);
      await expect(
        page.getByRole("link", { name: "Open this payment's timeline" }),
      ).toHaveAttribute("href", `/dashboard/payments/${id}`);

      // A second reporting row under the same transaction_id, which PayPal
      // documents as ordinary: neither row is "the" record, so both surfaces
      // drop the link, say why, and offer the Payments page instead.
      await db.execute({
        sql: `INSERT INTO synced_transactions
                (row_key, transaction_id, kind, event_code, status, amount,
                 currency, customer, created_at, raw, source, first_seen_at)
              VALUES (?, ?, 'transaction', 'T0107', 'COMPLETED', -2.16, 'USD',
                      ?, ?, '{}', 'reporting', ?)`,
        args: [
          feeRowKey,
          id,
          COLLISION_PAYER,
          COLLISION_REPORTED_AT,
          COLLISION_REPORTED_AT,
        ],
      });
      await page.goto(`/dashboard/requests?resource=${id}&kind=transaction`);
      await expect(
        page.getByRole("link", { name: "Open this payment's timeline" }),
      ).toHaveCount(0);
      await expect(page.getByText(NO_TIMELINE_FOR_ID)).toBeVisible();
      await expect(
        page.getByRole("link", { name: PAYMENT_SEARCH_LABEL }).first(),
      ).toHaveAttribute("href", `/dashboard/payments?q=${id}`);

      await page
        .getByRole("button", { name: /Expand request GET/ })
        .first()
        .click();
      await expect(
        page.getByRole("link", { name: `Open timeline for ${id}` }),
      ).toHaveCount(0);
      await expect(page.getByText(NO_TIMELINE_SHORT)).toBeVisible();
      await expect(
        page.getByRole("link", { name: `${PAYMENT_SEARCH_LABEL}: ${id}` }),
      ).toHaveAttribute("href", `/dashboard/payments?q=${id}`);
    } finally {
      db.close();
    }
  });

  test("the calls sharing one request id are shown as the pair they are", async ({
    page,
  }) => {
    // The seeded session retries a rate-limited create under the same
    // PayPal-Request-Id, so both attempts carry it. A lookup that answered
    // with one row would hide the 429 that explains the retry.
    await page.goto(`/dashboard/requests?requestId=${SAMPLE_RETRY_REQUEST_ID}`);
    await expect(
      page.getByText(`PayPal-Request-Id: ${SAMPLE_RETRY_REQUEST_ID}`, {
        exact: true,
      }),
    ).toBeVisible();
    const rows = page.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "429" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "201" })).toHaveCount(1);

    // A page past the end is a fault in the URL, not in the data: saying
    // "nothing matched this id" there would be a claim about the pair above.
    await page.goto(
      `/dashboard/requests?requestId=${SAMPLE_RETRY_REQUEST_ID}&page=42`,
    );
    await expect(
      page.getByText(/Page 42 doesn't exist: this id matched 2 calls/),
    ).toBeVisible();
    await page.getByRole("link", { name: "Go to page 1" }).press("Enter");
    await expect(page.locator("tbody tr")).toHaveCount(2);
  });

  test("an id nothing recorded says so, and passes the accessibility audit", async ({
    page,
  }) => {
    // A real id shape that no recorded call names: the empty state has to say
    // that nothing matched, not look like a broken filter.
    await page.goto(`/dashboard/requests?resource=${SAMPLE_ORDERS.euro}`);
    await expect(page.getByText(NO_CALLS_FOR_ID)).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(1);
    await expect(
      page.getByRole("link", { name: "Clear this filter" }),
    ).toBeVisible();
    // The filtered view is a state the route audit never opens: it audits
    // /dashboard/requests bare.
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/requests?resource=${SAMPLE_ORDERS.euro}`,
    );

    // The same sentence on the other side of the link, where a payment has
    // no recorded calls at all: its Logs tab (#1223).
    await page.goto(
      `/dashboard/payments/${SAMPLE_ORDERS.readyToCapture}?tab=logs`,
    );
    await expect(page.getByText(NO_CALLS_FOR_ID)).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      `/dashboard/payments/${SAMPLE_ORDERS.readyToCapture}?tab=logs`,
    );
  });

  test("a repeated or absurd query parameter is answered, not an error page", async ({
    page,
  }) => {
    // Both of these rendered the error boundary, which blames a corrupted
    // data file, when the page read a repeated parameter as a string and
    // multiplied an unbounded page number into an offset (found in review).
    // A URL a developer can type by accident must not look like data loss.
    await page.goto(
      `/dashboard/requests?resource=${SAMPLE_ORDERS.euro}&resource=${SAMPLE_ORDERS.readyToCapture}`,
    );
    await expect(page.getByText(NO_CALLS_FOR_ID)).toBeVisible();
    // The first value is the one answered, and the page says which id it is
    // about rather than silently merging two.
    await expect(page.getByText(SAMPLE_ORDERS.euro)).toBeVisible();

    await page.goto(
      `/dashboard/requests?resource=${SAMPLE_ORDERS.euro}&page=99999999999999999999`,
    );
    await expect(page.getByText(NO_CALLS_FOR_ID)).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Something went wrong" }),
    ).toHaveCount(0);
  });
});

test.describe("Searching and filtering the request log", () => {
  // The seeded capture PayPal refused because the buyer had not approved the
  // order: a failed call with an error code, a debug id and an endpoint of
  // its own, so every filter below can find it without depending on what
  // another spec in this project recorded.
  const CAPTURE_PATH = `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`;
  const SAMPLE_DEBUG_ID = "mock-SAMPLE0422";

  test("filters compose in the URL, survive a reload and clear from the keyboard", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests");
    const filters = page.getByRole("region", { name: "Search and filter" });
    // Unfiltered, everything but the search is folded away (#1231).
    await page
      .getByTestId("requests-filters-disclosure")
      .locator("summary")
      .click();
    await filters.getByLabel("Status", { exact: true }).selectOption("failed");
    await filters
      .getByLabel("Error code", { exact: true })
      .fill("order_not_approved");
    await filters.getByLabel("Endpoint", { exact: true }).fill(CAPTURE_PATH);
    await filters.getByLabel("Endpoint", { exact: true }).press("Enter");

    await waitForSoftNavigation(
      page,
      `/dashboard/requests?status=failed&endpoint=${encodeURIComponent(CAPTURE_PATH)}&errorCode=order_not_approved`,
    );
    const rows = page.locator("tbody tr");
    await expect(rows.filter({ hasText: SAMPLE_DEBUG_ID })).toHaveCount(1);
    // The successful capture of the same order shares the endpoint and is
    // kept out by the status and the error code together.
    await expect(rows.filter({ hasText: "201" })).toHaveCount(0);

    // A reload asks the same question again: the URL is the filter.
    await page.reload();
    await expect(filters.getByLabel("Endpoint", { exact: true })).toHaveValue(
      CAPTURE_PATH,
    );
    await expect(rows.filter({ hasText: SAMPLE_DEBUG_ID })).toHaveCount(1);

    // One chip per filter, each removable on its own.
    await filters
      .getByRole("link", { name: "Remove the status filter" })
      .press("Enter");
    await waitForSoftNavigation(
      page,
      `/dashboard/requests?endpoint=${encodeURIComponent(CAPTURE_PATH)}&errorCode=order_not_approved`,
    );
    await expect(rows.filter({ hasText: SAMPLE_DEBUG_ID })).toHaveCount(1);

    await filters
      .getByRole("link", { name: "Clear all filters" })
      .press("Enter");
    await waitForSoftNavigation(page, "/dashboard/requests");
    await expect(filters.getByLabel("Endpoint", { exact: true })).toHaveValue(
      "",
    );
  });

  test("a filter nothing matches says how to broaden it, and passes the audit", async ({
    page,
  }) => {
    const url = "/dashboard/requests?q=no-call-ever-said-this-354&since=15m";
    await page.goto(url);
    await expect(
      page.getByText("No recorded calls match every active filter."),
    ).toBeVisible();
    await expect(
      page.getByText(/Remove a filter above, pick a longer time window/),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(page, url);
  });

  test("a saved view keeps the filters under a name, and can be deleted", async ({
    page,
  }) => {
    await page.goto(`/dashboard/requests?debugId=${SAMPLE_DEBUG_ID}`);
    const filters = page.getByRole("region", { name: "Search and filter" });
    await filters
      .getByLabel("Save these filters as a view", { exact: true })
      .fill("Refused sample capture");
    await filters.getByRole("button", { name: "Save view" }).click();
    const view = filters.getByRole("link", { name: "Refused sample capture" });
    await expect(view).toBeVisible();

    await filters.getByRole("link", { name: "Clear all filters" }).click();
    await waitForSoftNavigation(page, "/dashboard/requests");
    await view.click();
    await waitForSoftNavigation(
      page,
      `/dashboard/requests?debugId=${SAMPLE_DEBUG_ID}`,
    );
    await expect(
      page.locator("tbody tr").filter({ hasText: SAMPLE_DEBUG_ID }),
    ).toHaveCount(1);

    await filters
      .getByRole("button", {
        name: "Delete the saved view Refused sample capture",
      })
      .click();
    await expect(view).toHaveCount(0);
  });

  // Who sent a call (#1249). Any local caller may name a sender with
  // x-paypal-emulator-origin (lib/proxy-headers.ts), so this spec sends one
  // call as the app, one as the API Explorer and one as an MCP tool, each
  // under its own marker path so the rows are told apart by path alone.
  const ORIGIN_MARKERS = {
    app: "/v2/checkout/orders?e2e-origin-app=1",
    explorer: "/v2/checkout/orders?e2e-origin-explorer=1",
    mcp: "/v2/checkout/orders?e2e-origin-mcp=1",
  } as const;

  async function sendAsEachSender(request: APIRequestContext): Promise<void> {
    for (const [origin, path] of Object.entries(ORIGIN_MARKERS)) {
      const res = await request.post(`${PROXY}${path}`, {
        headers: {
          ...(await authed(request)),
          ...(origin === "app" ? {} : { "x-paypal-emulator-origin": origin }),
        },
        data: {
          intent: "CAPTURE",
          purchase_units: [
            { amount: { currency_code: "USD", value: "12.49" } },
          ],
        },
      });
      expect(res.status()).toBe(201);
    }
  }

  test("My app only, Agent calls and a keyboard-chosen sender each list that sender's calls alone", async ({
    page,
    request,
  }) => {
    await sendAsEachSender(request);
    const rows = page.locator("tbody tr");
    const row = (origin: keyof typeof ORIGIN_MARKERS) =>
      rows.filter({ hasText: ORIGIN_MARKERS[origin] });
    const filters = page.getByRole("region", { name: "Search and filter" });
    const chips = filters.getByRole("list", { name: "Active filters" });

    await page.goto("/dashboard/requests");
    await expect(row("app")).toHaveCount(1);
    await expect(row("explorer")).toHaveCount(1);
    await expect(row("mcp")).toHaveCount(1);

    const myApp = filters.getByRole("link", { name: "My app only" });
    await myApp.click();
    await waitForSoftNavigation(page, "/dashboard/requests?origin=app");
    await expect(myApp).toHaveAttribute("aria-current", "page");
    await expect(chips).toContainText("Sent by: Your app");
    await expect(row("app")).toHaveCount(1);
    await expect(row("explorer")).toHaveCount(0);
    await expect(row("mcp")).toHaveCount(0);

    const agent = filters.getByRole("link", { name: "Agent calls" });
    await agent.click();
    await waitForSoftNavigation(page, "/dashboard/requests?origin=mcp");
    await expect(agent).toHaveAttribute("aria-current", "page");
    await expect(myApp).not.toHaveAttribute("aria-current", /.*/);
    await expect(chips).toContainText("Sent by: MCP tool");
    await expect(row("mcp")).toHaveCount(1);
    await expect(row("app")).toHaveCount(0);
    await expect(row("explorer")).toHaveCount(0);

    // Keyboard only: the Filters summary, Enter, the Sent by select, a
    // typed choice, then Apply filters.
    await page.goto("/dashboard/requests");
    const disclosure = page.getByTestId("requests-filters-disclosure");
    const summary = disclosure.locator("summary");
    await focusByTab(page, summary);
    await page.keyboard.press("Enter");
    await expect(disclosure).toHaveAttribute("open", /.*/);
    const sentBy = filters.getByLabel("Sent by", { exact: true });
    await focusByTab(page, sentBy);
    await expect(sentBy).toHaveValue("");
    // A closed select picks the option its typed text starts.
    await page.keyboard.type("API");
    await expect(sentBy).toHaveValue("explorer");
    const apply = filters.getByRole("button", { name: "Apply filters" });
    await focusByTab(page, apply);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, "/dashboard/requests?origin=explorer");
    await expect(chips).toContainText("Sent by: API Explorer");
    await expect(row("explorer")).toHaveCount(1);
    await expect(row("app")).toHaveCount(0);
    await expect(row("mcp")).toHaveCount(0);

    await filters
      .getByRole("link", { name: "Remove the sent by filter" })
      .press("Enter");
    await waitForSoftNavigation(page, "/dashboard/requests");
    await expect(chips).toHaveCount(0);
    await expect(row("mcp")).toHaveCount(1);
  });

  test("a sender chosen in the form is in the URL, survives a refresh and is kept by a saved view", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests?status=failed");
    const filters = page.getByRole("region", { name: "Search and filter" });
    const chips = filters.getByRole("list", { name: "Active filters" });
    const sentBy = filters.getByLabel("Sent by", { exact: true });
    await sentBy.selectOption({ label: "Workflow run" });
    await filters.getByRole("button", { name: "Apply filters" }).click();
    // FILTER_KEYS order: the sender straight after the status and target.
    await waitForSoftNavigation(
      page,
      "/dashboard/requests?status=failed&origin=workflow",
    );

    await page.reload();
    await expect(sentBy).toHaveValue("workflow");
    await expect(
      page.getByTestId("requests-filters-disclosure").locator("summary"),
    ).toHaveText("Filters (2 active)");

    // Removing one chip keeps the other.
    await filters
      .getByRole("link", { name: "Remove the status filter" })
      .click();
    await waitForSoftNavigation(page, "/dashboard/requests?origin=workflow");
    await expect(chips).toContainText("Sent by: Workflow run");

    await filters
      .getByLabel("Save these filters as a view", { exact: true })
      .fill("Workflow sends");
    await filters.getByRole("button", { name: "Save view" }).click();
    const view = filters.getByRole("link", { name: "Workflow sends" });
    await expect(view).toHaveAttribute("aria-current", "page");

    await filters.getByRole("link", { name: "Clear all filters" }).click();
    await waitForSoftNavigation(page, "/dashboard/requests");
    await view.click();
    await waitForSoftNavigation(page, "/dashboard/requests?origin=workflow");
    await expect(sentBy).toHaveValue("workflow");

    await filters
      .getByRole("button", { name: "Delete the saved view Workflow sends" })
      .click();
    await expect(view).toHaveCount(0);
  });

  test("a sender no filter offers is dropped, and the sender filter passes the audit", async ({
    page,
  }) => {
    const filters = page.getByRole("region", { name: "Search and filter" });
    const chips = filters.getByRole("list", { name: "Active filters" });
    const disclosure = page.getByTestId("requests-filters-disclosure");
    for (const origin of ["unlisted", "Explorer", "", "nobody"]) {
      await page.goto(`/dashboard/requests?origin=${origin}`);
      await expect(chips, origin).toHaveCount(0);
      await expect(disclosure.locator("summary"), origin).toHaveText("Filters");
    }

    await page.goto("/dashboard/requests?origin=app");
    await expect(disclosure).toHaveAttribute("open", /.*/);
    await expect(disclosure.locator("summary")).toHaveText(
      "Filters (1 active)",
    );
    // `getByLabel` resolves through the <label for>, so this is the select's
    // accessible name and not only text beside it.
    await expect(filters.getByLabel("Sent by", { exact: true })).toHaveValue(
      "app",
    );
    // Workaround for the axe-core scroll-region defect (#669, #730); see the
    // disclosure test above.
    await fitToViewport(page, page.getByRole("main"));
    await expectNoSeriousA11yViolations(page, "/dashboard/requests?origin=app");

    for (const name of ["My app only", "Agent calls"]) {
      const link = filters.getByRole("link", { name });
      const box = await link.boundingBox();
      expect(box?.width ?? 0, name).toBeGreaterThanOrEqual(24);
      expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(24);
      await focusByTab(page, link);
      const focusRing = await link.evaluate((el) => {
        const style = getComputedStyle(el);
        return `${style.outlineStyle} ${style.boxShadow}`;
      });
      expect(focusRing, name).not.toBe("none none");
    }
  });
});

test.describe("Linking to one recorded call (#1261)", () => {
  /**
   * One call through the proxy that answers 404, and the id PayPal Emulator
   * recorded it under: what a workflow step's link names.
   */
  async function recordCall(
    request: APIRequestContext,
    path: string,
  ): Promise<string> {
    const res = await request.get(`${PROXY}${path}`, {
      headers: await authed(request),
    });
    expect(res.status()).toBe(404);
    const id = res.headers()["x-paypal-emulator-log-id"] ?? "";
    expect(id).toMatch(/^req-/);
    return id;
  }

  const expander = (page: Page, path: string) =>
    page.getByRole("button", {
      name: new RegExp(`^(Expand|Collapse) request GET ${path}$`),
    });

  test("?log= opens that call with its response, alone or beside another filter", async ({
    page,
    request,
  }) => {
    const path = `/v2/checkout/orders/LOG-1261-${Date.now()}`;
    const id = await recordCall(request, path);

    for (const query of [`log=${id}`, `status=failed&log=${id}`]) {
      await page.goto(`/dashboard/requests?${query}`);
      await expect(expander(page, path), query).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      await expect(
        page.getByText("Response headers", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/RESOURCE_NOT_FOUND/).first()).toBeVisible();
    }
  });

  test("boundary: a ?log= id no row has expands nothing, and the header reads as before", async ({
    page,
  }) => {
    await page.goto("/dashboard/requests?log=req-never-recorded-1261");
    await expect(page.getByText("One recorded call")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /^Collapse request / }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Response headers", { exact: true }),
    ).toHaveCount(0);
  });

  test("boundary: following another ?log= link from the page opens that call instead", async ({
    page,
    request,
  }) => {
    const run = Date.now();
    const first = `/v2/checkout/orders/LOG-1261-A-${run}`;
    const second = `/v2/checkout/orders/LOG-1261-B-${run}`;
    const firstId = await recordCall(request, first);
    const secondId = await recordCall(request, second);
    const filters = page.getByRole("region", { name: "Search and filter" });
    const viewName = `Second call ${run}`;

    // A saved view is a link on the page to another ?log=, so following it
    // is a soft navigation that keeps the list mounted (#187).
    await page.goto(`/dashboard/requests?log=${secondId}`);
    await filters
      .getByLabel("Save these filters as a view", { exact: true })
      .fill(viewName);
    await filters.getByRole("button", { name: "Save view" }).click();
    const view = filters.getByRole("link", { name: viewName });
    await expect(view).toBeVisible();

    await page.goto(`/dashboard/requests?log=${firstId}`);
    await expect(expander(page, first)).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await view.click();
    await waitForSoftNavigation(
      page,
      (url) => url.searchParams.get("log") === secondId,
    );
    await expect(expander(page, second)).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    await filters
      .getByRole("button", { name: `Delete the saved view ${viewName}` })
      .click();
    await expect(view).toHaveCount(0);
  });

  test("a click expands without writing ?log=, and Copy link copies the absolute ?log= URL", async ({
    page,
    context,
    request,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const path = `/v2/checkout/orders/LOG-1261-COPY-${Date.now()}`;
    const id = await recordCall(request, path);
    const listUrl = `/dashboard/requests?q=${encodeURIComponent(path)}`;

    await page.goto(listUrl);
    await expander(page, path).click();
    await expect(expander(page, path)).toHaveAttribute("aria-expanded", "true");
    await expectSameDocumentURL(
      page,
      (url) => !url.searchParams.has("log") && url.searchParams.has("q"),
    );

    const copy = page.getByRole("button", { name: `Copy link to call ${id}` });
    // Reachable from the keyboard, and it announces what happened.
    await focusByTab(page, copy);
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("button", { name: "Copied", exact: true }),
    ).toBeVisible();
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toBe(
      new URL(`/dashboard/requests?log=${encodeURIComponent(id)}`, page.url())
        .href,
    );

    await page.goto(clip);
    await expect(expander(page, path)).toHaveAttribute("aria-expanded", "true");
  });
});

test.describe("Edit and resend", () => {
  test("an edited replay is sent through the proxy and recorded as a new request", async ({
    page,
    request,
  }) => {
    // A real recorded POST to edit. The replay changes the amount, so the new
    // row is identifiable by its body alone.
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "51.00",
    });
    expect(id).toBeTruthy();

    await page.goto("/dashboard/requests");
    const original = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders" })
      .first();
    await original.getByRole("button", { name: /Expand request POST/ }).click();

    await page.getByRole("button", { name: "Replay", exact: true }).click();
    const editor = page.getByRole("region", { name: "Replay request" });

    // The recorded Authorization never reaches the editor: the log holds a
    // mask, and the action mints a real token for the replay.
    await expect(editor.getByLabel("Replay headers")).not.toHaveValue(
      /authorization/i,
    );
    await expect(editor.getByLabel("Replay path")).toHaveValue(
      "/v2/checkout/orders",
    );

    await editor.getByLabel("Replay body").fill(
      JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "52.52" } }],
      }),
    );
    await editor.getByRole("button", { name: "Send replay" }).click();

    // The emulator answered the edited request, and the answer is shown here.
    await expect(editor.getByText("201", { exact: true })).toBeVisible();
    await expect(editor.getByText(/"status": "CREATED"/)).toBeVisible();

    // …and the replay itself was recorded: the newest POST row carries the
    // EDITED body, not the original amount. (The response body echoes the
    // amount too, hence the request-body pane specifically.)
    await page.reload();
    const replayed = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders" })
      .first();
    await replayed.getByRole("button", { name: /Expand request POST/ }).click();
    const requestPane = page
      .locator("section", { hasText: "Request body" })
      .locator("pre");
    await expect(requestPane).toContainText('"value": "52.52"');
  });

  test("the token exchange is not replayable", async ({ page, request }) => {
    await request.post(`${PROXY}/v1/oauth2/token?e2e-replay=1`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: { grant_type: "client_credentials" },
    });

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v1/oauth2/token?e2e-replay=1" })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();

    // Its credential is a Basic pair PayPal Emulator never stored, so there is nothing
    // to replay it with — said on the row rather than failing on send.
    await expect(page.getByText("Not replayable")).toBeVisible();
  });
});

test.describe("Recorded request as code", () => {
  test("a recorded call is written as an SDK call, and the token exchange says why it is not", async ({
    page,
    request,
  }) => {
    await createOrder(request, { base: PROXY, amount: "53.53" });

    await page.goto("/dashboard/requests");
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders" })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await page.getByRole("button", { name: "Show code", exact: true }).click();

    const sdk = page.getByRole("tabpanel", { name: "TypeScript SDK" });
    await expect(sdk).toContainText("OrdersController.createOrder");
    await expect(sdk).toContainText('value: "53.53"');
    // The recorded Authorization is a mask, and no mask or token is copied
    // into code a developer pastes.
    await expect(sdk).not.toContainText("Bearer");

    await request.post(`${PROXY}/v1/oauth2/token?e2e-code=1`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: { grant_type: "client_credentials" },
    });
    await page.reload();
    const token = page
      .locator("tbody tr")
      .filter({ hasText: "/v1/oauth2/token?e2e-code=1" })
      .first();
    await token.getByRole("button", { name: /Expand request POST/ }).click();
    await page.getByRole("button", { name: "Show code", exact: true }).click();
    await expect(
      page.getByRole("tabpanel", { name: "TypeScript SDK" }),
    ).toContainText("requests and renews its own access token");
  });
});

test.describe("Exports", () => {
  test("Export HAR downloads a HAR 1.2 file that parses, with no credentials", async ({
    page,
    request,
  }) => {
    const token = await mintToken(request);
    const { id } = await createOrder(request, {
      base: PROXY,
      amount: "53.00",
    });

    await page.goto("/dashboard/requests");
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export HAR" }).click();
    const download = await downloading;

    expect(download.suggestedFilename()).toMatch(
      /^paypal-emulator-requests-[\d-]+T[\d-]+Z\.har$/,
    );
    const saved = readFileSync(await download.path(), "utf8");
    const har = JSON.parse(saved) as {
      log: {
        version: string;
        creator: { name: string };
        entries: Array<{
          request: {
            method: string;
            url: string;
            postData?: { text: string };
          };
          response: { status: number };
          timings: { send: number; wait: number; receive: number };
          time: number;
        }>;
      };
    };

    expect(har.log.version).toBe("1.2");
    expect(har.log.creator.name).toBe("PayPal Emulator");
    // The order created above, found by its own amount: other specs record
    // POSTs to the same path (including a magic-cent 429), so the path alone
    // does not identify an entry.
    const created = har.log.entries.find(
      (e) =>
        e.request.method === "POST" &&
        e.request.url.endsWith("/api/paypal/v2/checkout/orders") &&
        e.request.postData?.text.includes('"53.00"'),
    );
    expect(created).toBeDefined();
    expect(created!.response.status).toBe(201);
    const { send, wait, receive } = created!.timings;
    expect(send + wait + receive).toBe(created!.time);

    // Every URL is absolute (devtools rejects a relative one) and the file
    // carries no credential — not the bearer that created the order above.
    for (const entry of har.log.entries) {
      expect(entry.request.url).toMatch(/^http:\/\/localhost:\d+\/api\/paypal/);
    }
    expect(saved).not.toContain(token);
    expect(saved).toContain(id);
  });

  test("Export Postman downloads a v2.1 collection with the token as a variable", async ({
    page,
    request,
  }) => {
    const token = await mintToken(request);
    await createOrder(request, { base: PROXY, amount: "54.00" });

    await page.goto("/dashboard/requests");
    // One row ticked exports that row alone — the toolbar says which.
    await page
      .getByRole("checkbox", { name: /Select request POST/ })
      .first()
      .check();
    await expect(page.getByText("Export 1 selected")).toBeVisible();

    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export Postman" }).click();
    const download = await downloading;

    expect(download.suggestedFilename()).toMatch(
      /^paypal-emulator-requests-[\d-]+T[\d-]+Z\.postman_collection\.json$/,
    );
    const saved = readFileSync(await download.path(), "utf8");
    const collection = JSON.parse(saved) as {
      info: { schema: string };
      item: Array<{
        request: { header: Array<{ key: string; value: string }> };
      }>;
      variable: Array<{ key: string; value: string }>;
    };

    expect(collection.info.schema).toContain("v2.1.0/collection.json");
    expect(collection.item).toHaveLength(1);
    expect(at(collection.item, 0).request.header).toContainEqual({
      key: "authorization",
      value: "Bearer {{PAYPAL_ACCESS_TOKEN}}",
    });
    // The variables ship EMPTY: the collection is runnable once the developer
    // supplies their own credentials, and never before.
    for (const key of [
      "PAYPAL_ACCESS_TOKEN",
      "PAYPAL_CLIENT_ID",
      "PAYPAL_CLIENT_SECRET",
    ]) {
      expect(collection.variable.find((v) => v.key === key)?.value).toBe("");
    }
    expect(saved).not.toContain(token);
  });
});

test.describe("The API Requests badge", () => {
  /** The rail's requests count, read where the rail reads it. */
  async function unseenRequests(request: APIRequestContext): Promise<number> {
    const res = await request.get("/api/paypal-emulator/activity");
    expect(res.status()).toBe(200);
    const feed = (await res.json()) as { unseenRequests: number };
    return feed.unseenRequests;
  }

  test("counts a recorded exchange, and the page's mark clears it", async ({
    request,
    baseURL,
  }) => {
    const before = await unseenRequests(request);

    // One call through the proxy is one recorded row, and the badge is the
    // only way a developer on another page learns it happened.
    const token = await request.post(`${PROXY}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: { grant_type: "client_credentials" },
    });
    expect(token.status()).toBe(200);
    await expect
      .poll(async () => unseenRequests(request), { timeout: 10_000 })
      .toBeGreaterThan(before);

    // Opening the page marks it seen; this is the request that page makes.
    const seen = await request.post("/api/paypal-emulator/requests/seen", {
      headers: { origin: baseURL as string },
    });
    expect(seen.status()).toBe(200);
    expect(await seen.json()).toEqual({ ok: true });
    expect(await unseenRequests(request)).toBe(0);
  });

  test("refuses a mark from a page the developer merely visited", async ({
    request,
  }) => {
    await request.post(`${PROXY}/v1/oauth2/token`, {
      headers: { Authorization: `Basic ${BASIC}` },
      form: { grant_type: "client_credentials" },
    });
    const before = await unseenRequests(request);
    expect(before).toBeGreaterThan(0);

    const res = await request.post("/api/paypal-emulator/requests/seen", {
      headers: { origin: "http://drive-by.example.com" },
    });
    expect(res.status()).toBe(403);
    const refusal = (await res.json()) as { name: string };
    expect(refusal.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
    // A 403 that still cleared the badge would be the bug, not the status.
    expect(await unseenRequests(request)).toBe(before);
  });
});
