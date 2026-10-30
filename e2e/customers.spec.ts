import { test, expect } from "./support/coverage-fixture";
import { SAMPLE_EMAILS, SAMPLE_EVENTS } from "@/lib/sample-ids";
import { waitForSoftNavigation } from "./support/navigation";

test.describe("Customers", () => {
  test("lists customers derived from orders + subscribers", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers");
    await expect(
      page.getByRole("link", { name: SAMPLE_EMAILS.chen, exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/\d+ customers/)).toBeVisible();
  });

  test("rows open the customer profile — by mouse and by keyboard", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers");
    // #24: the row is a focusable row with an accessible name, not a
    // <tr role="link">; the real link is the email cell inside it.
    const row = page.getByRole("row", {
      name: `Open customer ${SAMPLE_EMAILS.chen}`,
    });
    await row.focus();
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, /\/dashboard\/customers\/sarah\.chen/);
    await expect(page.getByText(SAMPLE_EMAILS.chen).first()).toBeVisible();
  });

  test("every webhook entry on the timeline links to its delivery in the drawer (#1261)", async ({
    page,
  }) => {
    await page.goto(
      `/dashboard/customers/${encodeURIComponent(SAMPLE_EMAILS.chen)}`,
    );
    // A webhook entry is named by its event type.
    const webhookLinks = page.getByRole("link", {
      name: /^[A-Z_]+(\.[A-Z_]+)+$/,
    });
    await expect(webhookLinks.first()).toBeVisible();
    const hrefs = await webhookLinks.evaluateAll((links) =>
      links.map((link) => link.getAttribute("href") ?? ""),
    );
    for (const href of hrefs) {
      expect(href).toMatch(/^\/dashboard\/webhooks\?event=[^&]+$/);
    }
    const capture = `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`;
    expect(hrefs).toContain(capture);

    await webhookLinks.nth(hrefs.indexOf(capture)).click();
    await waitForSoftNavigation(
      page,
      (url) => url.searchParams.get("event") === SAMPLE_EVENTS.captureCompleted,
    );
    await expect(page.getByRole("dialog")).toContainText(
      SAMPLE_EVENTS.captureCompleted,
    );
  });

  test("a vanished customer redirects to the list with a notice", async ({
    page,
  }) => {
    await page.goto("/dashboard/customers/ghost%40nowhere.example");
    // A 307 that goto follows. While the page streamed under a
    // dashboard-wide loading.tsx (until #1200) it was a second load after the
    // one goto waited for (a meta refresh Next turns into
    // location.replace()), so it is waited for, not asserted (#930): a
    // loader added above this page later brings that shape back.
    await page.waitForURL(/\/dashboard\/customers\?missing=/);
  });
});

// #1223: Logs and Events across the customer's records, and no Resource
// JSON, because PayPal has no customer resource.
test.describe("Customer object tabs", () => {
  test("Events lists the deliveries about the customer's records, and the page says why there is no JSON", async ({
    page,
  }) => {
    const href = `/dashboard/customers/${encodeURIComponent(SAMPLE_EMAILS.chen)}`;
    await page.goto(href);
    await expect(
      page.getByText(/^PayPal has no customer resource/),
    ).toBeVisible();
    const tabs = page.getByRole("tablist", { name: "Customer views" });
    await expect(tabs.getByRole("tab")).toHaveText([
      "Overview",
      "Logs",
      "Events",
    ]);

    await tabs.getByRole("tab", { name: "Events" }).click();
    await waitForSoftNavigation(page, /\?tab=events$/);
    await expect(
      page.getByRole("link", { name: "PAYMENT.CAPTURE.COMPLETED" }).first(),
    ).toHaveAttribute("href", /^\/dashboard\/webhooks\?event=/);

    await tabs.getByRole("tab", { name: "Logs" }).click();
    await waitForSoftNavigation(page, /\?tab=logs$/);
    await expect(
      page.getByRole("heading", { name: "Recorded API calls" }),
    ).toBeVisible();

    // A tab this page does not have opens the Overview.
    await page.goto(`${href}?tab=json`);
    await expect(tabs.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });
});
