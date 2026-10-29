import { test, expect } from "./support/coverage-fixture";
import { advanceEvidenceClock } from "./support/pr-evidence";
import { capturedOrder } from "./support/api";
import { unfoldNavGroup } from "./support/nav-groups";
import { waitForSoftNavigation } from "./support/navigation";
import { collapsibleNavGroups, navItems } from "@/components/layout/nav-items";
import type { Page } from "@playwright/test";
import type { ActivityItem } from "@/types";

/**
 * The Activity page and the rail's unseen badge (#146), and the page's
 * expandable groups (#984).
 *
 * Four claims, none of which a unit test can make: the page groups the SAME
 * feed the sidebar panel shows, a group opens and closes the way a Payments
 * row does, the badge counts what PayPal Emulator ingests and clears when the page is
 * looked at, and no resource page grows an unseen count. Health's persistent
 * pass/warn/fail status (#452) is deliberately not an unseen badge and is
 * excluded from that last claim.
 */

/** The Activity nav row: the only row in the rail with an unseen count. */
const activityRow = (page: Page) =>
  page.locator("aside nav").getByRole("link", { name: /^Activity/ });

/** The top-level group rows, collapsed or not, in page order. */
const groupRows = (page: Page) =>
  page.locator("tbody tr[aria-label^='Activity for ']");

/** The one open group's timeline. */
const openTimeline = (page: Page) =>
  page.getByRole("list", { name: /^Activity for .+, oldest first$/ });

/** The feed labels the sidebar panel is showing, top to bottom. */
async function railFeedLabels(page: Page): Promise<string[]> {
  return page
    .locator('aside ul[aria-label="Recent activity"] li')
    .evaluateAll((rows) =>
      // The first <p> of a row is its label; the second is the detail line.
      rows.map((row) => row.querySelector("p")?.textContent?.trim() ?? ""),
    );
}

test.describe("Activity page and the unseen badge", () => {
  test("the page groups what the sidebar lists, newest first", async ({
    page,
  }) => {
    await page.goto("/dashboard/activity");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Activity");

    const railLabels = await railFeedLabels(page);
    expect(railLabels.length).toBeGreaterThan(0);

    // Every group says how its latest item went, in words — the icon is not
    // a colour-only signal.
    const rows = groupRows(page);
    const rowCount = await rows.count();
    expect(rowCount).toBeGreaterThan(0);
    const kinds = await page
      .getByRole("main")
      .getByRole("img")
      .evaluateAll((icons) =>
        icons.map((icon) => icon.getAttribute("aria-label") ?? ""),
      );
    expect(kinds.length).toBe(rowCount);
    for (const name of kinds) {
      expect(name).toMatch(
        /^(payment|webhook|subscriber), (completed|pending|failed|blocked|closed)$/,
      );
    }

    // The same items, from the same reader, folded into groups ordered by
    // their newest item: the rail's N newest items therefore sit in the
    // page's first N groups. Open each in turn and read what it holds.
    const held: string[] = [];
    for (let i = 0; i < Math.min(rowCount, railLabels.length); i++) {
      const expander = rows
        .nth(i)
        .getByRole("button", { name: /^Expand activity for / });
      await expect(async () => {
        await expander.click();
        await expect(openTimeline(page)).toHaveCount(1, { timeout: 1_000 });
      }).toPass({ timeout: 10_000 });
      held.push(
        ...(await openTimeline(page).getByRole("link").allTextContents()),
      );
    }
    for (const label of railLabels) expect(held).toContain(label);
  });

  test("a group opens with pointer, Enter and Space, one at a time", async ({
    page,
    request,
  }) => {
    // Two checkouts of this test's own: each order's payment and the
    // deliveries its capture emits form one group.
    const first = await capturedOrder(request);
    const second = await capturedOrder(request);
    await page.goto("/dashboard/activity");

    const rowFor = (orderId: string) =>
      page.locator(`tbody tr[aria-label="Activity for payment ${orderId}"]`);
    const expanderFor = (orderId: string) =>
      rowFor(orderId).getByRole("button", {
        name: new RegExp(`^(Expand|Collapse) activity for payment ${orderId}$`),
      });
    const row = rowFor(first);
    const expander = expanderFor(first);
    await expect(row).toHaveCount(1);
    await expect(expander).toHaveAttribute("aria-expanded", "false");

    // Pointer, on the chevron. Retried until React has hydrated: a click
    // before then does nothing.
    await expect(async () => {
      await expander.click();
      await expect(expander).toHaveAttribute("aria-expanded", "true", {
        timeout: 1_000,
      });
    }).toPass({ timeout: 10_000 });
    await expect(expander).toHaveAccessibleName(
      `Collapse activity for payment ${first}`,
    );

    // The payment and its deliveries, oldest first, each linking out.
    const timeline = page.getByRole("list", {
      name: `Activity for payment ${first}, oldest first`,
    });
    const entries = timeline.getByRole("listitem");
    expect(await entries.count()).toBeGreaterThanOrEqual(2);
    await expect(entries.first()).toContainText(`Payment ${first}`);
    await expect(entries.filter({ hasText: /^Webhook/ })).not.toHaveCount(0);
    const times = await timeline
      .locator("time")
      .evaluateAll((nodes) =>
        nodes.map((node) => Date.parse(node.getAttribute("datetime") ?? "")),
      );
    expect(times).toEqual([...times].sort((a, b) => a - b));
    await expect(timeline.getByRole("link", { name: first })).toHaveAttribute(
      "href",
      "/dashboard/payments",
    );

    // Pointer, on the row itself (not its link), closes it again.
    await row.getByRole("cell").nth(2).click();
    await expect(expander).toHaveAttribute("aria-expanded", "false");
    await expect(openTimeline(page)).toHaveCount(0);

    // Keyboard, on the row: Enter opens, Space closes.
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(expander).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press(" ");
    await expect(expander).toHaveAttribute("aria-expanded", "false");

    // Keyboard, on the chevron: Space opens, Enter closes, and the focus
    // ring is visible while it does.
    await expander.focus();
    await page.keyboard.press(" ");
    await expect(expander).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Enter");
    await expect(expander).toHaveAttribute("aria-expanded", "false");
    await expect(expander).toHaveCSS("outline-style", "solid");

    // One at a time: opening the second closes the first.
    await expander.click();
    await expect(expander).toHaveAttribute("aria-expanded", "true");
    await expanderFor(second).click();
    await expect(expanderFor(second)).toHaveAttribute("aria-expanded", "true");
    await expect(expander).toHaveAttribute("aria-expanded", "false");
    await expect(openTimeline(page)).toHaveCount(1);
  });

  test("the sidebar feed rows carry a type icon with an accessible name", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    const icons = page
      .locator('aside ul[aria-label="Recent activity"]')
      .getByRole("img");
    const names = await icons.evaluateAll((found) =>
      found.map((icon) => icon.getAttribute("aria-label") ?? ""),
    );
    expect(names.length).toBe((await railFeedLabels(page)).length);
    for (const name of names) {
      expect(name).toMatch(/^(payment|webhook|subscriber), \w+$/);
    }
  });

  test("the Overview's activity panel is the same feed, live", async ({
    page,
  }) => {
    await page.goto("/dashboard");

    // Third panel, beside Recent Payments and Webhook Events. It reads the
    // same builder as the rail and the page, so a developer never has to
    // reconcile three answers about what just happened.
    const panel = page.locator(
      '[data-testid="overview-panel"][data-label="Activity"]',
    );
    await expect(panel).toBeVisible();

    const railLabels = await railFeedLabels(page);
    const panelLabels = await panel
      .getByRole("listitem")
      .evaluateAll((rows) =>
        rows.map((row) => row.querySelector("p")?.textContent?.trim() ?? ""),
      );
    expect(panelLabels.length).toBeGreaterThan(0);
    expect(railLabels.slice(0, panelLabels.length)).toEqual(panelLabels);

    // Live, without a reload: the panel is server rendered, so it moves on
    // the same SSE nudge the rail's feed does rather than on a poll of its
    // own. An order captured through the emulator is the cheapest real
    // event that proves it. The assertion is that the item ARRIVES, not
    // that it leads: a capture also delivers webhooks, and which the merge
    // puts first is the feed's business, not this test's. The payment's
    // line is the one with an amount: CHECKOUT.ORDER.COMPLETED names the
    // order too (#1267), and its webhook line carries none.
    const orderId = await capturedOrder(page.request, { amount: "31.00" });
    await expect(
      panel
        .getByRole("listitem")
        .filter({ hasText: orderId, has: page.getByTestId("activity-amount") }),
    ).toHaveCount(1, { timeout: 15_000 });
  });

  test("a payment's line shows its own currency, and a narrow row never cuts the amount (#987)", async ({
    page,
  }) => {
    const orderId = await capturedOrder(page.request, {
      amount: "31.00",
      currency: "EUR",
    });
    await page.goto("/dashboard");

    const rail = page.locator('aside ul[aria-label="Recent activity"]');
    const panel = page.locator(
      '[data-testid="overview-panel"][data-label="Activity"]',
    );
    // The customer is the label the Payments list uses (customerLabelFor,
    // #1003): the emulator's buyer has an email and no name.
    // The payment's line, not the CHECKOUT.ORDER.COMPLETED webhook line
    // that names the same order (#1267): only a payment carries an amount.
    for (const surface of [rail, panel]) {
      await expect(
        surface.getByRole("listitem").filter({
          hasText: orderId,
          has: page.getByTestId("activity-amount"),
        }),
      ).toContainText("buyer@personal.example.com · €31.00");
    }

    // The rail is 224px wide, so a customer name and a three-digit amount
    // with its cents do not both fit: the customer is what gives way. Every
    // amount on both surfaces must end inside its line, unclipped.
    const amounts = page.getByTestId("activity-amount");
    expect(await amounts.count()).toBeGreaterThan(0);
    const clipped = await amounts.evaluateAll((spans) =>
      spans
        .filter((span) => {
          const line = span.parentElement;
          if (!line) return true;
          return (
            span.scrollWidth > span.clientWidth ||
            span.getBoundingClientRect().right >
              line.getBoundingClientRect().right + 0.5
          );
        })
        .map((span) => span.parentElement?.textContent ?? ""),
    );
    expect(clipped, "these amounts are cut off in their row").toEqual([]);
  });

  test("the badge counts new items, clears on the visit, and stays clear while the page is open", async ({
    page,
    request,
  }) => {
    // Start from "seen": whatever earlier specs left in the feed is history.
    await page.goto("/dashboard/activity");
    await expect(activityRow(page)).toHaveText("Activity");

    // The badge counts what was ingested strictly AFTER that visit, which
    // needs a clock that moves. PW_PR_EVIDENCE=1 freezes every server's, so
    // time is let pass explicitly; in a normal run this does nothing (#990).
    await advanceEvidenceClock(page, 1_000);

    // A Test Lab order, fired from somewhere else — a payment row and the
    // webhook deliveries its capture emits, all ingested now.
    await page.goto("/dashboard/payments");
    await capturedOrder(request);

    await page.goto("/dashboard/payments");
    await expect(activityRow(page)).toHaveText(/^Activity\d+ unseen$/);

    // Opening the page clears it — without a navigation: the page marks the
    // feed seen and the rail re-reads the count it already listens for.
    await page.goto("/dashboard/activity");
    await expect(activityRow(page)).toHaveText("Activity");

    // …and a further order lands in the feed WITHOUT badging it, because the
    // developer is looking at the rows as they arrive. Ingested after the
    // visit's mark in evidence mode too, so the open page has to re-mark it.
    await advanceEvidenceClock(page, 1_000);
    const second = await capturedOrder(request);
    await expect(page.getByRole("main")).toContainText(second.slice(0, 8), {
      timeout: 15_000,
    });
    await expect(activityRow(page)).toHaveText("Activity");
  });

  test("an order ingested before the live stream connects still reaches the open page (#1067)", async ({
    page,
    request,
  }) => {
    // A tab's stream connects only after its page has rendered and hydrated.
    // On a loaded machine that gap is seconds wide, and an order captured in
    // it used to announce itself to nobody: the open page never showed it.
    // Held open here on purpose, so the order lands inside the gap every
    // time instead of once in a full gate run.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const isStream = (url: URL) =>
      url.pathname === "/api/paypal-emulator/stream";
    await page.route(isStream, async (route) => {
      await held;
      await route.continue();
    });

    await page.goto("/dashboard/activity");
    await expect(
      page.getByRole("heading", { level: 1, name: "Activity" }),
    ).toBeVisible();

    // Captured, and its webhook announced, while nothing is listening. The
    // feed's own route says when the announcement has happened: the bus is
    // told right after the delivery is stored.
    const orderId = await capturedOrder(request);
    const captureId = orderId.replace(/^ORD-/, "CAP-");
    await expect
      .poll(async () => {
        const feed = (await (
          await request.get("/api/paypal-emulator/activity")
        ).json()) as { items: ActivityItem[] };
        return feed.items.some(
          (item) => item.kind === "webhook" && item.sub === captureId,
        );
      })
      .toBe(true);
    await expect(page.getByRole("main")).not.toContainText(orderId);

    // The stream connects late, compares the version the page was rendered
    // at, and sends the refresh this tab missed.
    const connected = page.waitForResponse((res) =>
      isStream(new URL(res.url())),
    );
    release();
    await connected;
    await expect(page.getByRole("main")).toContainText(orderId);
  });

  test("no other nav row grows an unseen count", async ({ page }) => {
    // Fresh activity in the feed, so this runs in the state where its unseen
    // badge exists. Health may also contain a number, but its label names a
    // pass/warn/fail verdict rather than pretending a third feed arrived.
    await page.goto("/dashboard");
    // Every row on screen, so a count hiding in a folded section is read too.
    for (const group of collapsibleNavGroups) {
      await unfoldNavGroup(page.locator("aside"), group);
    }

    const rows = await page
      .locator("aside nav")
      .getByRole("link")
      .evaluateAll((links) =>
        links.map((link) => link.textContent?.trim() ?? ""),
      );
    // The rail renders every page in the shared list (#155 derives the same
    // way): a row missing here would make the rest of this vacuous.
    expect(rows.length).toBe(navItems.length);

    for (const row of rows) {
      if (row.startsWith("Activity") || row.startsWith("Health")) continue;
      expect(row, `${row} must not carry a count`).not.toMatch(/\d/);
    }
    // Health's own chip, by the text a reader sees: a verdict or one of the
    // two stateless answers. Located by text rather than by how the chip
    // hides its label from the accessibility tree.
    await expect(
      page
        .locator("aside nav")
        .getByRole("link", { name: /^Health/ })
        .getByText(/^(?:Checking|Unknown|\d+ (?:pass|warn|fail))$/),
    ).toBeVisible();
  });

  test("the page pages groups, and its rows link out to the record", async ({
    page,
  }) => {
    await page.goto("/dashboard/activity");

    // The pager names the total it is paging through, whether or not there
    // is a second page to go to. It counts groups: a page never splits one.
    await expect(
      page.getByRole("navigation", { name: "groups pagination" }),
    ).toBeVisible();

    // The first row's link is the real, middle-clickable way out.
    const firstLink = groupRows(page)
      .first()
      .getByRole("cell")
      .nth(1)
      .getByRole("link");
    const href = await firstLink.getAttribute("href");
    expect(href).toMatch(/^\/dashboard\/(payments|webhooks|subscriptions)\b/);
    await firstLink.click();
    await waitForSoftNavigation(
      page,
      (url) => `${url.pathname}${url.search}` === href,
    );
  });
});
