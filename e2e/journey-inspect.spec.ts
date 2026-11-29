import type { APIRequestContext, Locator } from "@playwright/test";
import { readFileSync } from "node:fs";
import { test, expect } from "./support/coverage-fixture";
import {
  PROXY,
  approveOrder,
  approvedSubscription,
  authed,
  createOrder,
  createSubscription,
  type CreatedResource,
} from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { waitForSoftNavigation } from "./support/navigation";
import { SAMPLE_EVENTS, SAMPLE_PLANS } from "@/lib/sample-ids";
import type { SearchItem } from "@/app/api/paypal-emulator/search/route";

/**
 * The journey inspector, end to end (#356, #447, #448).
 *
 * The other half of e2e/journey-recording.spec.ts. That spec proves a
 * recording session: PayPal Emulator was listening, and the six-step checkout guide
 * checks itself off as the evidence arrives. This one proves the read-only
 * inspector, which is the case #356 exists for: a developer is already
 * looking at one failing request, one payment or one delivery, presses
 * Inspect, and gets the whole story of the id that row was showing, built on
 * demand from records no session ever claimed.
 *
 * Every assertion is about evidence PayPal Emulator recorded through its proxy. The
 * calls below go through /api/paypal rather than /api/mock deliberately: the
 * emulator route records nothing (app/docs/api-proxy/page.mdx), so a call
 * that skips the proxy cannot appear in any journey, and a spec that used the
 * emulator directly would be asserting over an empty page.
 *
 * Two claims here are absences, and they are the ones worth the most:
 *
 *   A seed nothing recorded is a 404, not a journey with empty regions. The
 *   store returns null and the route calls notFound(), because an empty story
 *   is a claim about a resource PayPal Emulator has never seen.
 *
 *   A non-checkout root carries NO checkout guide. The six steps are #444's
 *   guide to one checkout, and not one of them is a claim about a
 *   subscription, an invoice, a payout, a dispute or a single delivery. A
 *   checklist drawn over one of those would be six waiting steps that were
 *   never due.
 *
 * The surface under test is the page at /dashboard/journeys/[id], which is
 * not a route handler and so is not tagged below. The two handlers this spec
 * really drives are.
 *
 * @route /api/paypal/[...path]
 * @route /api/paypal-emulator/search
 *
 * The export panel at the foot of the page drives one Server Action: the
 * debugging session export (#360), previewed and then saved as a zip.
 *
 * @action exportDebugSession
 */

/** Capture an order through the proxy, and the capture id it minted. */
async function captureThroughProxy(
  request: APIRequestContext,
  orderId: string,
): Promise<string> {
  const res = await request.post(
    `${PROXY}/v2/checkout/orders/${orderId}/capture`,
    { headers: await authed(request) },
  );
  expect(res.status()).toBe(201);
  const body = (await res.json()) as {
    purchase_units?: { payments?: { captures?: { id: string }[] } }[];
  };
  const captureId = body.purchase_units?.[0]?.payments?.captures?.[0]?.id;
  expect(captureId, "the capture response names its capture id").toBeTruthy();
  return captureId ?? "";
}

/** One whole checkout through the proxy: create, buyer approval, capture. */
async function recordedCheckout(
  request: APIRequestContext,
  amount: string,
): Promise<{ orderId: string; captureId: string }> {
  const { id } = await createOrder(request, { base: PROXY, amount });
  await approveOrder(request, id);
  return { orderId: id, captureId: await captureThroughProxy(request, id) };
}

/**
 * The transmission id of the stored delivery whose payload names `resourceId`,
 * of `eventType` when one is given.
 *
 * Read from PayPal Emulator's own search index, which carries the event type
 * as each event row's label, `${resourceId} · ${status}` as its sub-label and
 * the `?event=` deep link as its href. Polled rather than slept on: the
 * emulator signs and delivers its events asynchronously, so the observable
 * condition is the delivery being stored, never a duration.
 */
async function deliveryNaming(
  request: APIRequestContext,
  resourceId: string,
  eventType?: string,
): Promise<string> {
  let eventId = "";
  await expect(async () => {
    const res = await request.get("/api/paypal-emulator/search");
    expect(res.status()).toBe(200);
    const items = (await res.json()) as SearchItem[];
    const hit = items.find(
      (item) =>
        item.type === "event" &&
        item.sub.startsWith(resourceId) &&
        (eventType === undefined || item.label === eventType),
    );
    expect(
      hit,
      `a stored ${eventType ?? "delivery"} names ${resourceId}`,
    ).toBeTruthy();
    eventId = hit?.id ?? "";
  }).toPass({ timeout: 20_000 });
  return eventId;
}

/**
 * One row of the selected event's evidence table, addressed by its field
 * name: the name is the term and the recorded value the definition beside
 * it, read as a pair so a field that lost its value cannot pass on the label
 * alone.
 */
function evidenceValue(panel: Locator, field: string): Locator {
  return panel
    .getByRole("term")
    .filter({ hasText: new RegExp(`^${field}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

test.describe("Inspecting a journey from a recorded id", () => {
  test("a capture id seeds the whole checkout, create order included", async ({
    page,
    request,
  }) => {
    const { orderId, captureId } = await recordedCheckout(request, "57.00");

    // Seeded by the CAPTURE, which only the capture call and its response
    // ever named. The create order call names the order and not this id, so
    // a journey that stopped at the calls naming the seed could not hold it.
    await page.goto(`/dashboard/journeys/${captureId}`);

    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Checkout for 57.00 USD, captured",
      }),
    ).toBeVisible();

    // The create that minted the order, reached from a seed that named only
    // the capture: the widening in journeyEvidenceForResource, observable.
    await expect(
      page.getByRole("button", {
        name: /^Create order, POST \/v2\/checkout\/orders, via PayPal Emulator/,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: /^Capture order, POST \/\.\.\.\/capture, via PayPal Emulator/,
      }),
    ).toBeVisible();
    await expect(page.getByText(orderId).first()).toBeVisible();

    // An order root keeps the checkout guide, because every one of its six
    // steps is a claim about this checkout.
    await expect(
      page.getByRole("list", { name: "Checkout guide" }),
    ).toBeVisible();

    // And it claims no source: no session was open, so nothing here may read
    // as the developer's own recorded history.
    await expect(
      page.getByText("Reconstructed from recorded evidence").first(),
    ).toBeVisible();
  });

  test("a subscription root keeps its trace and drops the checkout guide", async ({
    page,
    request,
  }) => {
    const { id: subscriptionId } = await createSubscription(request, {
      base: PROXY,
    });

    await page.goto(`/dashboard/journeys/${subscriptionId}`);

    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Subscription ${subscriptionId}`,
      }),
    ).toBeVisible();

    // The trace holds the recorded call. Named by the facts eventLabel()
    // prints: what the call was, that it crossed PayPal Emulator, and its request line.
    await expect(
      page.getByRole("button", {
        name: /^POST subscriptions, POST \/v1\/billing\/subscriptions, via PayPal Emulator/,
      }),
    ).toBeVisible();

    // The resource map names the subscription itself, from the id
    // api_log_resources recorded against that call.
    await expect(
      page.getByRole("button", {
        name: new RegExp(`Subscription ${subscriptionId}`),
      }),
    ).toBeVisible();

    // No checkout guide, no count off it, and no outcome word: none of the
    // six steps is a claim about a subscription, so the page says what it is
    // instead of drawing six steps that were never due.
    await expect(
      page.getByRole("list", { name: "Checkout guide" }),
    ).toHaveCount(0);
    await expect(page.getByText(/of 6 steps/)).toHaveCount(0);
    await expect(page.getByText("Complete", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/^Incomplete: /)).toHaveCount(0);
    await expect(
      page.getByText(
        "Inspected from recorded evidence. The checkout guide belongs to a recorded checkout, so this journey shows its trace, its resources and its evidence instead.",
      ),
    ).toBeVisible();
  });

  test("a subscription with a recorded call, and the delivery that named it, both show that delivery", async ({
    page,
    request,
  }) => {
    /* #1393. Created through the proxy, so a recorded call names the
       subscription; approved, so the emulator delivers
       BILLING.SUBSCRIPTION.ACTIVATED naming it too. The journey docs promise
       the deliveries that named a subscription beside its calls, and a
       delivery id whose payload named no order as the delivery itself. */
    const subscriptionId = await approvedSubscription(request, {
      base: PROXY,
    });
    /* Asked for by type: the create delivers BILLING.SUBSCRIPTION.CREATED
       as well, and the approval's delivery is the one asserted below. */
    const eventId = await deliveryNaming(
      request,
      subscriptionId,
      "BILLING.SUBSCRIPTION.ACTIVATED",
    );
    /* Cancelled through the proxy too, so a second recorded call names the
       subscription and causes a delivery of its own: the cancel handler
       fires BILLING.SUBSCRIPTION.CANCELLED while the call is in flight,
       which is the same stamp gap as the create's, one call later. */
    const cancelled = await request.post(
      `${PROXY}/v1/billing/subscriptions/${subscriptionId}/cancel`,
      {
        headers: await authed(request),
        data: { reason: "Inspected journey ordering (#1393)" },
      },
    );
    expect(cancelled.status()).toBe(204);
    await deliveryNaming(
      request,
      subscriptionId,
      "BILLING.SUBSCRIPTION.CANCELLED",
    );
    const delivery = {
      name: /^Webhook received and verified, BILLING\.SUBSCRIPTION\.ACTIVATED, /,
    };

    await page.goto(`/dashboard/journeys/${subscriptionId}`);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Subscription ${subscriptionId}`,
      }),
    ).toBeVisible();
    /* In order, not only present: the one place the proxy's createdAt and
       the emulator's receivedAt meet unfrozen. The emulator stamps each
       call's delivery while the call is still in flight, before the proxy
       records the call, so placing a call where it was recorded would draw
       its delivery above it: the create's, and the cancel's after it. */
    const trace = page
      .getByRole("list", { name: "Recorded journey events", exact: true })
      .getByRole("button");
    await expect(trace).toHaveCount(5);
    expect(
      await trace.evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("aria-label") ?? ""),
      ),
    ).toEqual([
      expect.stringMatching(
        /^POST subscriptions, POST \/v1\/billing\/subscriptions, via PayPal Emulator/,
      ),
      expect.stringMatching(
        /^Webhook received and verified, BILLING\.SUBSCRIPTION\.CREATED, /,
      ),
      expect.stringMatching(delivery.name),
      expect.stringMatching(
        new RegExp(
          `^POST cancel, POST /\\.\\.\\./cancel, via PayPal Emulator, path /v1/billing/subscriptions/${subscriptionId}/cancel, `,
        ),
      ),
      expect.stringMatching(
        /^Webhook received and verified, BILLING\.SUBSCRIPTION\.CANCELLED, /,
      ),
    ]);

    /* The cancel row sits where the call went out, so its evidence says
       "Sent at", at the time the row prints, with the round trip read
       forward from it (#1398). The proxy recorded it a round trip later,
       so "Recorded at" here would name a time that is not when it was
       recorded. */
    const cancelRow = page.getByRole("button", { name: /^POST cancel, / });
    const sentAt = /, at (\d+(?:\.\d)? (?:ms|s))$/.exec(
      (await cancelRow.getAttribute("aria-label")) ?? "",
    )?.[1];
    expect(sentAt, "the cancel row names when it is placed").toBeTruthy();
    await cancelRow.click();
    const cancelPanel = page.getByRole("region", { name: "POST cancel" });
    await expect(evidenceValue(cancelPanel, "Sent at")).toHaveText(
      sentAt ?? "",
    );
    await expect(evidenceValue(cancelPanel, "Recorded at")).toHaveCount(0);
    /* A delivery is placed where PayPal Emulator received it, which is
       when it was recorded, so its label is unchanged. */
    await page
      .getByRole("button", {
        name: /^Webhook received and verified, BILLING\.SUBSCRIPTION\.CANCELLED, /,
      })
      .click();
    const deliveryPanel = page.getByRole("region", {
      name: "Webhook received and verified",
    });
    await expect(evidenceValue(deliveryPanel, "Recorded at")).toBeVisible();
    await expect(evidenceValue(deliveryPanel, "Sent at")).toHaveCount(0);

    await page.goto(`/dashboard/journeys/${encodeURIComponent(eventId)}`);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Webhook event ${eventId}`,
      }),
    ).toBeVisible();
    await expect(page.getByRole("button", delivery)).toBeVisible();
  });

  test("a seed nothing recorded is a 404 rather than an empty story", async ({
    page,
  }) => {
    // Shaped like a subscription id and never sent through anything: no
    // recorded call, no stored delivery, no recorded request carries it.
    await page.goto("/dashboard/journeys/I-E2ENEVERRECORDED");
    await expect(page.getByText(/does not exist|doesn't exist/i)).toBeVisible();
    // Not the inspector with nothing in it.
    await expect(page.getByText("Integration trace")).toHaveCount(0);
  });

  test("every Inspect journey link a seeded delivery offers opens a journey", async ({
    page,
    request,
  }) => {
    /* #1370. The seed stores deliveries that name orders, captures,
       subscriptions and disputes, and no recorded call names any of them: a
       fresh offline data dir has every one of these links and none of the
       calls. The drawer offers Inspect journey for every id its payload
       named, so each of those ids has to resolve, by request status rather
       than by what a navigation happens to render. */
    const links: { href: string; from: string }[] = [];
    for (const eventId of Object.values(SAMPLE_EVENTS)) {
      await page.goto(
        `/dashboard/webhooks?event=${encodeURIComponent(eventId)}`,
      );
      const drawer = page.getByRole("dialog", { name: /^Webhook event/ });
      await expect(drawer).toContainText(eventId);
      for (const link of await drawer
        .getByRole("link", { name: /^Inspect journey for / })
        .all()) {
        const href = await link.getAttribute("href");
        if (href) links.push({ href, from: eventId });
      }
    }
    // Every seeded delivery names at least its own resource.
    expect(links.length).toBeGreaterThanOrEqual(
      Object.values(SAMPLE_EVENTS).length,
    );

    const answers: string[] = [];
    for (const { href, from } of links) {
      const res = await request.get(href);
      answers.push(`${from} ${href} ${res.status()}`);
    }
    expect(answers).toEqual(
      links.map(({ href, from }) => `${from} ${href} 200`),
    );
  });

  test("Inspect opens the seed's journey from a request row, a payment and a delivery", async ({
    page,
    request,
  }) => {
    const { orderId, captureId } = await recordedCheckout(request, "58.00");
    // Asked for before the first navigation, so the delivery is stored by the
    // time the third entry point is exercised.
    const eventId = await deliveryNaming(request, captureId);

    /* From an expanded API request row. The filter is the same one the
       correlation panel's own link sets, so the row this expands is the
       capture of THIS order rather than whichever capture is newest. */
    await page.goto(`/dashboard/requests?resource=${orderId}`);
    const row = page
      .locator("tbody tr")
      .filter({ hasText: `/v2/checkout/orders/${orderId}/capture` })
      .first();
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await page
      .getByRole("link", { name: `Inspect journey for ${orderId}` })
      .click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/journeys/${orderId}$`),
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Checkout for 58.00 USD, captured",
      }),
    ).toBeVisible();

    /* From the payment. Its Logs tab says which calls named this id (#1223
       moved them there); the journey says what happened, in order. */
    await page.goto(`/dashboard/payments/${orderId}?tab=logs`);
    await page
      .getByRole("link", { name: `Inspect journey for ${orderId}` })
      .click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/journeys/${orderId}$`),
    );
    await expect(
      page.getByRole("button", {
        name: /^Create order, POST \/v2\/checkout\/orders, via PayPal Emulator/,
      }),
    ).toBeVisible();

    /* From the webhook payload drawer. The delivery named the capture, so the
       journey it opens is about the capture, and the capture belongs to this
       checkout: the same story reached from a third id. */
    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(eventId)}`);
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText(captureId);
    await drawer
      .getByRole("link", { name: `Inspect journey for ${captureId}` })
      .click();
    await waitForSoftNavigation(
      page,
      new RegExp(`/dashboard/journeys/${captureId}$`),
    );
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Checkout for 58.00 USD, captured",
      }),
    ).toBeVisible();
  });

  test("two calls sharing a PayPal-Request-Id read as one operation, not two", async ({
    page,
    request,
  }) => {
    /* The pair #283 stored the header for. Sent as a real retry would be:
       the same idempotency key on the same body, so PayPal (and the emulator
       behind the proxy) answers the first request's outcome instead of
       creating a second subscription. Both calls are recorded, and both name
       the one subscription, which is what puts them on one journey. */
    const requestId = `e2e-journey-retry-${Date.now()}`;
    const data = {
      plan_id: SAMPLE_PLANS.proMonthly,
      subscriber: { email_address: "e2e-retry@test.example.com" },
    };
    const first = await request.post(`${PROXY}/v1/billing/subscriptions`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    expect(first.status()).toBe(201);
    /* The emulator answers the create in the shape every create answers,
       which is what CreatedResource describes. */
    const created = (await first.json()) as CreatedResource;
    const subscriptionId = created.id;

    const retry = await request.post(`${PROXY}/v1/billing/subscriptions`, {
      headers: { ...(await authed(request)), "PayPal-Request-Id": requestId },
      data,
    });
    expect(retry.headers()["x-paypal-emulator-idempotent-replay"]).toBe("1");
    const replayed = (await retry.json()) as CreatedResource;
    expect(replayed.id).toBe(subscriptionId);

    await page.goto(`/dashboard/journeys/${subscriptionId}`);

    // Two recorded calls, and the journey says they are one operation and its
    // retry. Without this the same two rows read as two subscriptions.
    // Exact, because the drawer's own sentence starts with the same words:
    // the band on the row is the assertion, not the explanation beside it.
    await expect(
      page.getByText("Attempt 1 of 2 of one idempotent request", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByText("Attempt 2 of 2 of one idempotent request", {
        exact: true,
      }),
    ).toBeVisible();

    // Grouped by the header the caller actually sent, which the row names, so
    // the claim is inspectable rather than inferred from two similar calls.
    await expect(
      page.getByRole("button", {
        name: new RegExp(
          `Attempt 2 of 2 of one idempotent request, PayPal-Request-Id ${requestId}`,
        ),
      }),
    ).toBeVisible();
  });

  test("the inspected render passes the accessibility audit", async ({
    page,
    request,
  }) => {
    /* The one render nothing has audited: a journey with a trace, a resource
       map and evidence, and deliberately no stepper. e2e/a11y.spec.ts covers
       the routes a signed-in developer can reach by clicking, and this one is
       only reachable with a recorded id in the path. */
    const { id: subscriptionId } = await createSubscription(request, {
      base: PROXY,
    });
    await page.goto(`/dashboard/journeys/${subscriptionId}`);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: `Subscription ${subscriptionId}`,
      }),
    ).toBeVisible();

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/journeys/<subscription id>, inspected from records",
    );
  });
});

test.describe("Exporting a debugging session", () => {
  test("previews the exact files, then saves them as one zip", async ({
    page,
    request,
  }) => {
    const { orderId } = await recordedCheckout(request, "61.00");
    await page.goto(`/dashboard/journeys/${orderId}`);
    await expect(
      page.getByRole("heading", { level: 1, name: /Checkout for 61.00 USD/ }),
    ).toBeVisible();

    const panel = page.getByRole("region", {
      name: "Export debugging session",
    });
    await panel
      .getByLabel("Reproduction notes")
      .fill("The capture answered 201 and the order page still says pending.");
    await panel.getByRole("button", { name: "Preview export" }).click();

    // The preview names every file before anything is saved: the index
    // files, and one file per recorded call of this checkout.
    const files = panel.getByRole("list", { name: "Files" });
    await expect(files).toBeVisible();
    for (const name of [
      "README.md",
      "manifest.json",
      "trace.json",
      "notes.md",
    ]) {
      await expect(files.getByText(new RegExp(`^${name} · `))).toBeVisible();
    }
    await expect(
      files.getByText(/^requests\/\d{3}-post-v2-checkout-orders\.json/),
    ).toBeVisible();
    await expect(
      files.getByText(
        /^requests\/\d{3}-post-v2-checkout-orders-.*-capture\.json/,
      ),
    ).toBeVisible();

    // A file's body is built only when its disclosure opens: closed, the
    // capture file has no labeled body in the DOM; opened, it shows the
    // recorded request.
    const captureBody = panel.getByLabel(/-capture\.json$/);
    await expect(captureBody).toHaveCount(0);
    await files
      .getByText(/^requests\/\d{3}-post-v2-checkout-orders-.*-capture\.json/)
      .click();
    await expect(captureBody).toBeVisible();
    await expect(captureBody).toContainText('"kind": "request"');

    // Leaving a record out rebuilds the preview without its file, and the
    // omission is named rather than silent.
    const records = panel.getByRole("group", { name: "Records to include" });
    const create = records.getByRole("checkbox", {
      name: /^POST \/v2\/checkout\/orders 201/,
    });
    await create.uncheck();
    await expect(
      files.getByText(/^requests\/\d{3}-post-v2-checkout-orders\.json/),
    ).toHaveCount(0);
    await expect(
      panel
        .getByRole("list", { name: "Omitted, truncated, or unavailable" })
        .getByText(/Left out of this export by the developer\./),
    ).toBeVisible();
    await create.check();
    await expect(
      files.getByText(/^requests\/\d{3}-post-v2-checkout-orders\.json/),
    ).toBeVisible();

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/journeys/<order id>, debugging session preview",
    );

    const downloadPromise = page.waitForEvent("download");
    await panel.getByRole("button", { name: "Save debugging session" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(
      /^paypal-emulator-session-[\d-]+T[\d-]+Z\.zip$/,
    );
    const zip = readFileSync(await download.path());
    const folder = download.suggestedFilename().replace(/\.zip$/, "");
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.includes(Buffer.from(`${folder}/manifest.json`))).toBe(true);
    expect(zip.includes(Buffer.from(orderId))).toBe(true);
    await expect(panel.getByRole("status")).toHaveText(
      `Saved ${download.suggestedFilename()}.`,
    );
  });
});
