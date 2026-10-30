import { test, expect } from "./support/coverage-fixture";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * The sync chip (#73 §2.7.4) — the control every sync a person asks for
 * starts from, and until now asserted to exist and nothing more. It is no
 * longer the only way rows reach the payments table: since #326 the
 * recording proxy writes an order it watched pass through, and the
 * buyer-approval return writes one it fetched, both without a sync and both
 * marked as observations (e2e/sandbox-mode.spec.ts covers that arc, which
 * needs a PayPal that answers). Since #334 a verified capture event confirms
 * a payment the same way, and the chip itself refreshes overdue plans and
 * webhook endpoints when its tab comes back into view
 * (e2e/dashboard-freshness.spec.ts). What the chip owns is every sync a
 * person asks for, and the decision to start the automatic ones.
 *
 * Offline behaviour lives here: the chip's own copy, the full-sync action
 * (which reseeds the samples rather than calling PayPal), the per-type
 * buttons being refused in offline mode, the two ways the panel closes, and
 * the automatic refresh never firing on the emulator.
 * The credentialed half — a per-type sync that actually syncs, and the error
 * banner — is in sandbox-mode.spec.ts, since neither is reachable without
 * credentials.
 *
 * @action syncAll
 */

test.describe("Sync indicator, offline", () => {
  test("the chip says the data is samples, not a fresh sync", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const chip = page.getByRole("button", { name: /Sample data/ });
    // Offline is its own state — the chip names the sample data rather than a
    // relative sync time, and never the green "synced recently" chip. The
    // tooltip is matched loosely, on the subject rather than on the sentence:
    // pinning the full copy made this fail on wording edits that changed no
    // behaviour.
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute("title", /sample data/i);
  });

  test("the full-sync action reloads the samples and refreshes the panel", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await page.getByRole("button", { name: /Sample data/ }).click();

    const panel = page.getByText("Data source & sync", { exact: true });
    await expect(panel).toBeVisible();

    // No credentials on this server, so the honest label is "Reload samples",
    // not the switch action — the copy is the promise about what the click
    // does, and there is nowhere to switch to.
    const reload = page.getByRole("button", { name: "Reload samples" });
    await expect(reload).toBeVisible();

    await reload.click();

    // It finishes and re-reads status: the row stops saying "Syncing…" and the
    // chip still names the source. Asserted on the chip rather than on any
    // "Sample data" text: the Overview's scope line renders the same words, so
    // a bare text match would pass without the chip being there at all.
    await expect(
      page.getByRole("button", { name: "Reload samples" }),
    ).toBeEnabled({ timeout: 30_000 });
    await expect(
      page.getByRole("button", { name: /Sample data/ }),
    ).toBeVisible();
    // Nothing failed, so no error banner appeared.
    await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
  });

  test("per-type sync is refused in offline mode, and says why", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    await page.getByRole("button", { name: /Sample data/ }).click();

    const perType = page.getByRole("button", { name: "Sync", exact: true });
    await expect(perType.first()).toBeDisabled();
    // Disabled is the contract; the refusal sentence in the tooltip is copy.
    await expect(perType.first()).toHaveAttribute("title", /sandbox/);
    // All four data types are listed, each with its own button.
    await expect(perType).toHaveCount(4);
  });

  test("the panel closes on an outside click and on Escape", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const chip = page.getByRole("button", { name: /Sample data/ });

    await chip.click();
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    // useOutsideClick: a mousedown anywhere that isn't the panel closes it.
    // The rail's "Build & test" group label, rather than the first <h1>: the
    // header's own truncated title is gone (#94), so that is now the page's
    // block-level <h1>, whose centre, where a click lands, sits under this
    // right-aligned panel. The label is inert (no navigation, and unlike the
    // Resources and Observe headings it folds nothing, #1021) and outside
    // <main>, so it is also immune to a refresh re-rendering the page under
    // the pointer.
    await page
      .locator("aside")
      .getByText("Build & test", { exact: true })
      .click();
    await expect(chip).toHaveAttribute("aria-expanded", "false");

    await chip.click();
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(chip).toHaveAttribute("aria-expanded", "false");
    // Escape hands focus back to the chip that opened the panel.
    await expect(chip).toBeFocused();
  });

  test("the panel links to Settings for the sync window", async ({ page }) => {
    await page.goto("/dashboard");
    await page.getByRole("button", { name: /Sample data/ }).click();
    await expect(page.getByText(/Window: last \d+ days/)).toBeVisible();
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await waitForSoftNavigation(page, /\/dashboard\/settings/);
  });
});

test.describe("Automatic refresh on the emulator (#334)", () => {
  test("a tab coming back makes no automatic sync request", async ({
    page,
  }) => {
    // This server's PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS is 0, so every stamped type is
    // due: the only thing that can keep the chip from asking is its refusal
    // to call PayPal on its own while the emulator is answering. Server
    // Actions travel as POSTs carrying a Next-Action header, which is how an
    // automatic sync would show up here.
    const actionPosts: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.headers()["next-action"]) {
        actionPosts.push(req.url());
      }
    });
    await page.goto("/dashboard");
    await expect(
      page.getByRole("button", { name: /Sample data/ }),
    ).toBeVisible();
    // Only what the returns cause is counted: anything the page itself
    // posts while loading is not the chip's doing.
    await page.waitForLoadState("networkidle");
    actionPosts.length = 0;

    for (const state of ["hidden", "visible", "hidden", "visible"] as const) {
      await page.evaluate((next) => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => next,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, state);
    }
    await page.waitForLoadState("networkidle");

    expect(actionPosts).toEqual([]);
  });
});
