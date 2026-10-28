import { createHash, createHmac } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { FAKE_PAYPAL_URL, SINK_URL, TUNNEL_PORT } from "./support/ports";
import { authed } from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import { at } from "@/tests/support/at";

/**
 * Poll-mode relay: the relay mode dropdown on the tunnel chip, the honest
 * refusal path (the e2e environment has no PayPal credentials, so selecting
 * poll mode must surface a clear error, never a fake success), and the
 * proxy's local verification of PayPal Emulator-poll-signed deliveries — the piece
 * that lets a handler's verify-webhook-signature call pass for polled
 * events without any dev-only branching.
 * (The relay engine itself is covered by tests/unit/poller.test.ts.)
 *
 * @action getPollingStatus
 * @action startPollingAction
 * @action stopPollingAction
 */

const SIGNING_KEY = "paypal-emulator-offline-signing-key";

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

test.describe("Webhook relay mode menu", () => {
  test("the chevron opens a menu offering tunnel and poll modes", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await expect(
      page.getByRole("button", { name: "Enable tunnel" }),
    ).toBeVisible();

    await page
      .getByRole("button", { name: "Choose webhook relay mode" })
      .click();

    const menu = page.getByRole("menu", { name: "Webhook relay mode" });
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /Cloudflare tunnel/ }),
    ).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /Poll PayPal/ }),
    ).toBeVisible();
    // The verification story is stated up front, not discovered in production
    await expect(menu).toContainText("PayPal Emulator-signed");
  });

  test("selecting poll mode without credentials fails loudly and is dismissible", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await page
      .getByRole("button", { name: "Choose webhook relay mode" })
      .click();
    await page.getByRole("menuitem", { name: /Poll PayPal/ }).click();

    // Red error chip, not a fake orange "polling" state
    const chip = page.getByRole("button", { name: "Polling error" });
    await expect(chip).toBeVisible();

    chip.click();
    await expect(page.getByText("Poll mode unavailable")).toBeVisible();
    // The refusal names what is missing and where to add it: the header "+",
    // because that is the only place a credential can come from. A message
    // naming an environment variable would send a developer to edit a file
    // PayPal Emulator ignores. Same sentence as every other sandbox-only refusal
    // (NO_SANDBOX_CREDENTIALS_MESSAGE), so the fix is stated once.
    await expect(
      page.getByText(
        "No sandbox credentials: add a sandbox with + in the header.",
      ),
    ).toBeVisible();

    await page.getByRole("button", { name: "Dismiss" }).click();
    await expect(
      page.getByRole("button", { name: "Enable tunnel" }),
    ).toBeVisible();
  });
});

test.describe("Proxy verification of poll-signed deliveries", () => {
  const event = {
    id: "WH-POLL-VERIFY-1",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    resource: { id: "CAP-POLL1", status: "COMPLETED" },
  };
  const transmissionId = "PAYPAL-EMULATOR-POLL-WH-POLL-VERIFY-1";
  const transmissionTime = "2026-08-21T12:00:00.000Z";

  test("a handler verifying through the proxy gets SUCCESS — and FAILURE on tampering", async ({
    request,
  }) => {
    const rawBody = JSON.stringify(event);
    const base = {
      auth_algo: "SHA256withRSA",
      webhook_id: "any",
      transmission_id: transmissionId,
      transmission_time: transmissionTime,
      transmission_sig: sign(transmissionId, transmissionTime, rawBody),
    };

    // Untampered: the proxy answers locally, marked as PayPal Emulator-verified
    const ok = await request.post(
      "/api/paypal/v1/notifications/verify-webhook-signature",
      {
        headers: await authed(request),
        data: { ...base, webhook_event: event },
      },
    );
    expect(ok.status()).toBe(200);
    expect(ok.headers()["x-paypal-emulator-verified-by"]).toBe(
      "paypal-emulator-poll-signature",
    );
    expect(
      ((await ok.json()) as { verification_status: string })
        .verification_status,
    ).toBe("SUCCESS");

    // Tampered payload: same signature, altered body — must FAIL
    const tampered = await request.post(
      "/api/paypal/v1/notifications/verify-webhook-signature",
      {
        headers: await authed(request),
        data: {
          ...base,
          webhook_event: {
            ...event,
            resource: { ...event.resource, id: "CAP-EVIL" },
          },
        },
      },
    );
    expect(
      ((await tampered.json()) as { verification_status: string })
        .verification_status,
    ).toBe("FAILURE");
  });

  test("non-poll verifications pass through without the PayPal Emulator marker", async ({
    request,
  }) => {
    const res = await request.post(
      "/api/paypal/v1/notifications/verify-webhook-signature",
      {
        headers: await authed(request),
        data: {
          auth_algo: "SHA256withRSA",
          webhook_id: "any",
          transmission_id: "not-a-poll-id",
          transmission_time: transmissionTime,
          transmission_sig: "whatever",
          webhook_event: event,
        },
      },
    );
    // Routed to the mode's real target (the emulator offline) — PayPal Emulator's
    // poll-verification branch must not have answered it.
    expect(res.headers()["x-paypal-emulator-verified-by"]).toBeUndefined();
  });
});

/**
 * The relay ENGINE — paging, the persisted cursor, and the failure backoff.
 *
 * It needs credentials and a PayPal whose answers a test can choose, neither
 * of which the offline server this project runs against has. These tests
 * therefore drive the credentialed server by ABSOLUTE url (Playwright boots
 * every webServer before any project starts, see playwright.config.ts) and
 * read the far end from the same fake PayPal and recording sink the tunnel
 * spec uses — the assertions are made on what PayPal was ASKED and what the
 * app RECEIVED, never on PayPal Emulator's account of itself.
 */
const CREDENTIALED = `http://localhost:${TUNNEL_PORT}`;

interface PollRequest {
  startTime: string | null;
  pageSize: string | null;
  indexId: string | null;
  moveTo: string | null;
}

test.describe("Relay engine: paging, cursor and backoff", () => {
  /**
   * Queue what webhooks-events answers with, and reset its request log.
   * `failWith` makes every list request fail instead; `holdNextPage` makes
   * the fake park the relay's next pages until a request with no start_time
   * arrives (e2e/support/fake-paypal.mjs).
   */
  async function queueEvents(
    request: APIRequestContext,
    events: unknown[],
    options: {
      failWith?: { status: number; retryAfter?: number };
      holdNextPage?: boolean;
    } = {},
  ): Promise<void> {
    const res = await request.post(`${FAKE_PAYPAL_URL}/_events`, {
      data: { events, ...options },
    });
    expect(res.ok()).toBe(true);
  }

  /** Every webhooks-events request PayPal received, in order. */
  async function pollsReceived(
    request: APIRequestContext,
  ): Promise<PollRequest[]> {
    const res = await request.get(`${FAKE_PAYPAL_URL}/_polls`);
    return (await res.json()) as PollRequest[];
  }

  /**
   * The list request syncAll("auto") makes: fetchPayPalWebhookEvents asks for
   * `?page_size=50` and nothing else (lib/paypal-api.ts).
   */
  const SYNC_LIST_REQUEST: PollRequest = {
    startTime: null,
    pageSize: "50",
    indexId: null,
    moveTo: null,
  };

  /**
   * The webhooks-events requests the RELAY made, in order.
   *
   * The fake's log is not only the relay's. Starting poll mode from the chip
   * also runs syncAll("auto") (handleStartPolling in tunnel-toggle.tsx), and
   * its webhook_events pull lists the same endpoint independently of the
   * relay's paging, so it can land between two pages (#1042). The relay
   * bounds every request by start_time: pollTick builds the window and each
   * next link repeats it. Every other request must be exactly the sync's, so
   * a relay `next` hop that lost its window fails here.
   *
   * A relay FIRST page that lost its window is `?page_size=50` and nothing
   * else, the same request as the sync's, so this drops it. It is caught
   * elsewhere: in the paging test its hops follow links with no window and
   * fail here, and in the cursor test, where there is no hop, the 30 s wait
   * for a relay request times out with a message naming this case.
   */
  async function relayPolls(
    request: APIRequestContext,
  ): Promise<PollRequest[]> {
    const polls = await pollsReceived(request);
    for (const poll of polls) {
      if (poll.startTime === null) expect(poll).toEqual(SYNC_LIST_REQUEST);
    }
    return polls.filter((poll) => poll.startTime !== null);
  }

  /** Ids of the polled deliveries the app received, in arrival order. */
  async function polledIds(
    request: APIRequestContext,
    prefix: string,
  ): Promise<string[]> {
    const res = await request.get(`${SINK_URL}/_received`);
    const inbox = (await res.json()) as Array<{
      headers: Record<string, string>;
      body: string;
    }>;
    const ids: string[] = [];
    for (const delivery of inbox) {
      if (delivery.headers["x-paypal-emulator-source"] !== "poll") continue;
      let id: unknown;
      try {
        const parsed: unknown = JSON.parse(delivery.body);
        id =
          parsed && typeof parsed === "object"
            ? Reflect.get(parsed, "id")
            : null;
      } catch {
        continue;
      }
      if (typeof id === "string" && id.startsWith(prefix)) ids.push(id);
    }
    return ids;
  }

  const runningChip = (page: Page) =>
    page.getByRole("button", { name: /Polling PayPal|Polling:/ });

  /**
   * Whether a relay is running, once the chip has restored the SERVER's
   * state. The first render always paints the idle chip and swaps it out when
   * the status round-trip lands, so "no running chip yet" has to be waited
   * out rather than read straight after load.
   */
  async function relayRunning(page: Page): Promise<boolean> {
    return runningChip(page)
      .waitFor({ state: "visible", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
  }

  const modeMenuTrigger = (page: Page) =>
    page.getByRole("button", { name: "Choose webhook relay mode" });

  /** Start the relay from the mode menu of the dashboard already open. */
  async function startPolling(page: Page): Promise<void> {
    await expect(modeMenuTrigger(page)).toBeVisible();
    await modeMenuTrigger(page).click();
    await page
      .getByRole("menu", { name: "Webhook relay mode" })
      .getByRole("menuitem", { name: /Poll PayPal/ })
      .click();
    await expect(runningChip(page)).toBeVisible({ timeout: 30_000 });
  }

  /**
   * Stop the relay and wait until the poller itself reports it stopped.
   *
   * Waiting for the running chip to go proved only that the click landed:
   * the chip relabels itself "Stopping…" the moment the stop is pressed,
   * before stopPollingAction has answered (relay-chip.tsx), so that wait
   * could pass while the stop was still in flight and the restart clock
   * started against a relay nobody had confirmed stopped (#787). The split
   * mode picker comes back only when the action has answered with the
   * poller's own state, idle, and nothing is pending (`idle` in
   * tunnel-toggle.tsx).
   */
  async function stopPolling(page: Page): Promise<void> {
    await runningChip(page).click();
    await page.getByRole("button", { name: "Stop polling" }).click();
    await expect(modeMenuTrigger(page)).toBeVisible();
  }

  // A relay left running would keep polling behind every later spec.
  test.afterEach(async ({ page, request }) => {
    await queueEvents(request, []);
    await page.goto(`${CREDENTIALED}/dashboard`);
    if (await relayRunning(page)) await stopPolling(page);
  });

  test("relays a 120-event window in full, following every next link", async ({
    page,
    request,
  }) => {
    test.slow();
    // 120 events inside the poller's window at page_size=50: three pages,
    // reachable only by following links[rel="next"] twice.
    const run = `WH-PAGED-${Date.now()}`;
    const base = Date.now() - 30_000;
    const events = Array.from({ length: 120 }, (_unused, i) => ({
      id: `${run}-${String(i).padStart(3, "0")}`,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: new Date(base + i * 100).toISOString(),
      resource_type: "capture",
      resource: { id: `CAP-${run}-${i}`, status: "COMPLETED" },
    }));
    // Starting the relay from the chip also runs syncAll("auto"), whose
    // webhook_events pull lists this same endpoint with no window. The hold
    // makes that request land between the relay's pages on every run, which
    // is what a loaded machine did now and then (#1042).
    await queueEvents(request, events, { holdNextPage: true });

    await page.goto(`${CREDENTIALED}/dashboard`);
    await startPolling(page);

    // Every event reaches the app — the whole point: at one page the relay
    // would stop at 50 and never come back for the rest.
    await expect
      .poll(async () => (await polledIds(request, run)).length, {
        timeout: 60_000,
      })
      .toBe(120);

    // ...in creation order, across the page boundaries.
    expect(await polledIds(request, run)).toEqual(events.map((e) => e.id));

    // The auto-sync's list reached PayPal before the relay's last hop, where
    // a read of every request took it for the relay's (#1042). The hold puts
    // it between the pages; it lands first only if the sync beats the
    // relay's first page, which is the same hazard.
    const received = await pollsReceived(request);
    const syncAt = received.findIndex((poll) => poll.startTime === null);
    expect(
      syncAt,
      'syncAll("auto") never listed webhooks-events: the hold released on its 10 s cap',
    ).toBeGreaterThanOrEqual(0);
    expect(
      syncAt,
      "the sync's list arrived after the relay's last hop, so the hold did not force the interleave",
    ).toBeLessThan(3);

    // Three relay requests: the built window, then two `next` hops carrying
    // PayPal's own paging cursor, undisturbed by the sync in between.
    const polls = await relayPolls(request);
    expect(polls.slice(0, 3)).toEqual([
      expect.objectContaining({ pageSize: "50", indexId: null, moveTo: null }),
      expect.objectContaining({
        pageSize: "50",
        indexId: "50",
        moveTo: "next",
      }),
      expect.objectContaining({
        pageSize: "50",
        indexId: "100",
        moveTo: "next",
      }),
    ]);
  });

  test("a restart resumes from the persisted cursor, not from now", async ({
    page,
    request,
  }) => {
    test.slow();
    const run = `WH-CURSOR-${Date.now()}`;
    await queueEvents(request, [
      {
        id: run,
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        create_time: new Date().toISOString(),
        resource_type: "capture",
        resource: { id: `CAP-${run}`, status: "COMPLETED" },
      },
    ]);

    await page.goto(`${CREDENTIALED}/dashboard`);
    await startPolling(page);
    await expect
      .poll(async () => (await polledIds(request, run)).length, {
        timeout: 30_000,
      })
      .toBe(1);
    await stopPolling(page);
    const stoppedAt = Date.now();

    // PayPal Emulator is "down" for a few seconds — long enough that resuming from
    // the cursor is distinguishable from restarting at "now".
    await queueEvents(request, []);
    await page.waitForTimeout(6_000);
    // Restarted from the page that stopped it, with no reload in between.
    // The cursor lives on the server, so a reload proved nothing about it,
    // and it was the only page load after the relay had already run and
    // synced: after this idle it fires the tab's automatic resume sync
    // (PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS is 2000 on this server) into the window the
    // chip has to appear in, and it put the failing click on a freshly loaded
    // dashboard, which is where the browser was caught no longer running the
    // page at all (#787, #958).
    // The restart runs syncAll("auto") too, so only the relay's requests
    // count: the sync's windowless list can reach PayPal first (#1042).
    await startPolling(page);
    await expect
      .poll(async () => (await relayPolls(request)).length, {
        message:
          "no relay request with a start_time: the relay did not restart, " +
          "or it resumed with no window and was read as the auto-sync's list",
        timeout: 30_000,
      })
      .toBeGreaterThan(0);

    // The resumed window starts at the persisted watermark (which cannot be
    // newer than the moment polling stopped) minus the 60s overlap. A cursor
    // that reset to "now" would have asked for stoppedAt − 54s or later, and
    // silently skipped everything created while PayPal Emulator was down.
    const resumed = at(await relayPolls(request), 0);
    expect(Date.parse(String(resumed.startTime))).toBeLessThanOrEqual(
      stoppedAt - 60_000,
    );
  });

  test("a 429 backs the relay off, and the chip says how long", async ({
    page,
    request,
  }) => {
    test.slow();
    // Sustained rate limiting: the list refuses every request, Retry-After
    // included, exactly as PayPal does it.
    await queueEvents(request, [], {
      failWith: { status: 429, retryAfter: 1 },
    });

    await page.goto(`${CREDENTIALED}/dashboard`);
    await startPolling(page);

    // The chip stops implying the configured interval still applies and
    // names the wait instead. (How the delay is computed — doubling from the
    // interval, capped, Retry-After honoured — is pinned in
    // tests/unit/poller.test.ts; what matters here is that it reaches the UI
    // rather than being invisible state.)
    const backingOff = page.getByRole("button", {
      name: /Polling: retrying in \d+s/,
    });
    await expect(backingOff).toBeVisible({ timeout: 30_000 });

    await backingOff.click();
    await expect(
      page.getByText(/Backing off after \d+ consecutive failure/),
    ).toBeVisible();
    await expect(page.getByText(/next attempt in \d+s/)).toBeVisible();
    await expect(
      page.getByText(/RATE_LIMIT_REACHED|429/).first(),
    ).toBeVisible();
  });

  test("an auto-sync PayPal answered with a 5xx links its sandbox status page (#1033)", async ({
    page,
    context,
    request,
  }) => {
    test.slow();
    // The popover fades in (overlay-enter); axe audits it settled.
    await page.emulateMedia({ reducedMotion: "reduce" });
    // Behind a blocked network: the link must not depend on reaching it.
    await context.route(/paypal-status\.com/, (route) =>
      route.abort("blockedbyclient"),
    );
    // PayPal's event list failing on its side, so the auto-sync that starting
    // poll mode runs loses its webhook_events pull to a 502.
    await queueEvents(request, [], { failWith: { status: 502 } });

    await page.goto(`${CREDENTIALED}/dashboard`);
    await startPolling(page);
    await runningChip(page).click();

    const failure = page.getByText(/^Auto-sync failed:/);
    await expect(failure).toBeVisible();
    const statusLink = failure.getByRole("link", {
      name: "PayPal sandbox status (opens in a new tab)",
    });
    await expect(statusLink).toHaveAttribute(
      "href",
      "https://www.paypal-status.com/product/sandbox",
    );
    await expect(statusLink).toHaveAttribute("target", "_blank");

    await expectNoSeriousA11yViolations(
      page,
      "the poll mode popover after a 5xx auto-sync",
    );
    await focusByTab(page, statusLink);
    await expect(statusLink).toBeFocused();
  });
});
