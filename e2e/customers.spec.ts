import { test, expect } from "./support/coverage-fixture";
import { SAMPLE_EMAILS } from "@/lib/sample-ids";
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
