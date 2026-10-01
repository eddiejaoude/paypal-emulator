import { createHash, createHmac } from "node:crypto";
import { type APIRequestContext } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { SINK_PORT, SINK_URL } from "./support/ports";
import { at } from "@/tests/support/at";

/**
 * The enabled half of the webhook drawer's retry (#73 §2.7.1), the simulator's
 * delivery path, and the forward-target health verdict — all three claims
 * about what reaches the developer's app, so all three are asserted at the
 * far end.
 *
 * Existing specs prove Retry is DISABLED on a blocked delivery. What was
 * never proven is the opposite: that clicking it on a forwardable delivery
 * sends the payload once — not zero times (a dead button), and not twice (a
 * double-fire the developer's handler would have to be idempotent about).
 *
 * Runs on the forwarding server (project "forward").
 *
 * @action sandboxFireMockWebhook
 * @action getWebhookEventDetail
 */

const ROUTE = "/api/webhooks/paypal";
const SIGNING_KEY = "paypal-studio-offline-signing-key";

/** Studio's documented offline scheme, reimplemented the way a user would. */
function sign(
  transmissionId: string,
  transmissionTime: string,
  rawBody: string,
): string {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${transmissionId}|${transmissionTime}|${bodyHash}`)
    .digest("hex");
}

interface SinkDelivery {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The sink's whole inbox — never reset, so specs filter for their own. */
async function inbox(request: APIRequestContext): Promise<SinkDelivery[]> {
  const res = await request.get(`${SINK_URL}/_received`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as SinkDelivery[];
}

async function deliveriesFor(
  request: APIRequestContext,
  transmissionId: string,
): Promise<SinkDelivery[]> {
  return (await inbox(request)).filter(
    (d) => d.headers["paypal-transmission-id"] === transmissionId,
  );
}

// Offline Studio seeds its sample dataset on the first dashboard render, and
// that seed RESETS the event store — so touch the dashboard before storing
// anything of our own.
test.beforeAll(async ({ request }) => {
  const res = await request.get("/dashboard");
  expect(res.ok()).toBe(true);
});

test.describe("Retry forward", () => {
  test("forwards the stored delivery exactly once per click", async ({
    page,
    request,
  }) => {
    const id = `WH-RESEND-${Date.now()}`;
    const body = {
      id,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: {
        id: `CAP-${id}`,
        status: "COMPLETED",
        amount: { value: "12.00", currency_code: "USD" },
      },
    };
    const raw = JSON.stringify(body);
    const time = new Date().toISOString();
    const res = await request.post(ROUTE, {
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": id,
        "paypal-transmission-time": time,
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-transmission-sig": sign(id, time, raw),
      },
      data: raw,
    });
    expect(res.status()).toBe(200);

    // The delivery itself is forwarded on receipt (Studio-signed passes the
    // policy). That is the baseline the retry has to move by exactly one.
    await expect
      .poll(async () => (await deliveriesFor(request, id)).length, {
        timeout: 10_000,
      })
      .toBe(1);

    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const retry = dialog.getByRole("button", { name: /Retry forward/ });
    await expect(retry).toBeEnabled();
    await retry.click();

    // The button reports the app's answer, not an optimistic label.
    await expect(
      dialog.getByRole("button", { name: "Forwarded!" }),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(async () => (await deliveriesFor(request, id)).length, {
        timeout: 10_000,
      })
      .toBe(2);

    // ...and it stays at two: a retry that fired again on re-render, or a
    // queued duplicate, would show up here.
    await page.waitForTimeout(2_000);
    const settled = await deliveriesFor(request, id);
    expect(settled).toHaveLength(2);
    // The re-forward is the SAME payload, byte for byte — a re-serialised
    // body would break the developer's signature check.
    expect(at(settled, 1).body).toBe(at(settled, 0).body);
  });
});

test.describe("Webhook simulator", () => {
  test("Send mock event delivers to the configured forward URL", async ({
    page,
    request,
  }) => {
    const EVENT = "CUSTOMER.DISPUTE.UPDATED";
    const countFor = async () =>
      (await inbox(request)).filter((d) => d.body.includes(EVENT)).length;
    const before = await countFor();

    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page.getByLabel("Event type").selectOption(EVENT);
    await page.getByRole("button", { name: "Send mock event" }).click();

    // The response viewer reports the app's answer, and the sink confirms it.
    await expect(page.getByText("Delivered to forward URL.")).toBeVisible({
      timeout: 15_000,
    });
    await expect.poll(countFor, { timeout: 10_000 }).toBe(before + 1);
  });
});

/**
 * Unhappy delivery (#40). PayPal is at-least-once and unordered, so a handler
 * has to survive a duplicate and a reordering — and until now nothing in
 * Studio could produce either, which made "my handler is idempotent" an
 * untested claim.
 *
 * Asserted at the SINK, because the whole point is what the developer's app
 * receives; the Webhooks feed is then checked for the attempts, because that
 * is where the developer looks afterwards.
 *
 * This spec, not webhooks.spec.ts: the chromium project's Studio runs with no
 * STUDIO_FORWARD_URL, so there is nowhere for a delivery to go — the
 * simulator refuses before it starts. Only the "forward" server has a target.
 */
test.describe("Unhappy delivery", () => {
  interface Delivered {
    event_type: string;
    id: string;
  }

  /**
   * Every webhook body the sink holds, parsed. Guarded, because the sink's
   * inbox is shared and never reset: a forward-target health probe and other
   * specs leave rows whose body is not a webhook envelope, and an unguarded
   * `JSON.parse` on those would throw here rather than in the code under
   * test.
   */
  async function delivered(request: APIRequestContext): Promise<Delivered[]> {
    const bodies: Delivered[] = [];
    for (const row of await inbox(request)) {
      try {
        const parsed = JSON.parse(row.body) as Partial<Delivered>;
        if (
          typeof parsed.event_type === "string" &&
          typeof parsed.id === "string"
        ) {
          bodies.push({ event_type: parsed.event_type, id: parsed.id });
        }
      } catch {
        // Not a webhook envelope — another spec's row. Skip it.
      }
    }
    return bodies;
  }

  /** Just the deliveries of one event type, oldest first. */
  async function bodiesFor(
    request: APIRequestContext,
    eventType: string,
  ): Promise<Delivered[]> {
    return (await delivered(request)).filter((b) => b.event_type === eventType);
  }

  test("duplicate mode delivers the same event id twice and records both attempts", async ({
    page,
    request,
  }) => {
    const EVENT = "PAYMENT.CAPTURE.REFUNDED";
    const before = (await bodiesFor(request, EVENT)).length;

    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page.getByLabel("Event type").selectOption(EVENT);
    await page.getByLabel("Delivery").selectOption("duplicate");
    await page.getByRole("button", { name: "Send mock event" }).click();

    await expect(
      page.getByText(/Delivered to forward URL 2 times/),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(async () => (await bodiesFor(request, EVENT)).length, {
        timeout: 10_000,
      })
      .toBe(before + 2);

    // The SAME id twice — that is what makes it a duplicate rather than two
    // events, and what a handler's de-duplication has to key on.
    const pair = (await bodiesFor(request, EVENT)).slice(-2);
    expect(at(pair, 0).id).toBe(at(pair, 1).id);

    // And the feed shows ONE event carrying two attempts, not two events.
    await page.goto(
      `/dashboard/webhooks?event=${encodeURIComponent(at(pair, 0).id)}`,
    );
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Delivery attempts (2)")).toBeVisible();
  });

  test("out-of-order mode delivers the second event first", async ({
    page,
    request,
  }) => {
    const FIRST = "PAYMENT.CAPTURE.PENDING";
    const SECOND = "PAYMENT.CAPTURE.COMPLETED";
    // Count each type independently — the sink is shared, so anchoring on the
    // raw inbox length would trip over an unrelated row.
    const beforeFirst = (await bodiesFor(request, FIRST)).length;
    const beforeSecond = (await bodiesFor(request, SECOND)).length;

    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page.getByLabel("Event type").selectOption(FIRST);
    await page.getByLabel("Delivery").selectOption("out-of-order");
    await page.getByLabel("Second event").selectOption(SECOND);
    await page.getByRole("button", { name: "Send mock event" }).click();

    await expect(page.getByText(/in REVERSE order/)).toBeVisible({
      timeout: 15_000,
    });

    // Both events arrive — one of each type.
    await expect
      .poll(async () => (await bodiesFor(request, FIRST)).length, {
        timeout: 10_000,
      })
      .toBe(beforeFirst + 1);
    await expect(await bodiesFor(request, SECOND)).toHaveLength(
      beforeSecond + 1,
    );

    // ...and the SECOND event was delivered FIRST: among the two this run
    // added, the reverse-order one leads. Tests run sequentially (workers: 1),
    // so nothing else delivered these types in between.
    const mine = (await delivered(request)).filter(
      (b) => b.event_type === FIRST || b.event_type === SECOND,
    );
    expect(mine.slice(-2).map((b) => b.event_type)).toEqual([SECOND, FIRST]);
  });
});

/**
 * Fault tests (#359): the deliveries Studio gets wrong on purpose. Asserted at
 * the sink for the same reason as the unhappy modes above, then in the feed,
 * where every one must read as Studio's own test traffic.
 */
test.describe("Fault tests", () => {
  // These tests run axe, and the drawer's rows fade in (#549): audited
  // mid-fade, a half-transparent attempt row reads as failing contrast.
  // Reduced motion makes every entry transition a no-op, the setting the
  // a11y project audits under for the same reason.
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
  });

  test("tampered body reaches the handler labeled, fails verification, and is reported", async ({
    page,
    request,
  }) => {
    const tampered = async () =>
      (await inbox(request)).filter(
        (d) => d.headers["x-studio-test-case"] === "tampered-body",
      );
    const before = (await tampered()).length;

    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page
      .getByLabel("Event type")
      .selectOption("PAYMENT.CAPTURE.COMPLETED");
    // The deadline select exists only for a receiver timeout, so the fault
    // test group and that select are audited together, before switching.
    await page.getByLabel("Delivery").selectOption("receiver-timeout");
    await expect(page.getByLabel("Stop waiting after")).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/sandbox?tab=webhooks with a receiver timeout fault test chosen",
    );
    await page.getByLabel("Delivery").selectOption("tampered-body");
    await page.getByRole("button", { name: "Send mock event" }).click();

    // The sink answers 200 to everything, so it is the handler that accepted
    // a forged payload, and the console has to call that the failure.
    await expect(
      page
        .getByText(/accepted a delivery whose signature does not verify/)
        .first(),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(async () => (await tampered()).length, { timeout: 10_000 })
      .toBe(before + 1);
    const sent = (await tampered()).at(-1);
    expect(sent?.headers["x-studio-signature-verification"]).toBe("failed");
    expect(sent?.headers["x-studio-mock"]).toBe("1");

    const envelope: unknown = JSON.parse(sent?.body ?? "{}");
    const id =
      envelope !== null &&
      typeof envelope === "object" &&
      "id" in envelope &&
      typeof envelope.id === "string"
        ? envelope.id
        : "";
    expect(id).not.toBe("");
    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("fault-case")).toContainText(
      "Studio-generated test: tampered body",
    );
    await expect(dialog.getByTestId("forward-rejection")).toContainText(
      "Sent despite failing verification",
    );
    // The footer agrees with the panel: this test WAS sent, once.
    await expect(dialog).toContainText(
      "Retry is disabled: this test was sent once",
    );
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with a tampered body fault test's drawer open",
      // #574 tracks the drawer's zinc-500 resource labels and retries
      // caption (3.7 to 4.0:1). Carved out until it lands, so this audit
      // still fails on anything the fault panel or the footer gets wrong.
      '[role="dialog"] .bg-zinc-950\\/60 > p.text-zinc-500, [role="dialog"] p.mt-1.text-zinc-500',
    );
  });

  test("dropped records the event and sends nothing", async ({
    page,
    request,
  }) => {
    const EVENT = "PAYMENT.CAPTURE.DENIED";
    const countFor = async () =>
      (await inbox(request)).filter((d) => d.body.includes(EVENT)).length;
    const before = await countFor();

    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page.getByLabel("Event type").selectOption(EVENT);
    await page.getByLabel("Delivery").selectOption("dropped");
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(
      page.getByText(/no HTTP delivery was attempted/).first(),
    ).toBeVisible({ timeout: 15_000 });

    // The action returns after its delivery step, so anything it sent has
    // already landed by now.
    expect(await countFor()).toBe(before);

    await page.goto("/dashboard/webhooks");
    await expect(page.getByText("test: dropped").first()).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with fault test chips in the feed",
    );
    await page.getByText("test: dropped").first().click();
    await expect(
      page.getByRole("dialog").getByTestId("fault-case"),
    ).toContainText("Studio-generated test: dropped");
  });
});

test.describe("/api/health/forward-target", () => {
  test("reports the configured target as reachable, with no bypass", async ({
    request,
  }) => {
    const res = await request.get("/api/health/forward-target");
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      url: `${SINK_URL}/hook`,
      // Host only — the nav renders this, and the path is not the nav's
      // business.
      host: `127.0.0.1:${SINK_PORT}`,
      reachable: true,
      // This server runs fail-closed; the bypass chip must stay off.
      unverifiedBypass: false,
    });
  });
});
