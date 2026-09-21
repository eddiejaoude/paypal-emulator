import { existsSync } from "node:fs";
import { MISSING_CLOUDFLARED_BIN } from "./support/cloudflared";
import { type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { FOCUSABLE_SELECTOR } from "@/lib/focus-trap";

/**
 * The ⌘K command palette (#95): one test per result kind, plus its headline
 * action.
 *
 *   page   — "webhooks" navigates to the feed.
 *   record — a payment from the search index navigates to its detail.
 *   action — "capture completed" fires the simulator and the event lands in
 *            the feed; "tunnel" reports the unavailable relay.
 *
 * Runs on the "forward" project: an offline Studio with the sample dataset
 * that also has a STUDIO_FORWARD_URL, so a fired webhook is actually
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

/** Type a query, wait for the highlighted first result, and press Enter. */
async function runCommand(page: Page, query: string) {
  await page.getByRole("combobox", { name: /Search pages/ }).fill(query);
  // The first option is the one Enter fires — wait for it to render.
  await expect(page.getByRole("option").first()).toBeVisible();
  await page.keyboard.press("Enter");
}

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
 * something narrower than "an action answered".
 *
 * 15s, short of the test's 30s budget deliberately: a waiter that dies with
 * the test reports `Test timeout of 30000ms exceeded` and names nothing.
 */
function paletteAction(page: Page) {
  const { pathname } = new URL(page.url());
  return page.waitForResponse(
    (response) => {
      const request = response.request();
      return (
        new URL(response.url()).pathname === pathname &&
        request.method() === "POST" &&
        request.headers()["next-action"] !== undefined
      );
    },
    { timeout: 15_000 },
  );
}

test.describe("Command palette", () => {
  test("a page result navigates", async ({ page }) => {
    await page.goto("/dashboard");
    await openPalette(page);
    await runCommand(page, "webhooks");
    await expect(page).toHaveURL(/\/dashboard\/webhooks$/);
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
      await request.get("/api/studio/search")
    ).json()) as Array<{ type: string; id: string; href: string }>;
    const payment = index.find(
      (r) => r.type === "order" && r.href.startsWith("/dashboard/payments/"),
    );
    expect(payment, "sample data has a payment to open").toBeTruthy();

    await page.goto("/dashboard");
    await openPalette(page);
    // The id is unique, so it selects exactly this record.
    await runCommand(page, payment!.id);
    await expect(page).toHaveURL(new RegExp(`/dashboard/payments/`));
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(payment!.id)));
  });

  test("an action fires a webhook that lands in the feed", async ({ page }) => {
    const EVENT = "PAYMENT.CAPTURE.COMPLETED";
    // Located by table row rather than by role: #102 re-roles these rows from
    // button to row, and which of us lands first must not decide this test.
    const rows = page.locator("tbody tr").filter({ hasText: EVENT });

    await page.goto("/dashboard/webhooks");
    const before = await rows.count();

    await openPalette(page);
    // Same waiter as the tunnel verb below, for the same reason, which is
    // NOT the dismiss timer: `Fired …` is a success card and success cards
    // are armed with SUCCESS_DISMISS_MS (components/ui/toast.tsx:103, armed
    // at :224), but that timer starts when the card is PUSHED, and the
    // assertion this replaced was already polling before the answer could
    // land, so it would see the card the moment it appeared however late the
    // answer was. The timer could not have been the cause here. The real
    // reason is attribution: with the 200 proven first, a failure on the
    // line below is the client half and nothing else, and the file then has
    // one convention for this wait instead of two. The row-count assertion
    // further down has a problem of its own, that it measures what the feed
    // page renders rather than what was delivered, and that is #486.
    const fired = paletteAction(page);
    await runCommand(page, "capture completed");
    expect((await fired).status()).toBe(200);

    await expect(
      page.getByRole("status", { name: "Action updates" }),
    ).toContainText(`Fired ${EVENT}.`);

    // The header's SSE refresh re-renders the feed; the new delivery shows.
    await page.goto("/dashboard/webhooks");
    await expect
      .poll(async () => rows.count(), { timeout: 15_000 })
      .toBeGreaterThan(before);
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
      const stopped = paletteAction(page);
      await runCommand(page, "stop webhook tunnel");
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
      const refusal = paletteAction(page);
      await runCommand(page, "tunnel");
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
