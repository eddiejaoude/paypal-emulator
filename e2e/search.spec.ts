import { existsSync } from "node:fs";
import { MISSING_CLOUDFLARED_BIN } from "./support/cloudflared";
import {
  errors,
  type APIRequestContext,
  type Page,
  type Request,
  type Response,
} from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SINK_URL } from "./support/ports";
import { waitForSoftNavigation } from "./support/navigation";
import { FOCUSABLE_SELECTOR } from "@/lib/focus-trap";
import { at } from "@/tests/support/at";
import { SAMPLE_INVOICES, SAMPLE_ORDERS } from "@/lib/sample-ids";

/**
 * The ⌘K command palette (#95): one test per result kind, plus its headline
 * action.
 *
 *   page   — "webhooks" navigates to the feed.
 *   record — a payment from the search index navigates to its detail.
 *   action — "capture completed" fires the simulator, the delivery reaches
 *            the forward sink, and the feed opens it by id; "tunnel"
 *            reports the unavailable relay.
 *
 * Runs on the "forward" project: an offline PayPal Emulator with the sample dataset
 * that also has a PAYPAL_EMULATOR_FORWARD_URL, so a fired webhook is actually
 * delivered and recorded in the feed — the only place "it appears in the
 * feed" is provable end to end, the same reason webhook-resend.spec rides
 * this server.
 *
 * That server is also pointed at a cloudflared binary that does not exist
 * (CLOUDFLARED_BIN, see e2e/support/cloudflared.ts), so the tunnel action's
 * refusal is its real behaviour here whether or not this machine ran
 * `npm run tunnel:install` — asserted below, never skipped on (#185).
 *
 * @action startTunnel
 * @action stopTunnel
 * @action sandboxFireMockWebhook
 */

/** Open the palette with ⌘K and wait for its dialog. */
async function openPalette(page: Page) {
  // `data-hydrated` on the header's trigger is the ⌘K chord's own report that
  // its window keydown listener is installed (#135, the same answer #121 gave
  // for the catalog Apply button): press before that and the keystroke is
  // swallowed with no trace, which is how a cold CI runner flaked this spec.
  // It guards the trigger's click path too — same commit, same attribute.
  await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
    "data-hydrated",
    "true",
  );
  await page.keyboard.press("Meta+k");
  const dialog = page.getByRole("dialog", {
    name: "Search pages, actions, and records",
  });
  await expect(dialog).toBeVisible();
  return dialog;
}

/**
 * Type a query, wait until `first` is the highlighted first result, and
 * press Enter.
 *
 * "Wait for an option" is not enough. The palette lists no Actions until
 * /api/paypal-emulator/sync-status has answered (actionItems returns [] while the
 * mode is null, components/layout/command-palette.tsx), and Records come
 * from /api/paypal-emulator/search on a fetch of their own. When the index answers
 * first and a stored record matches the query, that record is the first
 * option and Enter opens it instead of running the action (#486). Once the
 * mode is known, Actions render above Records, so the first option cannot
 * change after this wait.
 */
async function runCommand(page: Page, query: string, first: string) {
  await page.getByRole("combobox", { name: /Search pages/ }).fill(query);
  await expect(page.getByRole("option").first()).toContainText(first);
  await page.keyboard.press("Enter");
}

/** paletteAction's budget; its timeout messages are worded from it too. */
const ACTION_TIMEOUT_MS = 15_000;

/**
 * A waiter for the Server Action POST an Action result fires, to be
 * registered BEFORE the keystroke that fires it.
 *
 * The palette's toast is written when that POST's answer reaches the client,
 * so a test that waits on the card instead of on the answer cannot tell "the
 * tunnel did not refuse" from "the answer never arrived" — one assertion, one
 * 30-second timeout, two very different bugs (#398). The POST is identified
 * by `next-action` the way payment-actions.spec identifies it, and pinned to
 * the path the page is on when the waiter is registered, because a Server
 * Action posts to the current URL.
 *
 * The precondition, since the predicate would accept any action POST on that
 * path: no other Server Action may be in flight on the page while the waiter
 * is live. The relay chip is the one thing on the dashboard that fires some
 * unprompted — `getTunnelStatus` and `getPollingStatus` every 3s while the
 * tunnel is active or reconnecting OR poll mode is running
 * (components/layout/header/tunnel-toggle.tsx:79-94). None of those states is
 * reachable on this spec's server, which is offline with no cloudflared, and
 * the poll verbs are online-only (lib/command-actions.ts), so the chip's
 * interval never arms here. A caller on a server where it can must wait on
 * something narrower than "an action answered". An Enter that opens a record
 * instead of the action breaks it too: nothing fires the action, so the
 * waiter reports a POST that never left. (A webhook record's `?event=` link
 * no longer fires a Server Action of its own for the waiter to mistake for
 * the action's answer: the page reads that event on the server, #923.)
 * runCommand's wait for the intended option is what rules that out.
 *
 * 15s, short of the test's 30s budget deliberately: a waiter that dies with
 * the test reports `Test timeout of 30000ms exceeded` and names nothing.
 *
 * And when it does time out, it says which half failed and for which
 * command, because the bare `page.waitForResponse: Timeout 15000ms
 * exceeded` it used to throw got misread (#628). That failure came from the
 * tunnel describe's afterEach, its Stop command, but a gate log prints the
 * TEST's title for a hook failure, so it was filed against the refusal
 * waiter in the test body. And "no response" is two bugs: the POST never
 * left the page, so Enter ran nothing (#628 was that one, the stale key
 * listener #609 fixed, for #486), or it left and the server never answered.
 * A request listener registered in the same tick as the waiter tells them
 * apart. Only a timeout gets that verdict: any other rejection (the page
 * closed under an afterEach, say) is rethrown as it is.
 */
function paletteAction(page: Page, command: string): Promise<Response> {
  const { pathname } = new URL(page.url());
  const isAction = (request: Request) =>
    new URL(request.url()).pathname === pathname &&
    request.method() === "POST" &&
    request.headers()["next-action"] !== undefined;
  let sent = false;
  const onRequest = (request: Request) => {
    if (isAction(request)) sent = true;
  };
  page.on("request", onRequest);
  return page
    .waitForResponse((response) => isAction(response.request()), {
      timeout: ACTION_TIMEOUT_MS,
    })
    .catch((error: unknown) => {
      if (!(error instanceof errors.TimeoutError)) throw error;
      const within = `within ${ACTION_TIMEOUT_MS / 1000}s`;
      throw new Error(
        sent
          ? `"${command}": its Server Action POST to ${pathname} was sent ` +
              `but not answered ${within}, so the server half failed.`
          : `"${command}": no Server Action POST left ${pathname} ${within}, ` +
              `so Enter did not run the action (the client half).`,
        { cause: error },
      );
    })
    .finally(() => page.off("request", onRequest));
}

/**
 * The ids of every `eventType` delivery the forward sink has received, read
 * from each envelope's own `id`: the id PayPal Emulator stores the delivery under and
 * the one `/dashboard/webhooks?event=` opens (lib/emulator/events.ts,
 * deliverOnce). The sink's inbox is never reset and never paged, so a set
 * difference across one action names exactly the deliveries that action
 * made, however many earlier specs, repeats, or retries fired the same type.
 */
async function deliveryIds(
  request: APIRequestContext,
  eventType: string,
): Promise<string[]> {
  const res = await request.get(`${SINK_URL}/_received`);
  expect(res.ok()).toBe(true);
  const inbox = (await res.json()) as Array<{ body: string }>;
  return inbox
    .filter((d) => d.body.includes(eventType))
    .map((d) => JSON.parse(d.body) as { id: string; event_type: string })
    .filter((envelope) => envelope.event_type === eventType)
    .map((envelope) => envelope.id);
}

test.describe("Command palette", () => {
  test("a page result navigates", async ({ page }) => {
    await page.goto("/dashboard");
    await openPalette(page);
    await runCommand(page, "webhooks", "Webhooks");
    await waitForSoftNavigation(page, /\/dashboard\/webhooks$/);
  });

  test("Tab stays inside the open palette instead of reaching the page", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const dialog = await openPalette(page);
    // A query with results, so the trap runs over a rendered result list and
    // not over an empty panel.
    await page.getByRole("combobox", { name: /Search pages/ }).fill("webhooks");
    await expect(page.getByRole("option").first()).toBeVisible();

    // The panel's own cycle, read through the same selector the trap uses —
    // so a control the palette grows later (a result link, a filter select)
    // is covered by this test the day it appears.
    const focusables = dialog.locator(FOCUSABLE_SELECTOR);
    const count = await focusables.count();
    expect(count).toBeGreaterThan(0);
    const first = focusables.first();
    const last = focusables.nth(count - 1);

    // Tab off the last wraps to the first — never to the page behind the
    // backdrop, which is where an unguarded Tab lands.
    await last.focus();
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();

    // And the other half of the cycle: Shift+Tab off the first reaches the
    // last, still inside the dialog.
    await first.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(last).toBeFocused();
  });

  test("a record result navigates to its detail", async ({ page, request }) => {
    // Take a real record from the same index the palette loads, so the test
    // never hardcodes sample ids that a reseed could change. An order, not a
    // Transaction Search row: a transaction's row key hashes its initiation
    // date (lib/payment-key.ts) and the sample rows date themselves relative
    // to now, so their keys — and the query that would find them — differ
    // between this fetch and the palette's own moments later.
    const index = (await (
      await request.get("/api/paypal-emulator/search")
    ).json()) as Array<{
      type: string;
      id: string;
      label: string;
      href: string;
    }>;
    const payment = index.find(
      (r) => r.type === "order" && r.href.startsWith("/dashboard/payments/"),
    );
    expect(payment, "sample data has a payment to open").toBeTruthy();

    await page.goto("/dashboard");
    await openPalette(page);
    // The id is unique, so it selects exactly this record.
    await runCommand(page, payment!.id, payment!.label);
    await waitForSoftNavigation(
      page,
      (url) =>
        url.pathname.startsWith("/dashboard/payments/") &&
        url.href.includes(encodeURIComponent(payment!.id)),
    );
  });

  test("an action fires a webhook that lands in the feed", async ({
    page,
    request,
  }) => {
    const EVENT = "PAYMENT.CAPTURE.COMPLETED";

    await page.goto("/dashboard/webhooks");
    const before = new Set(await deliveryIds(request, EVENT));

    await openPalette(page);
    // Same waiter as the tunnel verb below: with the 200 proven first, a
    // failure on the announcement is the client half and nothing else. Not
    // because of the dismiss timer: `Fired …` is a success card armed with
    // SUCCESS_DISMISS_MS (components/ui/toast.tsx), but that timer starts
    // when the card is pushed and this assertion is already polling by then.
    const fired = paletteAction(page, `Fire event: ${EVENT}`);
    await runCommand(page, "capture completed", `Fire event: ${EVENT}`);
    expect((await fired).status()).toBe(200);

    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText(`Fired ${EVENT}.`);

    // What the delivery LEAVES, by its own id (#486). This used to count
    // `tbody tr` rows naming EVENT before and after, which measured the
    // feed's first page rather than the delivery: that page holds PAGE_SIZE
    // (20) rows newest first (app/dashboard/webhooks/page.tsx), so the new
    // row pushes the 20th off it, and whenever that 20th row was an EVENT
    // row too the count stayed put and the test failed with the delivery
    // stored. Which row sits 20th depends on everything the forward server
    // stored before this test, which is why it flaked in the full suite and
    // passed on retry, and why `--repeat-each` failed it every time once the
    // repeats filled the page. A set difference by id has no page to fill.
    //
    // Read once, not polled: deliverOnce (lib/emulator/events.ts) awaits the
    // POST to the forward target and the feed insert before the action
    // answers, so both are done by the 200 above. Exactly one: not zero (the
    // action said it fired and did not), not two (a double fire).
    const delivered = (await deliveryIds(request, EVENT)).filter(
      (id) => !before.has(id),
    );
    expect(delivered).toHaveLength(1);
    const id = at(delivered, 0);

    // And PayPal Emulator's feed holds it: the payload drawer the feed opens for that
    // id, the same deep link a ⌘K event result uses. Named by the loaded
    // event's type, because an id the store does not have still opens a
    // drawer, labelled "Webhook event details", that says it could not load.
    await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
    await expect(
      page.getByRole("dialog", { name: `Webhook event ${EVENT}` }),
    ).toContainText(id);
  });

  // The race behind #486 and #628, pinned. The mode and the records load on
  // separate fetches, so an action can be listed by a commit that lands
  // AFTER the query was typed. The palette read keys from a window listener
  // re-subscribed in a passive effect, which runs after that commit, so an
  // Enter between the two read the previous render's results: a record that
  // was no longer first (#486), or, for a query no record matches, nothing at
  // all. That second case is #628: the tunnel describe's afterEach pressed
  // Enter on "Stop webhook tunnel", no POST left the page, and its waiter
  // timed out in a full gate run. #609 reads keys through useEffectEvent,
  // which React updates during the commit. This test holds the mode back so
  // the action arrives in a commit of its own, then presses Enter from a
  // MutationObserver, which runs in that commit's task, before any passive
  // effect. That rests on React deferring passive effects for a default-lane
  // update (the fetch().then(setMode) here) to a later scheduler task: if it
  // ever flushed them synchronously at the end of that commit, this test
  // would keep passing but stop catching the old listener. Against the
  // re-subscribed listener it fails with "no Server Action POST left
  // /dashboard"; a full suite only hits that window by chance.
  test("Enter runs an action listed by the commit it lands in", async ({
    page,
  }) => {
    const mode = Promise.withResolvers<void>();
    await page.route("**/api/paypal-emulator/sync-status", async (route) => {
      await mode.promise;
      await route.continue();
    });
    await page.goto("/dashboard");
    await openPalette(page);
    await page
      .getByRole("combobox", { name: /Search pages/ })
      .fill("stop webhook tunnel");
    // Records loaded and matched nothing, and no actions without the mode:
    // the list is empty, so the action's commit is the one that lists it.
    await expect(page.getByText(/No results for/)).toBeVisible();

    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const first = document.querySelector('[role="option"]');
        if (!first?.textContent?.includes("Stop webhook tunnel")) return;
        observer.disconnect();
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    const stopped = paletteAction(page, "Stop webhook tunnel");
    mode.resolve();
    expect((await stopped).status()).toBe(200);
  });

  test.describe("tunnel action", () => {
    test.beforeAll(() => {
      expect(existsSync(MISSING_CLOUDFLARED_BIN)).toBe(false);
    });

    // A refused start leaves its error in the server's tunnel state, which
    // every later spec on this server would render. Clear it through the
    // palette's own Stop verb — the only thing that resets that state.
    test.afterEach(async ({ page }) => {
      await page.goto("/dashboard");
      await openPalette(page);
      const stopped = paletteAction(page, "Stop webhook tunnel");
      await runCommand(page, "stop webhook tunnel", "Stop webhook tunnel");
      expect((await stopped).status()).toBe(200);
      // Proven, not assumed, and not through the "Webhook tunnel stopped."
      // toast this used to wait on. Not because that card expires: it is a
      // success, so it does carry SUCCESS_DISMISS_MS, but the timer runs
      // from the push and the old assertion was polling before then, so it
      // could not have missed the card. The reason is what the next spec on
      // this server actually needs, which is an empty tunnel state rather
      // than a sentence about one. The header's idle split control is that
      // state, server-rendered, and it is the same proof
      // tunnel-actions.spec uses between its own cases.
      await page.goto("/dashboard");
      await expect(
        page.getByRole("button", { name: "Enable tunnel" }),
      ).toBeVisible();
    });

    test("reports the tunnel is unavailable", async ({ page }) => {
      await page.goto("/dashboard");
      await openPalette(page);

      // Wait for the action's own RESPONSE, registered before the keystroke
      // that fires it (dashboard.spec's rule: a waiter set up afterwards is a
      // coin toss). This test used to wait only on the error toast, so
      // #398's failure could name neither half: that card is the CLIENT's
      // copy of the answer, written in the `.then` of the palette's
      // runAction. Break only
      // the answer's trip back and the palette's `.catch` toasts "Minified
      // React error #412" — React's "Connection closed.", the flight stream
      // ending before the action's row arrived (the production message is
      // `formatProdErrorMessage(412)` in Next's bundled
      // react-server-dom-webpack client, spelled out in its development
      // build) — while the server has already refused. Measured, and the old
      // nested getByText reported all of that as "element(s) not found" after
      // 30s, naming neither half. It answers in 12-30ms when nothing is wrong.
      const refusal = paletteAction(page, "Enable webhook tunnel");
      await runCommand(page, "tunnel", "Enable webhook tunnel");
      expect((await refusal).status()).toBe(200);

      // Offline with no cloudflared binary, startTunnel refuses and names the
      // opt-in install — a real refusal, not a fake "connecting". BOTH halves
      // are asserted, because they are different claims and the old test only
      // looked like it covered the second one.
      //
      // What the palette ANNOUNCES. Ordered after the response above, so this
      // is no longer a race: the server half is already proven, which makes a
      // failure here the client half and nothing else. toContainText, the
      // form payment-actions.spec uses, so a failure prints what the region
      // really said instead of the nested getByText's "0 elements" — under
      // the seeded fault above that is the difference between reading
      // "Connection closed." and reading nothing at all.
      await expect(
        page.getByRole("alert", { name: "Action errors" }),
      ).toContainText("cloudflared binary not installed");

      // And what the refusal LEAVES, which a toast can never prove:
      // lib/tunnel.ts records the error, app/dashboard/layout hands
      // `getTunnelState()` to the header on every render, and the chip keeps
      // saying so for as long as the state holds it. So it survives this
      // reload, which is the whole difference from a card that exists only
      // while one client promise's result is still in hand.
      await page.goto("/dashboard");
      const errorChip = page.getByRole("button", { name: /Tunnel error/ });
      await expect(errorChip).toBeVisible();
      await errorChip.click();
      await expect(
        page.getByText(/cloudflared binary not installed/),
      ).toBeVisible();
      await expect(page.getByText(/npm run tunnel:install/)).toBeVisible();
    });
  });
});

// #1223: the fallthrough for a pasted id the palette does not index.
test.describe("Command palette: inspect a pasted id", () => {
  test("an id it does not know offers Inspect, and Enter opens the inspector", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await openPalette(page);
    // Invoices are not in the palette's index, so the id matches nothing.
    await runCommand(
      page,
      SAMPLE_INVOICES.paid,
      `Inspect ${SAMPLE_INVOICES.paid}`,
    );
    await expect(page.getByRole("option")).toHaveCount(0);
    // One invoice has the id: the inspector redirects to its JSON.
    await waitForSoftNavigation(
      page,
      `/dashboard/invoices/${SAMPLE_INVOICES.paid}?tab=json`,
    );
    await expect(
      page.getByRole("group", { name: "Invoice JSON" }),
    ).toContainText(SAMPLE_INVOICES.paid);
  });

  test("an id no record has lands on the not-found answer", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await openPalette(page);
    await runCommand(page, "NO-RECORD-1223", "Inspect NO-RECORD-1223");
    await waitForSoftNavigation(page, "/dashboard/inspect/NO-RECORD-1223");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "No record has the id NO-RECORD-1223",
      }),
    ).toBeVisible();
  });

  test("a query that matches a record shows the record, and one with a space offers nothing", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const dialog = await openPalette(page);
    const input = page.getByRole("combobox", { name: /Search pages/ });
    await input.fill(SAMPLE_ORDERS.chenCaptured);
    await expect(page.getByRole("option").first()).toContainText(
      SAMPLE_ORDERS.chenCaptured,
    );
    await expect(page.getByRole("option", { name: /^Inspect / })).toHaveCount(
      0,
    );

    await input.fill("no such thing");
    await expect(dialog.getByText(/No results for/)).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(0);
  });
});
