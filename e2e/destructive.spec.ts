import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { authed, MOCK } from "./support/api";
import { expectNoSeriousA11yViolations, fitToViewport } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { focusByTab } from "./support/focus";
import { DEAD_FORWARD_PORT, DEAD_FORWARD_URL } from "./support/ports";
import { settingsUrl } from "./support/settings";
import {
  MOCK_EVENT_ID_PREFIX,
  SAMPLE_EMAILS,
  SAMPLE_ORDERS,
} from "@/lib/sample-ids";
import {
  FORWARD_TARGET_ENV_LOCKED,
  shadowedTargetNotice,
} from "@/lib/mode-copy";
import { at } from "@/tests/support/at";

/**
 * The actions that are hostile to a shared database (#73 §2.4): a factory
 * reset, a mode reload, and a settings write. They ran nowhere because the
 * single-worker suite shares one PayPal Emulator — so this project gets its own server
 * and its own data dir (playwright.config.ts), and can therefore delete
 * everything and prove it.
 *
 * That server's PAYPAL_EMULATOR_FORWARD_URL also points at a port nothing binds, which
 * is the only honest way to reach the "unreachable" verdict of the header's
 * forward-target check.
 *
 * The two Settings sections it drives sit on different tabs: the sync window
 * on "Webhooks & sync", the reset on "Maintenance".
 *
 * @action resetAllData
 * @action updateSyncDays
 * @action loadMockData
 * @action sandboxFireMockWebhook
 * @route /api/paypal-emulator/webhooks
 * @route /api/paypal-emulator/webhooks/fire
 */

/** This server's data dir — its own, which is why it may delete everything. */
const DATA_DIR = E2E_DATA_DIRS.destructive;

/** This server's state file — where the data source and config actually live. */
const STATE_FILE = `${DATA_DIR}/state.json`;

interface PayPalEmulatorState {
  dataSource: "mock" | "real" | null;
  config: Record<string, string>;
}

function readState(): PayPalEmulatorState {
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as PayPalEmulatorState;
}

/** Store a unique delivery, so "it was deleted" is about a known row. */
async function storeDelivery(page: Page, id: string): Promise<void> {
  const res = await page.request.post("/api/webhooks/paypal", {
    headers: {
      "content-type": "application/json",
      "paypal-transmission-id": id,
    },
    data: {
      id,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource_type: "capture",
      resource: { id: `CAP-${id}`, status: "COMPLETED" },
    },
  });
  expect(res.status()).toBe(200);
}

test.describe("Forward target that is configured but down", () => {
  test("the health check says unreachable, not not-configured", async ({
    request,
  }) => {
    const res = await request.get("/api/health/forward-target");
    expect(res.status()).toBe(200);
    expect(await res.json()).toEqual({
      configured: true,
      url: DEAD_FORWARD_URL,
      host: `127.0.0.1:${DEAD_FORWARD_PORT}`,
      // false, not null: PayPal Emulator tried and nothing answered. Reporting this as
      // "not configured" would hide every dropped webhook.
      reachable: false,
      unverifiedBypass: false,
    });
  });

  // Precedence (#1015): this server's PAYPAL_EMULATOR_FORWARD_URL wins over a target
  // stored from Settings, and the Settings field says so and stays locked.
  // The stored value is written straight into state.json because the field
  // that would store it is the thing under test being locked; a hand-written
  // one is also exactly the case the precedence has to hold for.
  test("the environment's target wins over a stored one, and locks the Settings field", async ({
    page,
  }) => {
    const stored = "http://127.0.0.1:3000/api/webhooks/paypal";
    const state = readState();
    writeFileSync(
      STATE_FILE,
      `${JSON.stringify({ ...state, config: { ...state.config, forward_url: stored } }, null, 2)}\n`,
    );
    try {
      const res = await page.request.get("/api/health/forward-target");
      expect(await res.json()).toMatchObject({ url: DEAD_FORWARD_URL });

      await page.goto(settingsUrl("webhooks"));
      const field = page.getByLabel("Forward target URL");
      await expect(field).toBeDisabled();
      await expect(field).toHaveValue(DEAD_FORWARD_URL);
      // The reason is on screen and is the field's description, so it is
      // read with the field rather than left for a reader to find.
      // The stored target is named too: it takes over again once the
      // variable is unset, and the locked field is the one place to say so.
      await expect(field).toHaveAccessibleDescription(
        `${FORWARD_TARGET_ENV_LOCKED} ${shadowedTargetNotice(stored)}`,
      );
      await expect(page.getByText(FORWARD_TARGET_ENV_LOCKED)).toBeVisible();
      // Nothing to press: no value typed here could take effect.
      await expect(
        page.getByRole("button", { name: "Save target" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Clear target" }),
      ).toHaveCount(0);
      await expect(
        page.getByText(
          "PAYPAL_EMULATOR_FORWARD_URL in PayPal Emulator's environment",
          {
            exact: true,
          },
        ),
      ).toBeVisible();
    } finally {
      const { forward_url: _stored, ...config } = readState().config;
      writeFileSync(
        STATE_FILE,
        `${JSON.stringify({ ...readState(), config }, null, 2)}\n`,
      );
    }
  });

  // #1181: the newcomer who fires a webhook before their app is running. The
  // forward gets no answer at all, and no surface may blame the handler for
  // it or print a status nobody sent. Before the Reset cases below, which
  // delete the delivery this case reads.
  test("a delivery nothing answered reads as no answer, never as a rejection or HTTP 0", async ({
    page,
  }) => {
    // A real POST to the dead forward target (a WH-MOCK-* delivery counts).
    await page.goto("/dashboard/sandbox?tab=webhooks");
    await page
      .getByLabel("Event type")
      .selectOption("PAYMENT.CAPTURE.COMPLETED");
    await page.getByRole("button", { name: "Send mock event" }).click();
    await expect(
      page.getByText(/Your app did not answer that delivery\./),
    ).toBeVisible({ timeout: 30_000 });

    // Health warns, names the target, and never says "rejected".
    await page.goto("/dashboard/health");
    const deliveries = page.locator("div.rounded-lg.border").filter({
      has: page.getByText("Recent webhook deliveries", { exact: true }),
    });
    await expect(deliveries).toContainText(
      `got no answer from 127.0.0.1:${DEAD_FORWARD_PORT}`,
    );
    await expect(deliveries).not.toContainText("rejected by your handler");
    await expect(deliveries).toContainText("Warning");
    await expect(deliveries).not.toContainText("Fail");
    await expect(
      deliveries.getByRole("link", { name: "Check the forward target" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/settings?tab=webhooks#forward-target",
    );
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/health with a delivery nothing answered",
    );

    // The Overview headline says "No answer", not 0%, and the first-session
    // row stays to do: a target is set, and nothing has accepted a delivery.
    await page.goto("/dashboard");
    const acceptance = page.getByTestId("stat-card").filter({
      has: page.getByText("Handler Acceptance"),
    });
    await expect(acceptance).toContainText("No answer");
    await expect(acceptance).toContainText(
      /Last \d+ real deliver(y|ies) got no answer/,
    );
    await expect(acceptance).not.toContainText("%");
    const forward = page.locator(
      '[data-testid="first-session-step"][data-step="forward"]',
    );
    await expect(forward).toHaveAttribute("data-done", "false");
    await expect(forward.getByRole("link")).toHaveAccessibleName(
      "To do: Forward webhooks to your handler",
    );
    await expect(forward.getByRole("link")).toHaveAccessibleDescription(
      "A forward target is set. This ticks when your handler answers 2xx to a delivery: send one from the Test Lab.",
    );
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard with a delivery nothing answered",
    );

    // The feed's rate line is the same no-answer state, and the drawer,
    // opened from the keyboard, reads "No response" beside the transport
    // error rather than "HTTP 0".
    await page.goto("/dashboard/webhooks");
    await expect(
      page.getByText(
        /^No answer · last \d+ real deliver(y|ies) got no answer$/,
      ),
    ).toBeVisible();
    const row = page.getByRole("row", { name: /event WH-MOCK-/ }).first();
    await focusByTab(page, row);
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const noResponse = dialog.getByText("No response", { exact: true });
    await expect(noResponse).toBeVisible();
    // The transport's own words stay under it (undici reports a refused
    // connection as "fetch failed").
    await expect(
      dialog.getByText("fetch failed", { exact: true }),
    ).toBeVisible();
    await expect(dialog).not.toContainText("HTTP 0");
    // The drawer is a modal, so Tab cycles inside it: the retry, the control
    // a developer uses once their app is running, is one of its stops.
    await focusByTab(
      page,
      dialog.getByRole("button", { name: /^Retry forward/ }),
    );
    // The attempt row fades in on arrival (attempt-timeline.tsx): audited at
    // rest, not half way through the fade.
    await expect(
      noResponse.locator(
        "xpath=ancestor::div[contains(@class,'items-start')][1]",
      ),
    ).toHaveCSS("opacity", "1");
    // The axe-core workaround the drawer audits in e2e/a11y.spec.ts and
    // e2e/webhook-verify.spec.ts already use (#669): once the payload <pre>
    // runs past the fold inside the scrolling drawer body, color-contrast
    // throws instead of checking it. This audit started throwing at 1280 by
    // 720 when tailwind-merge 3.7.1 began keeping JsonBlock's
    // `leading-relaxed` beside the caller's `text-xs`, which made the payload
    // taller (#1359).
    await fitToViewport(page, dialog);
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/webhooks with the no-answer delivery's drawer open",
    );
  });
});

test.describe("Sync window", () => {
  test("saving the window persists it and the chip reflects it", async ({
    page,
  }) => {
    await page.goto(settingsUrl("webhooks"));

    const days = page.locator('input[type="number"][max="31"]');
    await days.fill("13");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();

    // Persisted server-side, not just held in the input.
    expect(readState().config.sync_days).toBe("13");

    // Every surface that quotes the window agrees with the store.
    await page.reload();
    await expect(page.locator('input[type="number"][max="31"]')).toHaveValue(
      "13",
    );
    const status = await page.request.get("/api/paypal-emulator/sync-status");
    expect(((await status.json()) as { syncDays: number }).syncDays).toBe(13);
  });

  test("a window wider than PayPal allows is clamped, in the input too", async ({
    page,
  }) => {
    await page.goto(settingsUrl("webhooks"));
    const days = page.locator('input[type="number"][max="31"]');
    // 45 days is a 400 from Transaction Search. Saving it silently while the
    // input kept showing 45 is the bug this clamp exists for.
    await days.fill("45");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    await expect(days).toHaveValue("31");
    expect(readState().config.sync_days).toBe("31");
  });
});

test.describe("Reset all data", () => {
  test("deletes this environment's rows, then the samples come back", async ({
    page,
  }) => {
    const id = `WH-DESTRUCT-${Date.now()}`;
    await page.goto("/dashboard");
    await storeDelivery(page, id);

    await page.goto("/dashboard/webhooks");
    await expect(page.getByText(id).first()).toBeVisible();

    await page.goto(settingsUrl("maintenance"));
    await page.getByRole("button", { name: "Reset all data" }).click();
    // The confirm names the environment whose file is about to be deleted.
    await expect(
      page.getByRole("alert").filter({ hasText: /This will delete the/ }),
    ).toContainText("offline environment's data");
    await page
      .getByRole("button", { name: "Yes, delete offline data" })
      .click();

    const done = page
      .getByRole("status")
      .filter({ hasText: "Offline data cleared." });
    await expect(done).toBeVisible({ timeout: 30_000 });

    // The panel names the copy the reset saved first (#1258), and the copy
    // is really there, beside the database it was taken from. `-<n>` appears
    // only when the clock repeats a stamp (the frozen evidence clock).
    const backup = /offline\.db\.\d{8}T\d{6}\.\d{3}Z(?:-\d+)?\.bak/.exec(
      (await done.textContent()) ?? "",
    )?.[0];
    expect(backup, "the done panel names a .bak file").toBeDefined();
    expect(existsSync(`${DATA_DIR}/${backup}`)).toBe(true);
    // It stays until dismissed, and the keyboard lands on the dismissal.
    const dismiss = done.getByRole("button", { name: "Dismiss" });
    await expect(dismiss).toBeFocused();
    await dismiss.click();
    await expect(
      page.getByRole("button", { name: "Reset all data" }),
    ).toBeVisible();

    // The stored delivery is gone — this is the claim the danger zone makes.
    await page.goto("/dashboard/webhooks");
    await expect(page.getByText(id)).toHaveCount(0);

    // ...and the offline sample dataset reloads, which is the other half of
    // the promise ("The sample dataset reloads automatically afterwards").
    await page.goto("/dashboard/subscriptions");
    await expect(page.getByText(SAMPLE_EMAILS.chen).first()).toBeVisible();
  });

  test("the confirm names the file it sweeps, and keeps the one it cannot attribute", async ({
    page,
  }) => {
    // Two leftovers, and the reset treats them differently on purpose.
    //
    // `live.db` needs no profile list: no profile can ever claim that name,
    // so it is swept whatever state.json says — and it holds a real
    // account's rows from a PayPal Emulator that still had live mode, which is why
    // the sweep is part of what "delete everything" means and therefore part
    // of what the confirmation has to SAY. The strip used to promise that
    // other environments were untouched while this very click removed them.
    //
    // The sandbox file is the opposite case: this server stores NO profiles,
    // so PayPal Emulator cannot tell whether that file belongs to a profile the
    // developer deleted or to one sitting in a state.json it has not read.
    // Deleting it would destroy subscribers that arrive only by webhook and
    // that PayPal has no API to hand back, so it stays and the confirm says
    // why.
    const live = `${DATA_DIR}/live.db`;
    writeFileSync(live, "rows a live sync wrote");
    writeFileSync(`${live}-wal`, "and its write-ahead log");
    const unattributed = `${DATA_DIR}/sandbox.ghost-profile.db`;
    writeFileSync(
      unattributed,
      "rows of a profile PayPal Emulator cannot place",
    );

    await page.goto(settingsUrl("maintenance"));
    await page.getByRole("button", { name: "Reset all data" }).click();

    const confirm = page
      .getByRole("alert")
      .filter({ hasText: /This will delete the/ });
    await expect(confirm).toContainText("live.db");
    await expect(confirm).not.toContainText("other environments");
    // The refusal is stated before the click, not discovered after it.
    await expect(confirm).toContainText("no sandbox profiles");

    await page
      .getByRole("button", { name: "Yes, delete offline data" })
      .click();
    await expect(page.getByText("Offline data cleared.")).toBeVisible({
      timeout: 30_000,
    });

    // Named and then actually removed, sidecar included: a write-ahead log
    // left behind still holds rows.
    expect(existsSync(live)).toBe(false);
    expect(existsSync(`${live}-wal`)).toBe(false);
    // And the one it would have had to guess about is exactly where it was.
    expect(existsSync(unattributed)).toBe(true);
  });

  test("the confirm stays accessible and wraps at 320 pixels", async ({
    page,
  }) => {
    // The strip now lists eleven categories, four kept things and the backup
    // rule, so it has to wrap on the narrowest phone width (#1258).
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(settingsUrl("maintenance"));
    await page.getByRole("button", { name: "Reset all data" }).click();

    const strip = page
      .getByRole("alert")
      .filter({ hasText: /This will delete the/ });
    await expect(strip).toContainText("health history");
    await expect(strip).toContainText("keeps the two newest copies");
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectNoSeriousA11yViolations(
      page,
      "Settings, Maintenance with the reset confirm open",
    );
    const { scrollWidth, innerWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(innerWidth);

    // Cancel: this test only reads the strip.
    await page.getByRole("button", { name: "Cancel" }).click();
  });
});

/**
 * The control routes over real HTTP (#1258): the verbs Next.js answers for
 * them, and a `seed=none` reset that a dashboard render does not undo. The
 * store-level cases are in tests/unit/reset-route.test.ts.
 */
test.describe("Control API", () => {
  test("a seed=none reset survives a dashboard render, and a plain reset seeds again", async ({
    page,
  }) => {
    expect(
      (await page.request.get("/api/paypal-emulator/reset")).status(),
    ).toBe(405);

    const empty = await page.request.post(
      "/api/paypal-emulator/reset?seed=none",
    );
    expect(empty.status()).toBe(200);
    expect(await empty.json()).toMatchObject({
      environment: "offline",
      seeded: false,
    });

    // A render, the readiness probe and an emulator request all run the
    // offline self-heal, and none of them may bring the samples back.
    await page.goto("/dashboard/payments");
    const ready = await page.request.get("/api/paypal-emulator/ready");
    expect(await ready.json()).toEqual({
      ready: true,
      mode: "offline",
      dataDir: expect.any(String),
    });
    const sampleOrder = `${MOCK}/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}`;
    const headers = await authed(page.request);
    expect((await page.request.get(sampleOrder, { headers })).status()).toBe(
      404,
    );

    const plain = await page.request.post("/api/paypal-emulator/reset");
    expect(await plain.json()).toMatchObject({ seeded: true });
    expect((await page.request.get(sampleOrder, { headers })).status()).toBe(
      200,
    );
  });

  test("the webhook routes over real HTTP: the verbs, a seeded delivery, and a fire at a dead forward target", async ({
    page,
  }) => {
    // Next answers the verb each route does not export.
    expect(
      (await page.request.post("/api/paypal-emulator/webhooks")).status(),
    ).toBe(405);
    expect(
      (await page.request.get("/api/paypal-emulator/webhooks/fire")).status(),
    ).toBe(405);

    // A plain reset seeds the samples, whatever ran before this test.
    expect(
      (await page.request.post("/api/paypal-emulator/reset")).status(),
    ).toBe(200);
    const seeded = await page.request.get(
      `/api/paypal-emulator/webhooks?limit=1&resource=${SAMPLE_ORDERS.chenCaptured}`,
    );
    expect(seeded.status()).toBe(200);
    const page1 = (await seeded.json()) as {
      events: Array<{ id: string; attempts: unknown[] }>;
      total: number;
      limit: number;
    };
    expect(page1.limit).toBe(1);
    expect(page1.events).toHaveLength(1);
    expect(at(page1.events, 0).id.startsWith(MOCK_EVENT_ID_PREFIX)).toBe(true);
    expect(page1.total).toBeGreaterThanOrEqual(1);

    // This server's forward target is a port nothing binds, so the action
    // behind the route (assertLocalRequest on a real request included)
    // delivers and records that nobody answered.
    const fired = await page.request.post(
      "/api/paypal-emulator/webhooks/fire",
      { data: { eventType: "PAYMENT.CAPTURE.COMPLETED" } },
    );
    expect(fired.status()).toBe(200);
    const answer = (await fired.json()) as {
      delivered: boolean;
      status: number | null;
      eventIds: string[];
      forwardUrl: string;
      error?: string;
    };
    expect(answer).toMatchObject({
      delivered: false,
      status: null,
      forwardUrl: DEAD_FORWARD_URL,
    });
    expect(answer.error).toMatch(/Your app did not answer that delivery/);
    expect(answer.eventIds).toHaveLength(1);

    const listed = await page.request.get(
      "/api/paypal-emulator/webhooks?type=PAYMENT.CAPTURE.COMPLETED&limit=1",
    );
    const latest = (await listed.json()) as {
      events: Array<{ id: string; attempts: Array<{ status: number | null }> }>;
    };
    expect(at(latest.events, 0).id).toBe(at(answer.eventIds, 0));
    expect(at(latest.events, 0).attempts).toEqual([
      expect.objectContaining({ status: null }),
    ]);
  });
});

test.describe("Reloading the offline samples", () => {
  test("an agent can put PayPal Emulator back on the sample data", async ({
    page,
    request,
  }) => {
    // loadMockData's other caller (the Settings confirm) needs synced data to
    // be enabled, which an offline server has none of — so this drives the
    // agent-facing path. MCP is persisted state, hence the restore.
    await page.goto("/dashboard");
    await page.getByRole("button", { name: "MCP off", pressed: false }).click();
    await expect(
      page.getByRole("button", { name: "MCP on", pressed: true }),
    ).toBeVisible();

    try {
      const res = await request.post("/api/mcp", {
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "set_mode", arguments: { mode: "offline" } },
        },
      });
      expect(res.status()).toBe(200);
      const body = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      expect(body.result.isError).toBeFalsy();
      expect(JSON.parse(at(body.result.content, 0).text)).toEqual({
        success: true,
        mode: "offline",
      });

      // The data source is recorded as mock, and the samples are there.
      expect(readState().dataSource).toBe("mock");
      await page.goto("/dashboard/subscriptions");
      await expect(page.getByText(SAMPLE_EMAILS.chen).first()).toBeVisible();
    } finally {
      await page.goto("/dashboard");
      const on = page.getByRole("button", {
        name: "MCP on",
        pressed: true,
      });
      await on.waitFor();
      await on.click();
      await page.getByRole("button", { name: "Disable MCP endpoint" }).click();
      await expect(
        page.getByRole("button", { name: "MCP off", pressed: false }),
      ).toBeVisible();
    }
  });
});
