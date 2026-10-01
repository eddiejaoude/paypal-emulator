import { test, expect } from "./support/coverage-fixture";
import { MODE_LABEL } from "@/lib/mode-copy";

/**
 * The two onboarding pages no spec ever opened (#73 §2.5): the Connect wizard
 * — three step tabs, three client flavours, and the copy buttons that are the
 * whole point of a page made of code samples — and the Sandbox Accounts page,
 * which exists to say the honest thing (PayPal has no REST endpoint for test
 * accounts) rather than render an empty list.
 */

test.describe("Connect wizard", () => {
  test("every step tab selects its own panel", async ({ page }) => {
    await page.goto("/dashboard/connect");
    await expect(
      page.getByRole("heading", { level: 1, name: "Connect your app" }),
    ).toBeVisible();

    // Offline is what this server is, and the wizard must say so rather than
    // implying an account is already wired up. Scoped to <main> and exact:
    // the sidebar's API-target badge and its pin reason carry the same words
    // (#298 named both controls after the target). The label comes from
    // lib/mode-copy so it cannot drift from the pill it asserts; the wording
    // this line used to carry, "Offline · emulator running", outlived #298.
    await expect(
      page.getByRole("main").getByText(MODE_LABEL.offline, { exact: true }),
    ).toBeVisible();

    const tabs = page.getByRole("tablist", { name: "Connect steps" });
    const steps: Array<[string, string]> = [
      ["1. Connect your app", "Set up your PayPal client"],
      ["2. Receive webhooks", "Receive webhooks locally"],
      ["3. Switch to sandbox", "Switch to PayPal's sandbox"],
    ];
    for (const [tabName, heading] of steps) {
      const tab = tabs.getByRole("tab", { name: tabName });
      await tab.click();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      // The selected step's panel is the one this tab points at. (Step 1
      // nests its own client-flavour tabpanel, so the panel is identified by
      // its heading rather than by counting panels.)
      await expect(
        page.getByRole("tabpanel").filter({ hasText: heading }),
      ).toBeVisible();
    }
  });

  test("the arrow keys move between step tabs, selection following focus", async ({
    page,
  }) => {
    await page.goto("/dashboard/connect");
    const tabs = page.getByRole("tablist", { name: "Connect steps" });
    const first = tabs.getByRole("tab", { name: "1. Connect your app" });
    await first.click();
    await first.press("ArrowRight");

    const second = tabs.getByRole("tab", { name: "2. Receive webhooks" });
    await expect(second).toHaveAttribute("aria-selected", "true");
    await expect(second).toBeFocused();
  });

  test("each client flavour shows its own sample", async ({ page }) => {
    await page.goto("/dashboard/connect");
    const flavours = page.getByRole("tablist", { name: "Client flavour" });

    await flavours.getByRole("tab", { name: "Official SDK" }).click();
    await expect(
      page.getByText("lib/paypal.ts", { exact: true }),
    ).toBeVisible();
    // The SDK has no base URL, so its offline path is the preload (#308):
    // the file itself, and the start line that aims it at Studio's proxy.
    await expect(
      page.getByText("studio-redirect.mjs", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator("div")
        .filter({
          has: page.getByText("terminal", { exact: true }),
          hasText: "npm run dev",
        })
        .last(),
    ).toContainText("/api/paypal NODE_OPTIONS=--import=./studio-redirect.mjs");

    await flavours.getByRole("tab", { name: "Fetch client (offline)" }).click();
    await expect(
      page.getByText("lib/paypal-offline.ts", { exact: true }),
    ).toBeVisible();
    // The offline flavour is the one that needs no account, so it is also the
    // one that has to show the emulator base URL.
    await expect(page.getByText(".env", { exact: true })).toBeVisible();

    await flavours.getByRole("tab", { name: "Server Action" }).click();
    await expect(
      page.getByText("app/checkout/actions.ts", { exact: true }),
    ).toBeVisible();
  });

  test("Copy puts the sample on the clipboard, not just a label", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/connect");

    // Step 2's forward-URL block: the one snippet a developer must paste into
    // their own .env for webhooks to arrive at all.
    await page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { name: "2. Receive webhooks" })
      .click();

    const block = page
      .locator("div")
      .filter({ has: page.getByText(".env (Studio)", { exact: true }) })
      .last();
    await block.getByRole("button", { name: "Copy" }).click();
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();

    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toContain("STUDIO_FORWARD_URL=");
  });
});

test.describe("Sandbox Accounts page", () => {
  test("says where accounts live instead of rendering an empty list", async ({
    page,
  }) => {
    await page.goto("/dashboard/accounts");
    await expect(
      page.getByRole("heading", { level: 1, name: "Sandbox Accounts" }),
    ).toBeVisible();

    // The honest claim: no REST endpoint, so a link to the portal.
    await expect(page.getByText(/Developer Dashboard/).first()).toBeVisible();
    await expect(
      page.locator('a[href*="developer.paypal.com"]').first(),
    ).toBeVisible();

    // This server has no stored profile, so the page has to say Studio cannot
    // act as the sandbox app the accounts belong to — and where to fix that.
    // "No sandbox credentials" was the pre-profile wording; the notice now
    // points at the header "+", because that is where a sandbox is added and
    // there is no .env.local pair to reach for any more. It named Settings
    // for as long as that control did not ship — pointing a zero-profile
    // developer at a button that is not there is worse than pointing them one
    // click further away — and Phase 4 ships it.
    //
    // The nudge is matched with the sentence that precedes it, not on its
    // own: the layout's data-source strip carries the identical "add a
    // sandbox with + in the header" wording on this server, so the shorter
    // pattern resolved to two elements and failed strict mode.
    await expect(page.getByText("No sandbox yet")).toBeVisible();
    await expect(
      page.getByText(
        /Sandbox accounts belong to a sandbox app\. Add a sandbox with \+ in the header/,
      ),
    ).toBeVisible();
  });

  test("the sidebar link reaches the page from the dashboard", async ({
    page,
  }) => {
    // accounts/loading.tsx is deliberately NOT asserted here: its comment
    // says it covers "a live PayPal API call server-side", but the page has
    // no async work left (it only reads hasStoredCredentials(), synchronously), so
    // the skeleton has no reachable trigger — slowing the navigation down
    // delays the document rather than showing it. Flagged in the PR rather
    // than covered by a test that would pass without rendering it.
    await page.goto("/dashboard");
    await page.getByRole("link", { name: "Accounts" }).click();
    await expect(page).toHaveURL(/\/dashboard\/accounts/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Sandbox Accounts" }),
    ).toBeVisible();
  });
});
