import type { APIRequestContext } from "@playwright/test";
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

const badge = (page: import("@playwright/test").Page) =>
  page.getByTestId("env-badge");

/** Click the sidebar environment toggle and wait for the badge to settle. */
async function switchTo(
  page: import("@playwright/test").Page,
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
