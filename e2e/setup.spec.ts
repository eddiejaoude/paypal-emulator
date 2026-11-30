import { existsSync, readFileSync } from "node:fs";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { MODE_LABEL } from "@/lib/mode-copy";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import { waitForSoftNavigation } from "./support/navigation";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { SETUP_FAKE_PAYPAL_URL } from "./support/ports";
import { SAMPLE_EMAILS, SAMPLE_TRANSACTIONS } from "@/lib/sample-ids";
import { MOCK, PROXY, mintToken } from "./support/api";
import { settingsUrl } from "./support/settings";
import { expectKeyboardRefusalOnShortClientId } from "./support/add-sandbox-form";
import { BETA_SENTENCE } from "./support/project-status-copy";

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
 *   2. every step before the sandbox offers "Start offline instead", and
 *      every step says PayPal Emulator is not affiliated with PayPal (#1026)
 *      and is in beta (#1361)
 *   3. the gate is dashboard-only: the emulator, the proxy, the webhook
 *      receiver and the MCP endpoint all still answer mid-onboarding
 *   4. a pair PayPal refuses persists NOTHING and the gate still fires
 *   5. "Start offline instead" lands on a POPULATED offline dashboard
 *   6. …and "Reload samples" actually reseeds in that state, which no other
 *      server in the suite can prove: they all pin PAYPAL_EMULATOR_OFFLINE=1
 *   7. …and the gate does not fire again, because a choice is on record
 *   8. a pair PayPal accepts reaches the success screen with its app_id,
 *      and that screen no longer offers to undo it by going offline
 *   9. …and a secret rotated at PayPal afterwards stops it looking verified
 *  10. deleting the last profile does not throw the developer back here
 *
 * Credentials are proved against this project's own fake PayPal, not the real
 * sandbox: a spec that can only pass with somebody's real sandbox app is a
 * spec that never runs in CI.
 *
 * After those cases, a separate "Setup wizard accessibility" block walks the
 * wizard from the keyboard (#844): focus on every step's heading and an axe
 * scan on every step. /setup is never gated, so it needs no armed gate and
 * runs last.
 *
 * @action saveCredentialProfile
 * @action testCredentials
 * @action loadMockData
 * @action reloadSamples
 */

/** This server's state file — profiles and the data source, on disk. */
const STATE_FILE = `${E2E_DATA_DIRS.setup}/state.json`;

/** 80 unbroken characters, so the shape check passes and PayPal decides. */
const CLIENT_ID = `AeSetupClientId${"0".repeat(60)}7890`;
const SECRET = `ESetupSecret${"0".repeat(63)}1234`;

interface PayPalEmulatorState {
  dataSource: "mock" | "real" | null;
  config: Record<string, string>;
}

/**
 * The state on disk, or the empty state when there is no file — which is what
 * a fresh clone really looks like. lib/state-store.ts returns exactly this
 * default from its own missing-file catch, and reset-data-dir.mjs writes no
 * state.json for a server with no seeded profile, so on the first case here
 * the file does not exist at all. Reading it unconditionally used to pass
 * only because a profile appeared on boot from the developer's own
 * environment; nothing can put one there now, so an ENOENT here means the
 * state file came back, not that the wizard is broken.
 */
function state(): PayPalEmulatorState {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8")) as PayPalEmulatorState;
  } catch {
    return { dataSource: null, config: {} };
  }
}

/** A profile as stored on disk: the fields these cases read. */
interface StoredProfile {
  id: string;
  label: string;
  accountEmail: string | null;
}

/** The profiles actually on disk — the only place a saved credential lives. */
function storedProfiles(): StoredProfile[] {
  const raw = state().config.credential_profiles;
  return raw ? (JSON.parse(raw) as StoredProfile[]) : [];
}

/**
 * The one profile on disk. Throws rather than handing back `undefined`, so a
 * caller naming its database file cannot end up with "sandbox.undefined.db"
 * and an assertion that quietly proves nothing.
 */
function soleStoredProfile(): StoredProfile {
  const [only] = storedProfiles();
  if (!only) throw new Error("no credential profile is stored");
  return only;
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

/**
 * "Start offline instead" as an equal first choice (#1017): fully on screen
 * with no scroll, in the same row as Continue and drawn before it, which is
 * also the order Tab reaches them in. Same row means the two boxes share
 * their vertical centre; the bordered button is a pixel or two taller than
 * Continue, so the centres are compared rather than the tops.
 */
async function expectBesideContinue(
  offline: Locator,
  cont: Locator,
): Promise<void> {
  await expect(offline).toBeInViewport({ ratio: 1 });
  await expect(cont).toBeInViewport({ ratio: 1 });
  const a = await offline.boundingBox();
  const b = await cont.boundingBox();
  if (!a || !b) throw new Error("Start offline instead or Continue has no box");
  expect(Math.abs(a.y + a.height / 2 - (b.y + b.height / 2))).toBeLessThan(2);
  expect(a.x + a.width).toBeLessThanOrEqual(b.x);
}

test.describe.configure({ mode: "serial" });

test.describe("First-run onboarding", () => {
  test("a fresh clone is sent to the wizard", async ({ page }) => {
    // Zero profiles + no data source + no PAYPAL_EMULATOR_OFFLINE. There is no
    // dashboard worth rendering, so the layout redirects.
    expect(storedProfiles()).toEqual([]);
    expect(state().dataSource).toBeNull();

    await page.goto("/dashboard");

    await expect(page).toHaveURL(/\/setup$/);
    await expect(
      page.getByRole("heading", { name: "Welcome to PayPal Emulator" }),
    ).toBeVisible();
    // The escape is offered, and it is a Button because it has to RECORD the
    // choice: a plain link to /dashboard would bounce straight back here.
    await expect(
      page.getByRole("button", { name: "Start offline instead" }),
    ).toBeVisible();
  });

  test("Start offline instead is offered on every step before the sandbox is connected", async ({
    page,
  }) => {
    // The boundary of #835: the escape stays until a sandbox is connected.
    // Exactly one per step, so step 3 carrying it inside the form does not
    // also grow a second copy beside Continue.
    //
    // On steps 1 and 2 it is an equal first choice (#1017): in the card, in
    // the same row as Continue, and on screen without scrolling at the
    // 1440x900 the issue measured it below the fold at.
    await page.setViewportSize({ width: 1440, height: 900 });
    const offline = page.getByRole("button", { name: "Start offline instead" });
    const cont = page.getByRole("button", { name: "Continue" });

    await page.goto("/setup");
    await expect(
      page.getByRole("heading", { name: "Welcome to PayPal Emulator" }),
    ).toBeVisible();
    await expect(offline).toHaveCount(1);
    await expectBesideContinue(offline, cont);

    await cont.click();
    await expect(
      page.getByRole("heading", { name: "Create a PayPal app" }),
    ).toBeVisible();
    await expect(offline).toHaveCount(1);
    await expectBesideContinue(offline, cont);

    await cont.click();
    await expect(
      page.getByRole("heading", { name: "Add your sandbox" }),
    ).toBeVisible();
    await expect(offline).toHaveCount(1);
    await expect(
      page.getByTestId("credential-profile-form").getByRole("button", {
        name: "Start offline instead",
      }),
    ).toBeVisible();

    // Walking the wizard is not a choice: nothing was recorded.
    expect(storedProfiles()).toEqual([]);
    expect(state().dataSource).toBeNull();
  });

  test("the Welcome step names the simulator's limits, and every step says PayPal Emulator is not affiliated with PayPal and is in beta", async ({
    page,
  }) => {
    // #1026: the wizard is the first screen a cloned-and-running developer
    // reads, so it says why PayPal's own sandbox is not enough and carries
    // the trademark line under the card. #1361 appends the beta sentence to
    // that line. The success step is checked where it is reached, in the
    // accepted-pair case below.
    const disclaimer = page.getByText("Not affiliated with PayPal.");
    const beta = page.getByText(BETA_SENTENCE);
    const cont = page.getByRole("button", { name: "Continue" });

    await page.goto("/setup");
    await expect(
      page.getByRole("heading", { name: "Welcome to PayPal Emulator" }),
    ).toBeVisible();
    await expect(
      page.getByText("only posts to a listener it can reach on HTTPS port 443"),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "webhook simulator" }),
    ).toHaveAttribute(
      "href",
      "https://developer.paypal.com/api/rest/webhooks/simulator",
    );
    await expect(disclaimer).toHaveCount(1);
    await expect(disclaimer).toBeVisible();
    await expect(disclaimer).not.toContainText(/open.source/i);
    await expect(beta).toHaveCount(1);
    await expect(beta).toBeVisible();

    await cont.click();
    await expect(
      page.getByRole("heading", { name: "Create a PayPal app" }),
    ).toBeVisible();
    await expect(disclaimer).toBeVisible();
    await expect(beta).toBeVisible();

    await cont.click();
    await expect(
      page.getByRole("heading", { name: "Add your sandbox" }),
    ).toBeVisible();
    await expect(disclaimer).toBeVisible();
    await expect(beta).toBeVisible();
  });

  test("a deep dashboard link is gated too, not just the overview", async ({
    page,
  }) => {
    // The bare url, deliberately: the gate is in the dashboard layout, above
    // any page's own query handling, so naming a Settings tab here would test
    // the tabs rather than the redirect.
    await page.goto("/dashboard/settings");
    await expect(page).toHaveURL(/\/setup$/);
  });

  test("the emulator, the proxy, the webhook receiver and MCP keep serving", async ({
    request,
  }) => {
    // The gate lives in the dashboard layout, NOT in middleware, precisely so
    // an app already pointed at PayPal Emulator does not stop working because the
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

    // None of that counted as setting PayPal Emulator up.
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
    await form.getByRole("button", { name: "Add sandbox app" }).click();

    const refusal =
      "Those credentials were refused by PayPal's sandbox. PayPal Emulator is sandbox-only. Check you copied them from the Sandbox tab of your PayPal app, not Live.";
    await expect(form.getByRole("alert")).toHaveText(refusal, {
      timeout: 30_000,
    });
    // Tied to the button too, so it is read again when focus is back there.
    await expect(
      form.getByRole("button", { name: "Add sandbox app" }),
    ).toHaveAccessibleDescription(refusal);

    // Nothing persisted: the exchange runs BEFORE the write, so a refused pair
    // never becomes a stored-but-broken profile.
    expect(storedProfiles()).toEqual([]);
    // Still on the form, and the success screen was never reached.
    await expect(
      page.getByRole("heading", { name: "You're connected" }),
    ).toHaveCount(0);
    // And the gate is still armed, because nothing about PayPal Emulator changed.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/setup$/);
  });

  test("the add-sandbox step refuses a short Client ID from the keyboard and has no serious violations", async ({
    page,
  }) => {
    // A malformed pair is refused from the keyboard before it is sent: the
    // shared pass in e2e/support/add-sandbox-form.ts types a short Client ID,
    // Tabs to the button, presses Enter, and checks focus, the field's
    // description and the alert, then audits with axe (#843). Refused before
    // the Server Action runs, so nothing is stored and the gate stays armed
    // for the cases below; it sits beside the refused-pair case for that
    // reason, outside the numbered list above.
    await gotoAddSandbox(page);
    await expectKeyboardRefusalOnShortClientId(
      page,
      page.getByTestId("credential-profile-form"),
      "/setup at the add-sandbox step",
    );
    expect(storedProfiles()).toEqual([]);
  });

  test("Start offline instead lands on a populated offline dashboard", async ({
    page,
  }) => {
    await page.goto("/setup");
    await page.getByRole("button", { name: "Start offline instead" }).click();

    await waitForSoftNavigation(page, /\/dashboard$/, { timeout: 30_000 });
    // The choice is on record — that is what the button is for. A plain link
    // to /dashboard would have bounced straight back to the wizard.
    expect(state().dataSource).toBe("mock");
    expect(storedProfiles()).toEqual([]);

    // Populated, not fourteen empty tables: `loadMockData` seeds the sample
    // set, and landing on an empty dashboard is the failure this asserts
    // against. Real seeded rows, addressed by the ids the seed writes.
    await expect(
      page.locator("aside").getByText(MODE_LABEL.offline, { exact: true }),
    ).toBeVisible();
    await page.goto(`/dashboard/payments/${SAMPLE_TRANSACTIONS.completed}`);
    await expect(
      page.getByText(SAMPLE_TRANSACTIONS.completed).first(),
    ).toBeVisible();
    await page.goto("/dashboard/customers");
    await expect(page.getByText(SAMPLE_EMAILS.chen).first()).toBeVisible();
  });

  test("Reload samples reseeds with a data source chosen and no sandbox", async ({
    page,
  }) => {
    // Exactly the state the escape above leaves behind, and the one the
    // reseed used to refuse in: a data source on record, ZERO profiles, and
    // nothing pinning offline.
    //
    // Every other offline server in the suite runs PAYPAL_EMULATOR_OFFLINE=1, so
    // e2e/sync-indicator.spec.ts only ever exercised the PINNED branch of
    // syncAll() and could not see this. The chip derived "Reload samples"
    // from `!hasProfiles` alone while the click called syncAll(), which
    // reseeds for the pin and otherwise fails with
    // NO_SANDBOX_CREDENTIALS_MESSAGE — so the one button a zero-profile
    // developer is left with answered a red banner asking for credentials
    // and reseeded nothing. The label and the action now come from one
    // condition, and the click calls reloadSamples().
    expect(storedProfiles()).toEqual([]);
    expect(state().dataSource).toBe("mock");

    await page.goto("/dashboard");
    await page.getByRole("button", { name: /Sample data/ }).click();

    const reload = page.getByRole("button", { name: "Reload samples" });
    await expect(reload).toBeVisible();
    await reload.click();
    await expect(reload).toBeEnabled({ timeout: 30_000 });

    // The refusal, verbatim, is what this case exists to catch. The error
    // banner is also the only thing in the panel carrying a Dismiss button,
    // so its absence covers any other failure the reseed could have hit.
    await expect(
      page.getByText(
        "No sandbox credentials: add a sandbox with + in the header.",
      ),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Dismiss" })).toHaveCount(0);

    // Reloading samples is not a mode change: still offline, still "mock".
    await expect(
      page.getByRole("button", { name: /Sample data/ }),
    ).toBeVisible();
    expect(state().dataSource).toBe("mock");
    expect(storedProfiles()).toEqual([]);

    // And the rows are really there: a reseed that quietly wrote nothing
    // would leave the dashboard empty, which is the other half of the claim
    // the button's label makes.
    await page.goto(`/dashboard/payments/${SAMPLE_TRANSACTIONS.completed}`);
    await expect(
      page.getByText(SAMPLE_TRANSACTIONS.completed).first(),
    ).toBeVisible();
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
    // Bare, and it STAYS bare: the Settings tabs resolve `?tab=` when it is
    // absent instead of redirecting to add it, so this assertion is also
    // what would catch a tab redirect appearing under the first-run gate.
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
    await form.getByRole("button", { name: "Add sandbox app" }).click();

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
    // The optional account email was left empty, so none is stored (#1029).
    expect(soleStoredProfile().accountEmail).toBeNull();
    expect(state().dataSource).toBe("real");

    // The secret was typed into a Client Component and sent as a Server
    // Action argument. It must not come back in the wizard's own HTML.
    const wizard = await request.get("/setup");
    expect(await wizard.text()).not.toContain(SECRET);

    // The success step offers the dashboard and nothing else (#835). The
    // offline escape here used to switch the data source straight back to
    // the emulator one click after the sandbox was connected.
    await expect(
      page.getByRole("button", { name: "Start offline instead" }),
    ).toHaveCount(0);
    await expect(page.getByText("Not affiliated with PayPal.")).toBeVisible();
    await expect(page.getByText(BETA_SENTENCE)).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/setup success step");

    // Keyboard only: "Go to dashboard" is reachable, and it is the last stop
    // on the page. One more Tab leaves the document rather than landing on
    // another control.
    const goToDashboard = page.getByRole("link", { name: "Go to dashboard" });
    await focusByTab(page, goToDashboard);
    await expect(goToDashboard).toBeFocused();
    await page.keyboard.press("Tab");
    expect(
      await page.evaluate(
        () =>
          document.activeElement === null ||
          document.activeElement === document.body,
      ),
    ).toBe(true);

    await focusByTab(page, goToDashboard);
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, /\/dashboard$/);
    // Still the sandbox: nothing on the way to the dashboard changed it.
    await expect(page.getByTestId("env-badge")).toHaveText(MODE_LABEL.sandbox);
    expect(state().dataSource).toBe("real");
  });

  test("a secret rotated at PayPal stops the profile looking verified", async ({
    page,
    request,
  }) => {
    // The profile saved above is verified: PayPal issued a token for it, so
    // `recordCredentialTest` wrote lastTestOk true with a timestamp.
    await page.goto(settingsUrl("sandbox"));
    await expect(page.getByTestId("verified-card")).toContainText("Yes");
    await expect(page.locator("aside").getByText("sandbox ✓")).toBeVisible();

    // Now the pair is revoked or rotated at PayPal. Nothing about PayPal Emulator's
    // stored copy changes — the next exchange just 401s.
    await fakeMode(request, "BAD_CREDENTIALS");

    await page
      .getByTestId("test-credentials")
      .getByRole("button", { name: "Test credentials" })
      .click();

    // The verification indicator has to be able to go DOWN. It used to be
    // written only by the insert inside saveCredentialProfile, so a profile
    // whose secret had stopped working kept a green "Verified: yes <date>"
    // while every real call 401'd — and the "Failed" branch here was
    // unreachable, because nothing ever wrote a timestamp together with
    // lastTestOk false.
    await expect(page.getByTestId("verified-card")).toContainText("Failed", {
      timeout: 30_000,
    });

    // The card, the profile row and the sidebar badge read one shared table
    // (VERIFICATION_PRESENTATION), so they must agree — a green rail beside a
    // red card is the version of this bug a developer would trust the wrong
    // half of. This assertion used to expect `sandbox ?` on the rail, which
    // was the defect: the badge collapsed "refused" into "never tried", so a
    // pair PayPal had just rejected was reported as merely unverified.
    await expect(
      page
        .getByTestId("credential-profiles")
        .locator("[data-profile-id]")
        .filter({ hasText: "Marketplace sandbox" }),
    ).toContainText("failed");
    await expect(page.locator("aside").getByText("sandbox ✗")).toBeVisible();
    await expect(page.locator("aside").getByText("sandbox ✓")).toHaveCount(0);
    await expect(page.locator("aside").getByText("sandbox ?")).toHaveCount(0);

    // The app id is still on the row: a refused exchange carries no app_id,
    // and forgetting it would drop the one identity that says WHICH PayPal
    // app just stopped authenticating.
    await expect(
      page
        .getByTestId("credential-profiles")
        .locator("[data-profile-id]")
        .filter({ hasText: "Marketplace sandbox" }),
    ).toContainText("APP-FAKE80W287665Y");

    // Put the fake back, so the delete case below is not left reasoning
    // about a server that refuses every exchange.
    await fakeMode(request, "SUCCESS");
  });

  test("deleting the last profile does not re-open the wizard", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));
    const profiles = page.getByTestId("credential-profiles");
    const row = profiles.locator("[data-profile-id]").filter({
      hasText: "Marketplace sandbox",
    });
    await expect(row).toHaveCount(1);

    // Connecting the sandbox opened its own SQLite file, named after the
    // profile id since #274 phase 3.
    const profileDb = `${E2E_DATA_DIRS.setup}/sandbox.${soleStoredProfile().id}.db`;
    await expect
      .poll(() => existsSync(profileDb), { timeout: 15_000 })
      .toBe(true);

    // Delete is two clicks now: the confirm strip carries an "also delete its
    // data" checkbox, left untouched here. A sandbox file holds subscribers
    // PayPal has no API to hand back, so forgetting the credential must not
    // take the rows with it.
    await profiles
      .getByRole("button", {
        name: "Delete sandbox app Marketplace sandbox",
      })
      .click();
    await row.getByRole("button", { name: "Yes, delete profile" }).click();

    await expect(row).toHaveCount(0, { timeout: 15_000 });
    expect(storedProfiles()).toEqual([]);
    expect(existsSync(profileDb)).toBe(true);

    // Zero profiles again — but a data source is still chosen, so the layout
    // falls back offline and nudges instead of throwing the developer at a
    // first-run wizard for a sandbox they deliberately removed.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(
      page.locator("aside").getByText(MODE_LABEL.offline, { exact: true }),
    ).toBeVisible();
  });
});

/**
 * The wizard from a keyboard and a screen reader (#844).
 *
 * The four steps share one card and swap in place, so nothing tells an
 * assistive tech user that the step changed unless focus moves: each change
 * now puts focus on the new step's `<h1>`, which is what gets it read. These
 * run LAST, after the onboarding cases above have spent the first-run gate:
 * /setup itself is never gated, and the happy path below stores a profile,
 * which nothing after it depends on.
 */
test.describe("Setup wizard accessibility", () => {
  /** The wizard's own "Step N of 4", as assistive tech reads it. */
  async function expectStep(page: Page, n: number): Promise<void> {
    // Exact: the indicator exposes this one text node and nothing else, so
    // the words beside the bars are all assistive tech gets from it.
    await expect(page.getByTestId("setup-step-indicator")).toMatchAriaSnapshot(
      `- /children: equal\n- text: Step ${n} of 4`,
    );
  }

  test("the first render keeps the page's own focus", async ({ page }) => {
    await page.goto("/setup");
    // Hydrated, so the wizard's mount effects have run: a focus move on load
    // would already have happened by now.
    await expect(
      page.getByRole("button", { name: "Continue" }),
    ).toHaveAttribute("data-hydrated", "true");

    await expect(
      page.getByRole("heading", { name: "Welcome to PayPal Emulator" }),
    ).not.toBeFocused();
    expect(
      await page.evaluate(() => document.activeElement === document.body),
    ).toBe(true);
    await expectStep(page, 1);
  });

  test("Back from the add-sandbox step focuses the previous heading", async ({
    page,
  }) => {
    await gotoAddSandbox(page);
    await expect(
      page.getByRole("heading", { name: "Add your sandbox", level: 1 }),
    ).toBeFocused();

    const back = page.getByRole("button", { name: "Back" });
    await focusByTab(page, back);
    await page.keyboard.press("Enter");

    // The step-1 heading, not <body>: Back stays mounted, but the form that
    // was around the developer's place is gone.
    await expect(
      page.getByRole("heading", { name: "Create a PayPal app", level: 1 }),
    ).toBeFocused();
    await expectStep(page, 2);
  });

  test("keyboard only, every step is focused on arrival and passes axe", async ({
    page,
    request,
  }) => {
    await fakeMode(request, "SUCCESS");
    await page.goto("/setup");
    const cont = page.getByRole("button", { name: "Continue" });
    const offline = page.getByRole("button", { name: "Start offline instead" });
    await expect(cont).toHaveAttribute("data-hydrated", "true");

    await expectStep(page, 1);
    await expectNoSeriousA11yViolations(page, "/setup step 1 (welcome)");

    // The two first choices in the order they are drawn (#1017), after the
    // one link in the Welcome copy, PayPal's simulator page (#1026): the
    // first Tab of the page is that link, then the offline door, then
    // Continue. Back is disabled on this step, so it is no stop at all.
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "webhook simulator" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(offline).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(cont).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Create a PayPal app", level: 1 }),
    ).toBeFocused();
    await expectStep(page, 2);
    // The instructions are a real list now: four items, read with their
    // position, and no `list` violation from <div>s inside the <ol>.
    await expect(page.getByRole("list").getByRole("listitem")).toHaveCount(4);
    await expectNoSeriousA11yViolations(page, "/setup step 2 (create an app)");

    // Focus is on the heading now, not on Continue, so this Tab is a real
    // walk forward through the step: the dashboard link in the list, then
    // Back, Start offline instead and Continue, left to right.
    await focusByTab(page, page.getByRole("button", { name: "Back" }));
    await page.keyboard.press("Tab");
    await expect(offline).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(cont).toBeFocused();
    // Every element focus visits from here, so a Name field focused and
    // then left inside the same commit still shows up (#909).
    await page.evaluate(() => {
      const w = window as unknown as { __focusins: string[] };
      w.__focusins = [];
      document.addEventListener("focusin", (event) => {
        const el = event.target as HTMLElement;
        w.__focusins.push(
          `${el.tagName.toLowerCase()} "${(el.textContent ?? "").trim().slice(0, 30) || el.id}"`,
        );
        if (el.closest('[data-testid="credential-profile-form"]'))
          w.__focusins.push("in-form");
      });
    });
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Add your sandbox", level: 1 }),
    ).toBeFocused();
    await expectStep(page, 3);
    const focusins = await page.evaluate(
      () => (window as unknown as { __focusins: string[] }).__focusins,
    );
    console.log(`[#909] focusin before the first Tab: ${focusins.join(", ")}`);
    // Boundary: arrival only ever focuses the heading, never the form.
    expect(focusins).not.toContain("in-form");
    await expectNoSeriousA11yViolations(page, "/setup step 3 (add sandbox)");

    // The heading comes first, then the form in reading order.
    const form = page.getByTestId("credential-profile-form");
    await page.keyboard.press("Tab");
    await expect(form.getByLabel("Name")).toBeFocused();
    await page.keyboard.type("Keyboard sandbox");
    await focusByTab(page, form.getByLabel("Client ID"));
    await page.keyboard.type(CLIENT_ID);
    await focusByTab(page, form.getByLabel("Secret"));
    await page.keyboard.type(SECRET);
    const submit = form.getByRole("button", { name: "Add sandbox app" });
    await focusByTab(page, submit);
    // The offline door is still the next stop after the form's own action.
    await page.keyboard.press("Tab");
    await expect(offline).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(submit).toBeFocused();
    await page.keyboard.press("Enter");

    // The save unmounts the form and the button that had focus. Focus lands
    // on the success heading rather than falling to <body>, and the result
    // is in a status region.
    await expect(
      page.getByRole("heading", { name: "You're connected", level: 1 }),
    ).toBeFocused({ timeout: 30_000 });
    await expect(
      page.getByRole("status").filter({ hasText: "Sandbox connected" }),
    ).toBeVisible();
    // A status region that mounts with its text already in it is often not
    // announced, so the heading focus lands on carries it as its description:
    // arrival reads the heading, then the outcome.
    await expect(
      page.getByRole("heading", { name: "You're connected", level: 1 }),
    ).toHaveAccessibleDescription(
      "Sandbox connected PayPal accepted these credentials and issued a token, so they are saved and selected.",
    );
    await expectStep(page, 4);
    await expectNoSeriousA11yViolations(page, "/setup step 4 (connected)");

    // Which sandbox account approves an order (#1029): the "What next" link
    // to the Accounts page is the stop just before "Go to dashboard", which
    // stays the last one, and Enter on it navigates. Enter on "Go to
    // dashboard" is proven by the success-path case above.
    const accounts = page.getByRole("link", { name: "Accounts page" });
    const dashboard = page.getByRole("link", { name: "Go to dashboard" });
    await focusByTab(page, accounts);
    await page.keyboard.press("Tab");
    await expect(dashboard).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(accounts).toBeFocused();
    await page.keyboard.press("Enter");
    await waitForSoftNavigation(page, /\/dashboard\/accounts$/, {
      timeout: 30_000,
    });
    await expect(
      page.getByRole("heading", { name: "Sandbox Accounts", level: 1 }),
    ).toBeVisible();
  });
});
