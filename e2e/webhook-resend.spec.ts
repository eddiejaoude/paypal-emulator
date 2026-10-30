import { createHash, createHmac } from "node:crypto";
import { type APIRequestContext, type Request } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import {
  expectNoSeriousA11yViolations,
  expectNoViolationsOfRule,
  fitToViewport,
} from "./support/axe";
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
const SIGNING_KEY = "paypal-emulator-offline-signing-key";

/** PayPal Emulator's documented offline scheme, reimplemented the way a user would. */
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

/** Store a PayPal Emulator-signed capture delivery under `id`, which passes the policy. */
async function storeDelivery(
  request: APIRequestContext,
  id: string,
): Promise<void> {
  const raw = JSON.stringify({
    id,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: {
      id: `CAP-${id}`,
      status: "COMPLETED",
      amount: { value: "12.00", currency_code: "USD" },
    },
  });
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
}

// Offline PayPal Emulator seeds its sample dataset on the first dashboard render, and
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
    await storeDelivery(request, id);

    // The delivery itself is forwarded on receipt (PayPal Emulator-signed passes the
    // policy). That is the baseline the retry has to move by exactly one.
    await expect
      .poll(async () => (await deliveriesFor(request, id)).length, {
        timeout: 10_000,
      })
      .toBe(1);

    // Every retry the page sends, counted at the source: a second PUT is a
    // second forward, whatever the sink has recorded by the time we look.
    const retries: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "PUT" && new URL(req.url()).pathname === ROUTE)
        retries.push(req.url());
    });
    // Installed before the load so the drawer's own timer (the button's
    // return to idle) is the fake one and can be run below without waiting
    // it out for real (#535).
    await page.clock.install();
    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const retry = dialog.getByRole("button", { name: /Retry forward/ });
    await expect(retry).toBeEnabled();

    // The retry makes the page ask for its server tree again twice: the
    // handler's own `router.refresh()` (payload-drawer.tsx), and the header's
    // debounced one when the delivery's stream message lands
    // (components/layout/header/index.tsx). Either render could re-fire the
    // retry. Neither changes the drawer, so the commit is only observable in
    // the feed row's retry count, and only for the render that carries it:
    // React renders pending transitions together, so the two are held until
    // both have been asked for and then land as one commit, which the row
    // shows (#535). `load()` is a server action (a POST), and only the
    // prefetch headers tell a refresh from a prefetch (as in
    // e2e/payment-actions.spec.ts).
    //
    // A held refresh is settled when it finishes OR fails. On `next dev` both
    // finish; on the production build the gate runs, Next's client tears
    // each one down once it has read it, so Chromium reports `requestfailed`
    // (net::ERR_ABORTED, measured on integration/batch-2) after a 200 and
    // `requestfinished` never fires. Either way the request is no longer in
    // flight, which is all the wait below needs.
    const held = new Set<Request>();
    let refreshesSettled = 0;
    let releaseRefreshes = () => {};
    const bothAsked = new Promise<void>((resolve) => {
      releaseRefreshes = resolve;
    });
    const settle = (req: Request) => {
      if (held.has(req)) refreshesSettled += 1;
    };
    page.on("requestfinished", settle);
    page.on("requestfailed", settle);
    await page.route(
      (url) =>
        url.pathname === "/dashboard/webhooks" && url.searchParams.has("_rsc"),
      async (route) => {
        const req = route.request();
        const headers = req.headers();
        if (
          held.size === 2 ||
          req.method() !== "GET" ||
          headers["rsc"] !== "1" ||
          Object.keys(headers).some((h) => h.startsWith("next-router-prefetch"))
        )
          return route.fallback();
        held.add(req);
        if (held.size === 2) releaseRefreshes();
        await bothAsked;
        await route.fallback();
      },
    );
    await retry.click();

    // The button reports the app's answer, not an optimistic label.
    await expect(dialog.getByRole("button", { name: "Forwarded" })).toBeVisible(
      { timeout: 15_000 },
    );

    await expect
      .poll(async () => (await deliveriesFor(request, id)).length, {
        timeout: 10_000,
      })
      .toBe(2);

    // ...and it stays at two: a retry that fired again on re-render, or a
    // queued duplicate, would show up here. The retry re-renders the drawer
    // after it answers: when the re-fetched event lands (two attempts in its
    // timeline), when the two refreshes above commit (a retry count in the
    // feed row, any count, so a re-fire fails on the PUTs below rather than
    // here; and both requests settled, so neither is still in flight when the
    // page closes), and when the button returns to idle 3s later
    // (scheduleResendIdle, payload-drawer.tsx). All three are waited on, the
    // last by jumping the clock past it, before anything is counted (#535).
    await expect(
      dialog.getByRole("heading", { name: "Delivery attempts (2)" }),
    ).toBeVisible();
    // The hold above only lets go once both refreshes are asked for, so a
    // dropped `router.refresh()` fails here by name, not as a missing count.
    await expect
      .poll(() => held.size, {
        message: "the retry's two refreshes, the drawer's and the header's",
      })
      .toBe(2);
    await expect(
      page
        .getByRole("row", {
          name: `Inspect PAYMENT.CAPTURE.COMPLETED event ${id}`,
        })
        .getByRole("cell", { name: /^[1-9]\d*$/ }),
    ).toBeVisible();
    await expect.poll(() => refreshesSettled).toBe(2);
    await page.clock.fastForward(3_000);
    await expect(
      dialog.getByRole("button", { name: "Retry forward" }),
    ).toBeVisible();
    expect(retries).toHaveLength(1);
    const settled = await deliveriesFor(request, id);
    expect(settled).toHaveLength(2);
    // The re-forward is the SAME payload, byte for byte — a re-serialised
    // body would break the developer's signature check.
    expect(at(settled, 1).body).toBe(at(settled, 0).body);
  });

  test("keeps keyboard focus on the button through the forward", async ({
    page,
    request,
  }) => {
    // Enter on Retry forward must leave focus inside the modal, while the
    // forward is in flight and once it answers (#738). The PUT is held until
    // the busy state has been read, so the in-flight focus is asserted, not
    // raced, and a second Enter in that window must send nothing.
    const id = `WH-RESEND-KEYS-${Date.now()}`;
    await storeDelivery(request, id);

    const retries: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "PUT" && new URL(req.url()).pathname === ROUTE)
        retries.push(req.url());
    });
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(
      (url) => url.pathname === ROUTE,
      async (route) => {
        if (route.request().method() === "PUT") await answered;
        await route.fallback();
      },
    );

    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /Retry forward/ }).focus();
    await page.keyboard.press("Enter");

    const busy = dialog.getByRole("button", { name: "Forwarding…" });
    await expect(busy).toBeFocused();
    await expect(busy).toBeDisabled();
    await page.keyboard.press("Enter");
    answer();

    await expect(dialog.getByRole("button", { name: "Forwarded" })).toBeFocused(
      { timeout: 15_000 },
    );
    expect(retries).toHaveLength(1);
    await page.keyboard.press("Tab");
    expect(
      await page.evaluate(
        () => document.activeElement?.closest('[role="dialog"]') != null,
      ),
    ).toBe(true);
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

  test("the drawer shows what the handler answered each attempt (#1220)", async ({
    page,
    request,
  }) => {
    // Its own event type, so this test can pick its delivery out of the
    // sink's shared inbox without racing the one above.
    const EVENT = "CUSTOMER.DISPUTE.RESOLVED";
    const mine = async () =>
      (await inbox(request)).filter((d) => d.body.includes(EVENT));
    const before = new Set(
      (await mine()).map((d) => d.headers["paypal-transmission-id"]),
    );

    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page.getByLabel("Event type").selectOption(EVENT);
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(page.getByText("Delivered to forward URL.")).toBeVisible({
      timeout: 15_000,
    });
    let delivery: SinkDelivery | undefined;
    await expect
      .poll(
        async () => {
          delivery = (await mine()).find(
            (d) => !before.has(d.headers["paypal-transmission-id"]),
          );
          return delivery !== undefined;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    const transmissionId = delivery?.headers["paypal-transmission-id"] ?? "";
    const eventId = (JSON.parse(delivery?.body ?? "{}") as { id: string }).id;

    // The Test Lab names the event only once it has fired, so the handler's
    // failure is scripted for the next delivery of it: the drawer's retry.
    const script = await request.post(`${SINK_URL}/_answer`, {
      data: { eventId, answers: [500] },
    });
    expect(script.ok()).toBe(true);

    await page.goto(
      `/dashboard/webhooks?event=${encodeURIComponent(transmissionId)}`,
    );
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /Retry forward/ }).click();
    await expect(
      dialog.getByRole("heading", { name: "Delivery attempts (2)" }),
    ).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByText("HTTP 500")).toBeVisible();

    // The newest attempt is the last row, and so is its answer.
    const toggles = dialog.getByRole("button", { name: /^Response \(/ });
    await expect(toggles).toHaveCount(2);
    await toggles.last().click();
    await expect(toggles.last()).toHaveAttribute("aria-expanded", "true");
    const answer = dialog.getByTestId("attempt-response").last();
    await expect(
      answer.getByRole("group", { name: "Response headers" }),
    ).toContainText("content-type: application/json");
    await expect(
      answer.getByRole("group", { name: "Response body" }),
    ).toContainText('"received": false');
  });
});

/**
 * Unhappy delivery (#40). PayPal is at-least-once and unordered, so a handler
 * has to survive a duplicate and a reordering — and until now nothing in
 * PayPal Emulator could produce either, which made "my handler is idempotent" an
 * untested claim.
 *
 * Asserted at the SINK, because the whole point is what the developer's app
 * receives; the Webhooks feed is then checked for the attempts, because that
 * is where the developer looks afterwards.
 *
 * This spec, not webhooks.spec.ts: the chromium project's PayPal Emulator runs with no
 * PAYPAL_EMULATOR_FORWARD_URL, so there is nowhere for a delivery to go — the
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
 * Fault tests (#359): the deliveries PayPal Emulator gets wrong on purpose. Asserted at
 * the sink for the same reason as the unhappy modes above, then in the feed,
 * where every one must read as PayPal Emulator's own test traffic.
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
        (d) => d.headers["x-paypal-emulator-test-case"] === "tampered-body",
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
    expect(sent?.headers["x-paypal-emulator-signature-verification"]).toBe(
      "failed",
    );
    expect(sent?.headers["x-paypal-emulator-mock"]).toBe("1");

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
      "PayPal Emulator-generated test: tampered body",
    );
    await expect(dialog.getByTestId("forward-rejection")).toContainText(
      "Sent despite failing verification",
    );
    // The footer agrees with the panel: this test WAS sent, once.
    await expect(dialog).toContainText(
      "Retry is disabled: this test was sent once",
    );
    // The same axe-core workaround as the a11y spec's drawer audit (#669):
    // without it color-contrast throws on a payload key and checks nothing.
    await fitToViewport(page, dialog);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with a tampered body fault test's drawer open",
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
    // The row opens the drawer; the chip itself is an Explanation button,
    // whose press is its own (components/ui/roving-rows.tsx, #1218). The
    // click lands in the first cell's padding, outside every control.
    await page
      .locator("tbody tr", { has: page.getByText("test: dropped") })
      .first()
      .click({ position: { x: 8, y: 8 } });
    await expect(
      page.getByRole("dialog").getByTestId("fault-case"),
    ).toContainText("PayPal Emulator-generated test: dropped");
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

  // The header chip names the target in neutral zinc until this probe
  // answers. Under load the probe can still be out when a page audit runs,
  // and the label was zinc-500 at 3.67:1 on the zinc-900 chip, so two
  // audits in this project (health-history's API count and this spec's
  // dropped fault) failed only when the machine was busy (#864). Holding the
  // probe makes that state the one audited, every run, instead of the one a
  // busy machine happens to catch.
  test("the header chip names the target at AA contrast while the probe is out", async ({
    page,
  }) => {
    let releaseProbe = () => {};
    const probeHeld = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    await page.route("**/api/health/forward-target", async (route) => {
      await probeHeld;
      await route.continue();
    });

    try {
      await page.goto("/dashboard");
      const chip = page.getByTitle(
        /Checking whether your dev server is responding\.$/,
      );
      await expect(chip).toContainText(`127.0.0.1:${SINK_PORT}`);

      const results = await expectNoViolationsOfRule(
        page,
        "the forward chip while its probe is out",
        "color-contrast",
        "header",
      );
      // The label was judged, not skipped.
      expect(
        results.passes
          .flatMap((rule) => rule.nodes)
          .some((node) => node.html.includes("Webhooks →")),
      ).toBe(true);
    } finally {
      releaseProbe();
    }
  });
});
