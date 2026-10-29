import { type APIRequestContext, type Page } from "@playwright/test";
import { catalogApplyLabel } from "@/lib/catalog/present";
import {
  ENTER_SNAPSHOT_ACTION,
  LEAVE_SNAPSHOT_ACTION,
  MODE_LABEL,
  SNAPSHOT_LABEL,
  SYNC_SANDBOX_ACTION,
} from "@/lib/mode-copy";
import { test, expect } from "./support/coverage-fixture";
import { SANDBOX_FAKE_PAYPAL_URL } from "./support/ports";
import {
  expectNoSeriousA11yViolations,
  expectPageOutline,
} from "./support/axe";
import { SEEDED_PROFILE_LABEL } from "./support/seeded-profile.mjs";
import { openSyncPanel } from "./support/sync-chip";

/**
 * The sandbox snapshot (#292), end to end on a PayPal Emulator that is genuinely on
 * PayPal's sandbox, answered by the sandbox project's fake.
 *
 * What only a browser can prove: the dashboard says which app, that the data
 * is a snapshot and when it was synced, on every page; browsing it makes no
 * PayPal call at all (counted at the fake, the only PayPal this server can
 * reach); a mutation the developer presses refuses in words that name the
 * state; and leaving is one click that syncs nothing.
 *
 * Serial: one PayPal Emulator walks synced → snapshot → online, and each step is the
 * next one's precondition. It ends back on the sandbox, where it started, and
 * the first test puts it there itself rather than trusting that it is (#952).
 *
 * @action enterSandboxSnapshot
 * @action checkPayPalSandboxStatus
 */

test.describe.configure({ mode: "serial" });

interface SyncStatus {
  meta: Array<{ dataType: string; lastSynced: string | null }>;
  globalStatus: "never" | "stale" | "recent";
  mode: "offline" | "sandbox";
  snapshot: boolean;
}

async function syncStatus(request: APIRequestContext): Promise<SyncStatus> {
  const res = await request.get("/api/paypal-emulator/sync-status");
  expect(res.status()).toBe(200);
  return (await res.json()) as SyncStatus;
}

/** How many PayPal API requests the fake has answered, of any kind. */
async function paypalCalls(request: APIRequestContext): Promise<number> {
  const res = await request.get(`${SANDBOX_FAKE_PAYPAL_URL}/_requests`);
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { count: number }).count;
}

/** How many Transaction Search queries arrived: one per sync, and only then. */
async function searchCount(request: APIRequestContext): Promise<number> {
  const res = await request.get(`${SANDBOX_FAKE_PAYPAL_URL}/_searches`);
  return ((await res.json()) as unknown[]).length;
}

/** The strip every dashboard page shows while the snapshot is on. */
const strip = (page: Page) => page.getByTestId("snapshot-strip");

/**
 * Put this server online on the sandbox, the state the walk starts from,
 * whatever it was left in (#952). sandbox-mode.spec.ts runs on this server
 * just before this file and ends on the sandbox only when its last test
 * passes: a failure after that test's switch to the emulator leaves the
 * emulator selected. A failed attempt of this file leaves the snapshot on,
 * and a retry starts from there. Either way the sync below has no
 * "Sync sandbox data" to press, so one earlier failure read as three here.
 *
 * Each state is left by the control a developer would use: the strip's way
 * out of the snapshot, and the sidebar's API target off the emulator. The
 * state is read from the server rather than from the badge, which names the
 * snapshot and the mode in the same slot.
 */
async function onlineOnTheSandbox(
  page: Page,
  request: APIRequestContext,
): Promise<void> {
  await page.goto("/dashboard");
  const { mode, snapshot } = await syncStatus(request);
  if (snapshot) {
    await strip(page)
      .getByRole("button", { name: LEAVE_SNAPSHOT_ACTION })
      .click();
  } else if (mode === "offline") {
    await page.getByTestId("env-toggle").click();
  }
  await expect(page.getByTestId("env-badge")).toHaveText(MODE_LABEL.sandbox);
}

/** Pages that read stored data, plus the three that would call PayPal live. */
const BROWSED = [
  "/dashboard",
  "/dashboard/payments",
  "/dashboard/subscriptions",
  "/dashboard/webhooks",
  "/dashboard/catalog",
  "/dashboard/health",
  "/dashboard/sandbox",
];

test.beforeAll(async ({ request }) => {
  const res = await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
    data: { mode: "SUCCESS" },
  });
  expect(res.ok()).toBe(true);
});

/**
 * The request id of a sandbox token exchange PayPal answered 500, recorded
 * before the snapshot opens so the snapshot's API Requests page has a
 * failure that offers "Check PayPal status" (#1192).
 */
const OUTAGE_ID = `e2e-1192-snapshot-outage-${Date.now()}`;

test.describe("Sandbox snapshot", () => {
  test("opens from the sync menu once something is synced", async ({
    page,
    request,
  }) => {
    test.slow();
    await onlineOnTheSandbox(page, request);
    // The snapshot needs synced rows, so the walk starts with a sync of its
    // own rather than trusting whatever an earlier spec left behind.
    await openSyncPanel(page);
    await page.getByRole("button", { name: SYNC_SANDBOX_ACTION }).click();
    await expect
      .poll(async () => (await syncStatus(request)).globalStatus, {
        timeout: 60_000,
      })
      .toBe("recent");

    // A failure that may be PayPal's, recorded while online: the snapshot
    // shows it, and with it the status check that must refuse there.
    await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
      data: { mode: "TOKEN_ERROR" },
    });
    try {
      const exchange = await request.post("/api/paypal/v1/oauth2/token", {
        headers: {
          authorization: `Basic ${Buffer.from("e2e-client:e2e-secret").toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
          "paypal-request-id": OUTAGE_ID,
        },
        data: "grant_type=client_credentials",
      });
      expect(exchange.status()).toBe(500);
    } finally {
      await request.post(`${SANDBOX_FAKE_PAYPAL_URL}/_mode`, {
        data: { mode: "SUCCESS" },
      });
    }
    await page.goto("/dashboard");
    await openSyncPanel(page);
    await page.getByRole("button", { name: ENTER_SNAPSHOT_ACTION }).click();
    await expect(strip(page)).toBeVisible();
    expect((await syncStatus(request)).snapshot).toBe(true);
  });

  test("says which app, that it is a snapshot, and when it synced, on every page, with no PayPal call", async ({
    page,
    request,
  }) => {
    test.slow();
    const status = await syncStatus(request);
    const newest = status.meta
      .map((m) => m.lastSynced)
      .filter((t): t is string => t !== null)
      .reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b));

    const before = await paypalCalls(request);
    for (const path of BROWSED) {
      await page.goto(path);
      await expect(strip(page), path).toContainText(
        `${SNAPSHOT_LABEL} of ${SEEDED_PROFILE_LABEL}.`,
      );
      await expect(strip(page).locator("time"), path).toHaveAttribute(
        "datetime",
        newest,
      );
      await expect(page.getByTestId("env-badge"), path).toHaveText(
        SNAPSHOT_LABEL,
      );
    }
    // The Overview's balance card is the one read that is always fetched
    // live; in the snapshot it says so instead of calling.
    await page.goto("/dashboard");
    await expect(
      page.getByText(/Balances are fetched live rather than synced/),
    ).toBeVisible();
    expect(await paypalCalls(request)).toBe(before);
    await expectNoSeriousA11yViolations(page, "/dashboard in the snapshot");

    // The Catalog page shows the catalog itself, not a failure: the plans
    // render, the banner names the snapshot, and Apply is not offered,
    // because the comparison it acts on needs PayPal. The loop above only
    // proved the strip, which a page showing nothing but an error also has.
    await page.goto("/dashboard/catalog");
    await expect(
      page.getByRole("heading", { name: "Plans in your catalog" }),
    ).toBeVisible();
    await expect(
      page.getByText(
        `${SNAPSHOT_LABEL}: your catalog is shown without comparing it with your PayPal sandbox`,
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: catalogApplyLabel("sandbox") }),
    ).toHaveCount(0);
    expect(await paypalCalls(request)).toBe(before);

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/catalog in the snapshot",
    );
  });

  test("refuses a mutation in words that name the snapshot", async ({
    page,
    request,
  }) => {
    const before = await paypalCalls(request);

    await page.goto("/dashboard/sandbox");
    await page
      .getByRole("button", { name: "POST /v2/checkout/orders", exact: true })
      .click();
    await expect(
      page.getByText(
        /Creating a sandbox order is off in the sandbox snapshot: .* Click Go back online first\./,
      ),
    ).toBeVisible();

    // Per-type sync is not offered at all: its buttons say why instead.
    await page.goto("/dashboard");
    await openSyncPanel(page);
    const typeSync = page.getByRole("button", { name: "Sync", exact: true });
    await expect(typeSync.first()).toBeDisabled();
    await expect(
      page.getByRole("button", { name: SYNC_SANDBOX_ACTION }),
    ).toHaveCount(0);
    expect(await paypalCalls(request)).toBe(before);

    // "Check PayPal status" refuses too (#1192): the snapshot makes no
    // PayPal calls, and the refusal is read out in the button's status line.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(
      `/dashboard/requests?requestId=${encodeURIComponent(OUTAGE_ID)}`,
    );
    await page
      .getByRole("button", { name: "Expand request POST /v1/oauth2/token" })
      .click();
    const explainer = page.locator("section", {
      hasText: "What this error means",
    });
    const check = explainer.getByRole("button", {
      name: "Check PayPal status",
    });
    await check.focus();
    await page.keyboard.press("Enter");
    await expect(explainer.getByTestId("paypal-status-result")).toHaveText(
      /^Checking PayPal status is off in the sandbox snapshot: .* Click Go back online first\. PayPal sandbox status/,
    );
    await expect(explainer.getByTestId("paypal-status-result")).toHaveAttribute(
      "role",
      "status",
    );
    expect(await paypalCalls(request)).toBe(before);
  });

  test("a buyer's PayPal return lands on a page with one main and one h1", async ({
    page,
    request,
  }) => {
    const before = await paypalCalls(request);
    await page.goto("/approve?token=5O1REALORDER0003&PayerID=REALPAYER99");
    await expect(
      page.getByText(
        `PayPal Emulator is showing the ${SNAPSHOT_LABEL.toLowerCase()}`,
      ),
    ).toBeVisible();
    // /approve sits outside the dashboard layout's <main> (#670).
    await expectPageOutline(
      page,
      "/approve in the snapshot",
      "Approved at PayPal, not shown in PayPal Emulator yet",
    );
    expect(await paypalCalls(request)).toBe(before);
  });

  test("leaving is one click on the strip, and it syncs nothing", async ({
    page,
    request,
  }) => {
    const before = await syncStatus(request);
    const searches = await searchCount(request);

    await page.goto("/dashboard/payments");
    // From the keyboard, the way the strip unmounting under focus bites.
    await strip(page)
      .getByRole("button", { name: LEAVE_SNAPSHOT_ACTION })
      .press("Enter");
    await expect(strip(page)).toHaveCount(0);
    await expect(page.getByTestId("env-badge")).toHaveText(MODE_LABEL.sandbox);
    // The pressed button left with the strip; focus stands on the main
    // landmark rather than falling to <body> and the top of the page.
    await expect(page.getByRole("main")).toBeFocused();

    const after = await syncStatus(request);
    expect(after.snapshot).toBe(false);
    // Every type's last sync is exactly what it was, and Transaction Search
    // was never asked: going back online pulled nothing.
    expect(after.meta).toEqual(before.meta);
    expect(await searchCount(request)).toBe(searches);
  });
});
