import { createClient } from "@libsql/client";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { waitForSoftNavigation } from "./support/navigation";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";

const DATA_DIR = E2E_DATA_DIRS.offline;
const ILLUSTRATIVE_NOTICE =
  "Synthetic reference. It did not come from your application or PayPal sandbox.";

async function countJourneyRows(): Promise<number> {
  const db = createClient({ url: `file:${DATA_DIR}/offline.db` });
  try {
    const result = await db.execute("SELECT COUNT(*) AS n FROM journeys");
    return Number(result.rows[0]?.n ?? 0);
  } finally {
    db.close();
  }
}

test.describe("Illustrative journey references", () => {
  test("keeps three labeled examples separate from an empty recordings state", async ({
    page,
  }) => {
    await page.goto("/dashboard/journeys");
    const main = page.getByRole("main");

    await expect(
      main.getByRole("heading", { name: "No journeys recorded yet" }),
    ).toBeVisible();
    await expect(
      main.getByRole("heading", { name: "Example journeys" }),
    ).toBeVisible();

    for (const name of [
      "Successful checkout",
      "Capture rejected",
      "Webhook retry recovered",
    ]) {
      const link = main.getByRole("link", { name: new RegExp(`^${name}`) });
      await expect(link).toContainText("Illustrative example");
      await expect(link).toContainText(ILLUSTRATIVE_NOTICE);
    }

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/journeys with illustrative examples",
    );
  });

  test("opens each read-only example on the event that needs attention", async ({
    page,
  }) => {
    const before = await countJourneyRows();

    await page.goto("/dashboard/journeys/examples/successful-checkout");
    await expect(
      page.getByRole("heading", { level: 1, name: "Successful checkout" }),
    ).toBeVisible();
    await expect(page.getByText("Illustrative example")).toBeVisible();
    await expect(
      page.getByText(ILLUSTRATIVE_NOTICE, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /^Handler accepted,.*status 200/ }),
    ).toHaveAttribute("aria-current", "true");
    await expect(
      page.getByRole("link", { name: "Record with the example store" }),
    ).toHaveAttribute("href", "/dashboard/journeys/record?source=example");
    await expect(
      page.getByText(
        "Run the bundled example store against the local emulator, or switch PayPal Emulator's target to PayPal sandbox before recording.",
      ),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "successful illustrative journey",
    );

    // Keyboard-only selection through the accessible table uses one tab stop,
    // arrow navigation and Enter, then drives the same selected step.
    const tableToggle = page.getByRole("button", {
      name: "Show the trace as a table",
    });
    await tableToggle.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    const firstRow = page.getByRole("row", { name: /^Create order,/ });
    await expect(firstRow).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("row", { name: /^Capture order,.*selected$/ }),
    ).toBeFocused();
    await expect(
      page.getByRole("region", { name: "Capture completed or failed" }),
    ).toBeVisible();

    await page
      .getByRole("link", { name: "Record with the example store" })
      .click();
    await waitForSoftNavigation(
      page,
      /\/dashboard\/journeys\/record\?source=example$/,
    );
    await expect(
      page.getByRole("radio", { name: /Example store/ }),
    ).toBeChecked();
    await expect(
      page.getByRole("button", { name: "Start recording" }),
    ).toBeVisible();
    expect(await countJourneyRows()).toBe(before);

    await page.goto("/dashboard/journeys/examples/capture-rejected");
    await expect(
      page.getByRole("button", { name: /^Capture rejected,.*status 422/ }),
    ).toHaveAttribute("aria-current", "true");
    await expect(
      page.getByText("No money moved", { exact: false }),
    ).toBeVisible();
    const scenarios = page.getByRole("link", { name: "Run failure scenarios" });
    await expect(scenarios).toHaveAttribute(
      "href",
      "/dashboard/sandbox?tab=scenarios#journey-failure-recovery",
    );
    await expect(
      page.getByText(
        "Test Lab creates local-emulator evidence. It does not validate PayPal sandbox or your checkout UI.",
      ),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "rejected capture illustrative journey",
    );

    await scenarios.click();
    await waitForSoftNavigation(
      page,
      /\/dashboard\/sandbox\?tab=scenarios#journey-failure-recovery$/,
    );
    const failureScenario = page.locator('[data-journey="failure-recovery"]');
    await expect(failureScenario).toContainText(
      "Declines, retries, and recovery",
    );
    await expect(
      failureScenario.getByRole("button", {
        name: "Run journey: Declines, retries, and recovery",
      }),
    ).toBeVisible();
    await expect(failureScenario.getByText("Done. See Orders")).toHaveCount(0);

    await page.goto("/dashboard/journeys/examples/webhook-retry-recovered");
    await expect(
      page.getByRole("button", { name: /^Handler accepted,.*status 200/ }),
    ).toHaveAttribute("aria-current", "true");
    await expect(page.getByText("7.0 s", { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        "No run action is available because PayPal Emulator does not yet have a deterministic handler that fails once and then accepts a manual retry.",
      ),
    ).toBeVisible();
    await expect(
      page
        .getByRole("main")
        .locator("header")
        .getByRole("link", { name: /record|run/i }),
    ).toHaveCount(0);
    await expectNoSeriousA11yViolations(
      page,
      "recovered webhook retry illustrative journey",
    );

    expect(await countJourneyRows()).toBe(before);
  });

  test("does not let an unknown example id fall through to recorded history", async ({
    page,
  }) => {
    await page.goto("/dashboard/journeys/examples/not-an-example");
    await expect(page.getByText(/does not exist|doesn't exist/i)).toBeVisible();
    await expect(page.getByText("Integration trace")).toHaveCount(0);
  });
});
