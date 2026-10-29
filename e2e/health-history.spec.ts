import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SINK_URL } from "./support/ports";
import { authed, PROXY } from "./support/api";
import { waitForSoftNavigation } from "./support/navigation";
import {
  expectNoSeriousA11yViolations,
  expectNoViolationsOfRule,
} from "./support/axe";

/**
 * The Health page's behavior history (#353), end to end: calls through the
 * real recording proxy and a delivery to a real handler, counted, shown, and
 * linked to the rows behind each count.
 *
 * Rides the "forward" server because the handler half needs somewhere to
 * deliver: the sink there answers whatever a test scripts for one event id,
 * which is how a handler answering 500 is produced without a real app.
 *
 * The server is shared with the other forwarding specs, so nothing here
 * asserts a total. Each case follows its own calls or its own delivery
 * through the link its count carries.
 */

const SIGNING_KEY = "paypal-emulator-offline-signing-key";

/** PayPal Emulator's documented offline scheme, reimplemented the way a user would. */
function sign(id: string, time: string, rawBody: string): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${id}|${time}|${bodyHash}`)
    .digest("hex");
}

async function deliverSigned(request: APIRequestContext, eventId: string) {
  const rawBody = JSON.stringify({
    id: eventId,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: {
      id: `CAP-${eventId}`,
      status: "COMPLETED",
      amount: { value: "12.00", currency_code: "USD" },
    },
  });
  const time = new Date().toISOString();
  const res = await request.post("/api/webhooks/paypal", {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": eventId,
      "paypal-transmission-time": time,
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-transmission-sig": sign(eventId, time, rawBody),
    },
    data: rawBody,
  });
  expect(res.ok()).toBe(true);
}

/** The behavior section, on the shortest window. */
async function openHistory(page: Page) {
  await page.goto("/dashboard/health?window=1h");
  const section = page.getByTestId("health-history");
  await expect(
    section.getByRole("heading", { name: "Integration behavior" }),
  ).toBeVisible();
  return section;
}

test.beforeAll(async ({ request }) => {
  // The offline seed runs on the first dashboard render and resets the
  // event store; let it run before anything here is delivered.
  expect((await request.get("/dashboard")).ok()).toBe(true);
});

test("a run of failing calls moves the API count and links to those calls", async ({
  page,
  request,
}) => {
  const headers = await authed(request);
  const run = `HEALTH-${Date.now()}`;
  for (let i = 0; i < 3; i += 1) {
    const res = await request.get(`${PROXY}/v2/checkout/orders/${run}-${i}`, {
      headers,
    });
    expect(res.status()).toBe(404);
  }

  const section = await openHistory(page);
  const api = section.getByRole("region", {
    name: "PayPal API calls through the proxy",
  });
  const notFound = api.getByRole("link", { name: /^Not found: \d+ calls$/ });
  await expect(notFound.first()).toBeVisible();
  // The populated section is a state the route audit never sees: it walks
  // /dashboard/health on a server with no history, so every card is empty.
  await expectNoSeriousA11yViolations(
    page,
    "/dashboard/health?window=1h with counts",
  );
  await notFound.first().click();

  await waitForSoftNavigation(
    page,
    /\/dashboard\/requests\?health=api%3Anot-found/,
  );
  await expect(
    page.getByText("Calls behind one health count", { exact: true }),
  ).toBeVisible();
  for (let i = 0; i < 3; i += 1) {
    await expect(page.getByText(`${run}-${i}`).first()).toBeVisible();
  }
  // The link is a soft navigation: the route's title lands a moment after
  // the rows paint. The audit helper waits for that title itself
  // (e2e/support/axe.ts, #508).
  const requestsUrl = "/dashboard/requests?health=api:not-found";
  await expectNoSeriousA11yViolations(page, requestsUrl);
  // The expander column was an empty <th> (#640): a minor finding, which
  // the severity-gated audit above only logs.
  await expectNoViolationsOfRule(page, requestsUrl, "empty-table-header");

  // The count composes with the page's own filters (#354): a search inside
  // it keeps the count and its window, and narrows the list to both.
  const filters = page.getByRole("region", { name: "Search and filter" });
  await filters.getByLabel("Search", { exact: true }).fill(`${run}-1`);
  await filters.getByLabel("Search", { exact: true }).press("Enter");
  await waitForSoftNavigation(
    page,
    /[?&]q=.+&health=api%3Anot-found&from=.+&to=/,
  );
  await expect(
    page.getByText("Calls behind one health count", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Remove the health filter" }),
  ).toBeVisible();
  await expect(page.getByText(`${run}-1`).first()).toBeVisible();
  await expect(page.getByText(`${run}-0`)).toHaveCount(0);
});

test("a handler answering 500 counts against the handler, not the API", async ({
  page,
  request,
}) => {
  const eventId = `WH-MOCK-health-${Date.now()}`;
  const script = await request.post(`${SINK_URL}/_answer`, {
    data: { eventId, answers: [500] },
  });
  expect(script.ok()).toBe(true);

  const apiBefore = await (
    await openHistory(page)
  )
    .getByRole("region", { name: "PayPal API calls through the proxy" })
    .innerText();

  await deliverSigned(request, eventId);
  // The loopback forward is queued rather than awaited, so the sink's answer
  // lands on the row a moment after the delivery returns.
  await expect
    .poll(async () => {
      const res = await request.get(`${SINK_URL}/_received`);
      const inbox = (await res.json()) as { body: string }[];
      return inbox.filter((d) => d.body.includes(eventId)).length;
    })
    .toBe(1);

  await expect(async () => {
    const section = await openHistory(page);
    // Nothing about the API calls moved: a handler's answer is not one.
    expect(
      await section
        .getByRole("region", { name: "PayPal API calls through the proxy" })
        .innerText(),
    ).toBe(apiBefore);
    await section
      .getByRole("region", { name: "Your webhook handler" })
      .getByRole("link", { name: /^5xx: \d+ attempts?$/ })
      .click({ timeout: 1_000 });
    // Bounded inside the retry: an unbounded wait would hold the test's 30s
    // past this loop's 15s, so an attempt whose URL never moved could not
    // fail and be retried. The skeleton wait only starts once it has moved.
    await waitForSoftNavigation(
      page,
      /\/dashboard\/webhooks\?health=handler%3A5xx/,
      { timeout: 5_000 },
    );
    await expect(
      page.getByRole("row", { name: new RegExp(eventId) }).first(),
    ).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });

  await expect(
    page.getByText("Forward attempts your handler answered 5xx", {
      exact: true,
    }),
  ).toBeVisible();
  const webhooksUrl = "/dashboard/webhooks?health=handler:5xx";
  await expectNoSeriousA11yViolations(page, webhooksUrl);
  // The chevron column was an empty <th> (#640), as on requests above.
  await expectNoViolationsOfRule(page, webhooksUrl, "empty-table-header");

  // Retry the forward: the sink's script has run out, so it answers 200.
  // The 5xx attempt stays in the history, and the delivery now counts as
  // accepted, which keeps this shared server's "100% handler acceptance"
  // true for webhook-forward-policy.spec.ts, which reads it later.
  const retry = await request.put("/api/webhooks/paypal", {
    data: { eventId },
  });
  expect(retry.ok()).toBe(true);
});

test("the window selector is keyboard reachable and says which window is shown", async ({
  page,
}) => {
  const section = await openHistory(page);
  const selector = section.getByRole("navigation", { name: "Time window" });
  await expect(
    selector.getByRole("link", { name: "Last hour" }),
  ).toHaveAttribute("aria-current", "page");
  const day = selector.getByRole("link", { name: "Last 24 hours" });
  await day.focus();
  await page.keyboard.press("Enter");
  await waitForSoftNavigation(page, /window=24h/);
  await expect(
    page
      .getByRole("navigation", { name: "Time window" })
      .getByRole("link", { name: "Last 24 hours" }),
  ).toHaveAttribute("aria-current", "page");
});
