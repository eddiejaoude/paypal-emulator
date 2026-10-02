import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { approvedSubscription } from "./support/api";
import { MODE_LABEL } from "@/lib/mode-copy";

/**
 * The headline guarantee of per-environment database files: switching modes is
 * NON-DESTRUCTIVE. Data created in one environment survives switching away and
 * back, because each environment has its own SQLite file.
 *
 * This runs against the credentialed server (project "switch", port 3998) so
 * the environment toggle is actually switchable. Switching itself never calls
 * PayPal — it just changes which file is active. The calls this server does
 * make go to its own fake PayPal, which answers 401 invalid_client to every
 * token exchange: one per first-sync attempt (this sandbox never syncs
 * successfully, so every forward switch attempts it again) and one per
 * /dashboard render whose balance-card cache has lapsed — the flip
 * invalidates that cache on its own, so a forward switch costs two. The
 * failure is the point: it doubles as coverage that a failed first sync
 * leaves the switch intact (#229).
 *
 * We assert on RENDERED content (the subscriber's email in the table), not on
 * events firing, so a regression that silently drops the row is caught.
 */

const badge = (page: Page) => page.getByTestId("env-badge");

/**
 * The badge prints the API target's on-screen NAME, and this spec addresses
 * it by the identifier instead — so a rewording of the label is one edit in
 * lib/mode-copy.ts rather than thirty here, and the two can never drift.
 */
type Target = "offline" | "sandbox";
const label = (target: Target) => MODE_LABEL[target];

/** Click the sidebar API-target control and wait for the badge to settle. */
async function switchTo(page: Page, target: Target): Promise<void> {
  await page.getByTestId("env-toggle").click();
  await expect(badge(page)).toHaveText(label(target));
}

/**
 * How many sync runs the ACTIVE environment has recorded, read off Sync
 * History's own footer — the same SQL COUNT over `sync_runs` the page's
 * "Total syncs" card uses. Sync runs are per-environment (each mode has its
 * own SQLite file), so this must be read while standing in the environment
 * being measured. No API exposes the count.
 */
async function syncRunCount(page: Page): Promise<number> {
  await page.goto("/dashboard/logs");
  // Digits required: the "Total syncs" card's own sub-label ("All time ·
  // every run recorded") matches a laxer pattern.
  const footer = page.getByText(/\d+ runs? recorded/);
  await expect(footer).toBeVisible();
  const text = await footer.innerText();
  // "7 runs recorded" or "Showing the 100 most recent of 137 runs recorded".
  const total = text.match(/(\d+) runs? recorded/)?.[1];
  expect(total, `unparsable run footer: ${text}`).toBeDefined();
  return Number(total);
}

/** Put the toggle in `target` mode, tolerating a failed first sync. */
async function ensureMode(page: Page, target: Target): Promise<void> {
  await page.goto("/dashboard");
  if ((await badge(page).innerText()) === label(target)) return;
  await page.getByTestId("env-toggle").click();
  await expect(badge(page)).toHaveText(label(target), { timeout: 25_000 });
}

test.describe("Non-destructive environment switching", () => {
  test("data created offline survives a round trip to sandbox and back", async ({
    page,
    request,
  }) => {
    const email = `survivor-${Date.now()}@roundtrip.example`;

    // Boots in sandbox (credentials present). Toggle is switchable.
    await page.goto("/dashboard/subscriptions");
    await expect(badge(page)).toHaveText(MODE_LABEL.sandbox);

    // 1) Switch to Offline — non-destructive, seeds offline.db.
    await switchTo(page, "offline");

    // 2) Create a uniquely-identifiable subscriber. It lands in offline.db
    //    because that's the active environment.
    await approvedSubscription(request, { email });
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText(email)).toBeVisible();

    // 3) Switch to Sandbox. The profile's database is a DIFFERENT file — the
    //    subscriber must NOT appear here (proves the files are isolated, and
    //    that switching didn't migrate the row). Sandbox has never synced, so
    //    this first switch also attempts the first sync — the dummy
    //    credentials make it fail, and the switch must survive that.
    await switchTo(page, "sandbox");
    await expect(page.getByText(/first sync failed/)).toBeVisible({
      timeout: 20_000,
    });
    await expect(badge(page)).toHaveText(MODE_LABEL.sandbox);
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText(email)).toHaveCount(0);

    // 4) Switch back to Offline. The subscriber created in step 2 must still
    //    be there — switching to sandbox and back destroyed nothing.
    await switchTo(page, "offline");
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText(email)).toBeVisible();
  });
});

/**
 * The switch is one click, so it is also one MIS-click: the view changes
 * completely (sample data gone, the activity feed empty, the sync chip red on
 * a failed first sync) and the only way back is the badge that just did it.
 * The confirmation therefore carries the reversal — and the reversal is a
 * plain flip, never a sync: `sync_runs` on the environment being returned to
 * must not gain a row.
 *
 * @action switchToSandbox
 * @action loadMockData
 */
test.describe("Undoing an environment switch", () => {
  test("Undo restores the previous environment without a second sync", async ({
    page,
  }) => {
    // Measure from Sandbox: it is the direction that CAN sync (this server's
    // sandbox has never synced, so a forward switch always attempts the first
    // sync and its 401 records a run).
    await ensureMode(page, "sandbox");
    const before = await syncRunCount(page);

    await page.goto("/dashboard");
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText(MODE_LABEL.offline);

    // The acceptance copy, in the polite region: the confirmation and the way
    // back are one announcement. Matched on the target it landed on (the
    // shared label) rather than on the sentence — the wording is incidental,
    // and the DIRECTION is proved by the badge and by the Undo's presence.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText(label("offline"));
    const undo = announced.getByRole("button", { name: "Undo" });
    await expect(undo).toBeVisible();

    await undo.click();
    await expect(badge(page)).toHaveText(MODE_LABEL.sandbox);
    await expect(announced).toContainText(label("sandbox"));

    // Undo is a flip, not a switch-and-sync: no first-sync attempt, so no
    // failure to report and no new run. The inline error is the surface a
    // first sync would have failed on.
    await expect(page.getByText(/first sync failed/)).toHaveCount(0);
    expect(await syncRunCount(page)).toBe(before);

    // Control: the same landing reached by CLICKING the toggle does sync, so
    // the count above is a live measurement rather than a number that never
    // moves. (Undo's toast is not itself undoable — one step back, no
    // ping-pong — so this walks the toggle round instead.)
    await ensureMode(page, "offline");
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText(MODE_LABEL.sandbox, {
      timeout: 25_000,
    });
    await expect(page.getByText(/first sync failed/)).toBeVisible({
      timeout: 20_000,
    });
    expect(await syncRunCount(page)).toBe(before + 1);
  });

  /**
   * The same round trip, asserted purely on what the developer sees — and
   * deliberately ending ON the Undo rather than on a page load.
   *
   * Browser V8 coverage only reports scripts that are still alive, so a
   * document swap after an interaction erases what that interaction
   * executed: the measurement test above navigates to Sync History twice
   * after clicking, which is why every handler in env-toggle.tsx came back
   * uncovered even though the click provably worked (6/24 lines measured
   * with the trailing navigations, 15/24 without). Keep the last action of
   * this test a click.
   */
  test("the confirmation carries the way back, both directions", async ({
    page,
  }) => {
    await ensureMode(page, "sandbox");
    // Installed before the load so the toast's dismiss timer is the fake one:
    // the window it holds open is asserted below by jumping the page clock
    // past it, rather than by waiting it out for real (#535).
    await page.clock.install();
    await page.goto("/dashboard");

    const announced = page.getByRole("status", { name: "Action updates" });

    // Sandbox → Offline, then straight back through the toast.
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText(MODE_LABEL.offline);
    await expect(announced).toContainText(label("offline"));

    const undo = announced.getByRole("button", { name: "Undo" });
    // Focus holds the dismiss window open: the success window is 4s
    // (SUCCESS_DISMISS_MS, components/ui/toast.tsx), so a card that still
    // auto-dismissed would take the Undo with it once the clock passes it.
    await undo.focus();
    await page.clock.fastForward(5_000);
    await expect(undo).toBeFocused();

    // Focus leaving the card starts the window again rather than stranding
    // the toast on screen for the rest of the session.
    await page.getByTestId("env-toggle").focus();
    await expect(undo).not.toBeFocused();
    await expect(undo).toBeVisible();

    await undo.click();
    await expect(badge(page)).toHaveText(MODE_LABEL.sandbox);
    await expect(announced).toContainText(label("sandbox"));
    // One step back, no ping-pong: the Undo's own confirmation offers none.
    await expect(announced.getByRole("button", { name: "Undo" })).toHaveCount(
      0,
    );

    // Offline is one click away again, and its confirmation is undoable too —
    // the inverse copy of the pair.
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText(MODE_LABEL.offline);
    await expect(announced).toContainText(label("offline"));
    await expect(announced.getByRole("button", { name: "Undo" })).toBeVisible();

    // Escape is the keyboard route off the card, and it must not undo
    // anything: dismissing a confirmation is not reversing what it confirms.
    await announced.getByRole("button", { name: "Undo" }).press("Escape");
    await expect(badge(page)).toHaveText(MODE_LABEL.offline);

    // And the forward switch still does its first sync: this server's dummy
    // credentials 401, which the switch survives with an inline error. Last
    // action of the test on purpose (see the note above).
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText(MODE_LABEL.sandbox, {
      timeout: 25_000,
    });
    await expect(page.getByText(/first sync failed/)).toBeVisible({
      timeout: 20_000,
    });
  });
});
