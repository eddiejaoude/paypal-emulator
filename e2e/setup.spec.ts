import { readFileSync } from "node:fs";
import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { SETUP_FAKE_PAYPAL_URL } from "./support/ports";
import { SAMPLE_EMAILS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { MOCK, PROXY, mintToken } from "./support/api";

/**
 * Onboarding (#274) — the first-run gate and the four-step wizard behind it.
 *
 * This is the ONLY server in the suite that boots the way a fresh clone does:
 * zero stored credential profiles, no data source chosen, and nothing pinning
 * offline. That triple is exactly what the dashboard layout redirects on, so
 * it is the only place the wizard is reachable at all.
 *
 * Serial, and ordered deliberately. Every interesting thing the wizard does
 * moves this server OUT of the first-run state — the offline escape records a
 * data source, the save stores a profile — so the cases that need the gate
 * armed run before the ones that spend it, and the last two prove the state
 * the developer is left in:
 *
 *   1. the gate fires
 *   2. the gate is dashboard-only: the emulator, the proxy, the webhook
 *      receiver and the MCP endpoint all still answer mid-onboarding
 *   3. a pair PayPal refuses persists NOTHING and the gate still fires
 *   4. "Start offline instead" lands on a POPULATED offline dashboard
 *   5. …and the gate does not fire again, because a choice is on record
 *   6. a pair PayPal accepts reaches the success screen with its app_id
 *   7. deleting the last profile does not throw the developer back here
 *
 * Credentials are proved against this project's own fake PayPal, not the real
 * sandbox: a spec that can only pass with somebody's real sandbox app is a
 * spec that never runs in CI.
 *
 * @action saveCredentialProfile
 * @action loadMockData
 */

/** This server's state file — profiles and the data source, on disk. */
const STATE_FILE = ".studio-setup/state.json";

/** 80 unbroken characters, so the shape check passes and PayPal decides. */
const CLIENT_ID = `AeSetupClientId${"0".repeat(60)}7890`;
const SECRET = `ESetupSecret${"0".repeat(63)}1234`;

interface StudioState {
  dataSource: "mock" | "real" | null;
  config: Record<string, string>;
}

/**
 * The state on disk, or the empty state when there is no file — which is what
 * a fresh clone really looks like. lib/state-store.ts returns exactly this
 * default from its own missing-file catch, and reset-data-dir.mjs writes no
 * state.json for a server with no seeded profile, so on the first case here
 * the file does not exist at all. Reading it unconditionally passed only
 * while the developer's own .env.local pair was leaking into this server and
 * the legacy import was writing a profile on boot (see studioServer() in
 * playwright.config.ts): an ENOENT here means the state file came back, not
 * that the wizard is broken.
 */
function state(): StudioState {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8")) as StudioState;
  } catch {
    return { dataSource: null, config: {} };
  }
}

/** The profiles actually on disk — the only place a saved credential lives. */
function storedProfiles(): Array<{ id: string; label: string }> {
  const raw = state().config.credential_profiles;
  return raw ? (JSON.parse(raw) as Array<{ id: string; label: string }>) : [];
}

/** Point this project's fake PayPal at one answer for the next exchange. */
async function fakeMode(
  request: APIRequestContext,
  mode: "SUCCESS" | "BAD_CREDENTIALS",
): Promise<void> {
  const res = await request.post(`${SETUP_FAKE_PAYPAL_URL}/_mode`, {
    data: { mode },
  });
  expect(res.ok()).toBe(true);
}

/** Walk the wizard to step 3, the add-sandbox form. Steps 1-2 are prose. */
async function gotoAddSandbox(page: Page): Promise<void> {
  await page.goto("/setup");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(
    page.getByRole("heading", { name: "Add your sandbox" }),
  ).toBeVisible();
}

async function fillSandboxForm(page: Page, label: string): Promise<void> {
  const form = page.getByTestId("credential-profile-form");
  await form.getByLabel("Name").fill(label);
  await form.getByLabel("Client ID").fill(CLIENT_ID);
  await form.getByLabel("Secret").fill(SECRET);
}

test.describe.configure({ mode: "serial" });

test.describe("First-run onboarding", () => {
  test("a fresh clone is sent to the wizard", async ({ page }) => {
    // Zero profiles + no data source + no STUDIO_OFFLINE. There is no
    // dashboard worth rendering, so the layout redirects.
    expect(storedProfiles()).toEqual([]);
    expect(state().dataSource).toBeNull();

    await page.goto("/dashboard");

    await expect(page).toHaveURL(/\/setup$/);
    await expect(
      page.getByRole("heading", { name: "Welcome to PayPal Studio" }),
    ).toBeVisible();
    // Every step offers the escape, and it is a Button because it has to
    // RECORD the choice: a plain link to /dashboard would bounce straight
    // back here.
    await expect(
      page.getByRole("button", { name: "Start offline instead" }),
    ).toBeVisible();
  });

  test("a deep dashboard link is gated too, not just the overview", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    await expect(page).toHaveURL(/\/setup$/);
  });

  test("the emulator, the proxy, the webhook receiver and MCP keep serving", async ({
    request,
  }) => {
    // The gate lives in the dashboard layout, NOT in middleware, precisely so
    // an app already pointed at Studio does not stop working because the
    // dashboard has not been set up yet. Moving it up a layer would turn every
    // assertion below into a 307 to /setup.
    const token = await mintToken(request);
    expect(token).toBeTruthy();

    const orders = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "12.00" } }],
      },
    });
    expect(orders.status()).toBe(201);

    // The recording proxy answers on the same surface.
    const proxied = await request.get(`${PROXY}/v1/reporting/balances`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(proxied.status()).toBeLessThan(500);
    expect(proxied.headers().location).toBeUndefined();

    // A webhook arriving mid-onboarding is recorded, not dropped.
    const transmissionId = `setup-tx-${Date.now()}`;
    const hook = await request.post("/api/webhooks/paypal", {
      headers: { "paypal-transmission-id": transmissionId },
      data: {
        id: `EVT-${transmissionId}`,
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        resource_type: "capture",
        resource: {
          id: `CAP-${transmissionId}`,
          status: "COMPLETED",
          amount: { value: "12.00", currency_code: "USD" },
        },
      },
    });
    expect(hook.status()).toBe(200);
    expect(((await hook.json()) as { received: boolean }).received).toBe(true);

    // MCP answers with its OWN inert 404 (it is off by default), which is the
    // point: a 307 to /setup here would mean the gate had escaped the layout.
    const mcp = await request.post("/api/mcp", {
      data: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    expect(mcp.status()).toBe(404);
    expect(mcp.headers().location).toBeUndefined();

    // None of that counted as setting Studio up.
    expect(storedProfiles()).toEqual([]);
    expect(state().dataSource).toBeNull();
  });

  test("a pair PayPal refuses is named as the Live mix-up and stored nowhere", async ({
    page,
    request,
  }) => {
    await fakeMode(request, "BAD_CREDENTIALS");
    await gotoAddSandbox(page);
    await fillSandboxForm(page, "Live pair by mistake");

    const form = page.getByTestId("credential-profile-form");
    await form.getByRole("button", { name: "Add sandbox" }).click();

    await expect(form.getByRole("alert")).toHaveText(
      "Those credentials were refused by PayPal's sandbox. Studio is sandbox-only — check you copied them from the Sandbox tab of your PayPal app, not Live.",
      { timeout: 30_000 },
    );

    // Nothing persisted: the exchange runs BEFORE the write, so a refused pair
    // never becomes a stored-but-broken profile.
    expect(storedProfiles()).toEqual([]);
    // Still on the form, and the success screen was never reached.
    await expect(
      page.getByRole("heading", { name: "You're connected" }),
    ).toHaveCount(0);
    // And the gate is still armed, because nothing about Studio changed.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/setup$/);
  });

  test("Start offline instead lands on a populated offline dashboard", async ({
    page,
  }) => {
    await page.goto("/setup");
    await page
      .getByRole("button", { name: "Start offline instead" })
      .first()
      .click();

    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 30_000 });
    // The choice is on record — that is what the button is for. A plain link
    // to /dashboard would have bounced straight back to the wizard.
    expect(state().dataSource).toBe("mock");
    expect(storedProfiles()).toEqual([]);

    // Populated, not fourteen empty tables: `loadMockData` seeds the sample
    // set, and landing on an empty dashboard is the failure this asserts
    // against. Real seeded rows, addressed by the ids the seed writes.
    await expect(
      page.locator("aside").getByText("Offline", { exact: true }),
    ).toBeVisible();
    await page.goto(`/dashboard/payments/${SAMPLE_TRANSACTIONS.completed}`);
    await expect(
      page.getByText(SAMPLE_TRANSACTIONS.completed).first(),
    ).toBeVisible();
    await page.goto("/dashboard/customers");
    await expect(page.getByText(SAMPLE_EMAILS.chen).first()).toBeVisible();
  });

  test("the gate does not fire again once offline has been chosen", async ({
    page,
  }) => {
    // Zero profiles, but a data source IS on record. Being sent back to a
    // first-run wizard mid-session would read as data loss.
    expect(storedProfiles()).toEqual([]);
    expect(state().dataSource).toBe("mock");

    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.goto("/dashboard/settings");
    await expect(page).toHaveURL(/\/dashboard\/settings$/);
  });

  test("a pair PayPal accepts reaches the success screen with its app id", async ({
    page,
    request,
  }) => {
    await fakeMode(request, "SUCCESS");
    await gotoAddSandbox(page);
    await fillSandboxForm(page, "Marketplace sandbox");

    const form = page.getByTestId("credential-profile-form");
    await form.getByRole("button", { name: "Add sandbox" }).click();

    // Step 4 is a finished fact, not an instruction to restart anything.
    await expect(
      page.getByRole("heading", { name: "You're connected" }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Sandbox connected")).toBeVisible();
    // `app_id` is the one identity a client-credentials exchange hands back,
    // and it is shown at the moment it is verified.
    await expect(page.getByText("APP-FAKE80W287665Y")).toBeVisible();
    // Nothing about restarting a dev server, because there is nothing to
    // restart: the credential lives in the data dir, not in .env.local.
    await expect(page.getByText(/There is nothing to restart/)).toBeVisible();
    await expect(page.getByText(/\.env\.local/)).toHaveCount(0);

    // Stored, active, and the wizard's save is the one that also connects.
    expect(storedProfiles().map((p) => p.label)).toEqual([
      "Marketplace sandbox",
    ]);
    expect(state().dataSource).toBe("real");

    // The secret was typed into a Client Component and sent as a Server
    // Action argument. It must not come back in the wizard's own HTML.
    const wizard = await request.get("/setup");
    expect(await wizard.text()).not.toContain(SECRET);

    await page.getByRole("link", { name: "Go to dashboard" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test("deleting the last profile does not re-open the wizard", async ({
    page,
  }) => {
    await page.goto("/dashboard/settings");
    const profiles = page.getByTestId("credential-profiles");
    await expect(
      profiles.locator("[data-profile-id]").filter({
        hasText: "Marketplace sandbox",
      }),
    ).toHaveCount(1);

    await profiles
      .getByRole("button", {
        name: "Delete sandbox profile Marketplace sandbox",
      })
      .click();

    await expect(
      profiles.locator("[data-profile-id]").filter({
        hasText: "Marketplace sandbox",
      }),
    ).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles()).toEqual([]);

    // Zero profiles again — but a data source is still chosen, so the layout
    // falls back offline and nudges instead of throwing the developer at a
    // first-run wizard for a sandbox they deliberately removed.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.locator("aside").getByText("Offline", { exact: true }),
    ).toBeVisible();
  });
});
