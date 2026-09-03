import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * The headline guarantee of per-environment database files: switching modes is
 * NON-DESTRUCTIVE. Data created in one environment survives switching away and
 * back, because each environment has its own SQLite file.
 *
 * This runs against the credentialed server (project "switch", port 3998) so
 * the environment toggle is actually switchable. Switching itself never calls
 * PayPal — it just changes which file is active. The one exception is the
 * FIRST switch to a never-synced sandbox, which also runs the first sync; with
 * this server's dummy credentials that sync fails fast (401), which doubles as
 * coverage that a failed first sync leaves the switch intact.
 *
 * We assert on RENDERED content (the subscriber's email in the table), not on
 * events firing, so a regression that silently drops the row is caught.
 */

const MOCK = "/api/mock";

const badge = (page: Page) => page.getByTestId("env-badge");

/** Click the sidebar environment toggle and wait for the badge to settle. */
async function switchTo(
  page: Page,
  target: "Offline" | "Sandbox",
): Promise<void> {
  await page.getByTestId("env-toggle").click();
  await expect(badge(page)).toHaveText(target);
}

/** Create AND buyer-approve a subscription in the current (offline) mode. */
async function createSubscriber(
  request: APIRequestContext,
  email: string,
): Promise<string> {
  const res = await request.post(`${MOCK}/v1/billing/subscriptions`, {
    headers: await authed(request),
    data: { plan_id: "P-7K23456789", subscriber: { email_address: email } },
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const approve = await request.get(`${MOCK}/approve?token=${id}`);
  expect(approve.status()).toBe(200);
  return id;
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
async function ensureMode(
  page: Page,
  target: "Offline" | "Sandbox",
): Promise<void> {
  await page.goto("/dashboard");
  if ((await badge(page).innerText()) === target) return;
  await page.getByTestId("env-toggle").click();
  await expect(badge(page)).toHaveText(target, { timeout: 25_000 });
}

test.describe("Non-destructive environment switching", () => {
  test("data created offline survives a round trip to sandbox and back", async ({
    page,
    request,
  }) => {
    const email = `survivor-${Date.now()}@roundtrip.example`;

    // Boots in sandbox (credentials present). Toggle is switchable.
    await page.goto("/dashboard/subscriptions");
    await expect(badge(page)).toHaveText("Sandbox");

    // 1) Switch to Offline — non-destructive, seeds offline.db.
    await switchTo(page, "Offline");

    // 2) Create a uniquely-identifiable subscriber. It lands in offline.db
    //    because that's the active environment.
    await createSubscriber(request, email);
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText(email)).toBeVisible();

    // 3) Switch to Sandbox. sandbox.db is a DIFFERENT file — the offline
    //    subscriber must NOT appear here (proves the files are isolated, and
    //    that switching didn't migrate the row). Sandbox has never synced, so
    //    this first switch also attempts the first sync — the dummy
    //    credentials make it fail, and the switch must survive that.
    await switchTo(page, "Sandbox");
    await expect(page.getByText(/first sync failed/)).toBeVisible({
      timeout: 20_000,
    });
    await expect(badge(page)).toHaveText("Sandbox");
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText(email)).toHaveCount(0);

    // 4) Switch back to Offline. The subscriber created in step 2 must still
    //    be there — switching to sandbox and back destroyed nothing.
    await switchTo(page, "Offline");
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
    await ensureMode(page, "Sandbox");
    const before = await syncRunCount(page);

    await page.goto("/dashboard");
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText("Offline");

    // The acceptance copy, in the polite region: the confirmation and the way
    // back are one announcement.
    const announced = page.getByRole("status", { name: "Action updates" });
    await expect(announced).toContainText("Switched to Offline");
    const undo = announced.getByRole("button", { name: "Undo" });
    await expect(undo).toBeVisible();

    await undo.click();
    await expect(badge(page)).toHaveText("Sandbox");
    await expect(announced).toContainText("Restored Sandbox");

    // Undo is a flip, not a switch-and-sync: no first-sync attempt, so no
    // failure to report and no new run. The inline error is the surface a
    // first sync would have failed on.
    await expect(page.getByText(/first sync failed/)).toHaveCount(0);
    expect(await syncRunCount(page)).toBe(before);

    // Control: the same landing reached by CLICKING the toggle does sync, so
    // the count above is a live measurement rather than a number that never
    // moves. (Undo's toast is not itself undoable — one step back, no
    // ping-pong — so this walks the toggle round instead.)
    await ensureMode(page, "Offline");
    await page.getByTestId("env-toggle").click();
    await expect(badge(page)).toHaveText("Sandbox", { timeout: 25_000 });
    await expect(page.getByText(/first sync failed/)).toBeVisible({
      timeout: 20_000,
    });
    expect(await syncRunCount(page)).toBe(before + 1);
  });
});
