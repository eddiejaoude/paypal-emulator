import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { E2E_DATA_DIRS } from "./support/data-dirs.mjs";
import { PROXY, authed } from "./support/api";
import { focusByTab } from "./support/focus";

/**
 * The first-session card on the Overview (#1027): four links with ticks
 * derived from stored data, and a dismiss that holds for good.
 *
 * Which row ticks for which record is pinned against a real store in
 * tests/unit/first-session.test.ts, where the install can be walked from a
 * fresh seed one fact at a time. This server is shared, so other specs have
 * long since sent calls through its proxy by the time this one runs, and a
 * "zero ticks" claim cannot be made here. What only a browser can prove is
 * here: the card renders on the Overview with the right links, passes axe,
 * is operable from the keyboard alone, ticks Connect on a call through the
 * proxy, and stays gone once dismissed.
 *
 * Serial, because the last case dismisses the card and the others need it.
 *
 * @action dismissFirstSessionCard
 */

/** This server's shared-state file, where the dismissal is stored. */
const STATE_FILE = `${E2E_DATA_DIRS.offline}/state.json`;

const DISMISSED_KEY = "first_session_dismissed";

const STEPS = [
  { name: "Connect your app", href: "/dashboard/connect" },
  { name: "Record a journey", href: "/dashboard/journeys/record" },
  {
    name: "Forward webhooks to your handler",
    href: "/dashboard/settings?tab=webhooks#forward-target",
  },
  {
    name: "Add a sandbox app",
    href: "/dashboard/settings?tab=sandbox#sandbox-profiles",
  },
] as const;

test.describe.configure({ mode: "serial" });

test.describe("First session card", () => {
  // Put the card back for whatever runs on this server after this file: the
  // dismissal is the one thing this spec leaves in state.json.
  test.afterAll(() => {
    if (!existsSync(STATE_FILE)) return;
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
      config?: Record<string, string>;
    };
    if (state.config) delete state.config[DISMISSED_KEY];
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
    });
  });

  test("names four rows that link to the controls, and passes axe", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const card = page.getByRole("region", { name: "First session" });
    await expect(card).toBeVisible();

    const rows = card.getByRole("listitem");
    await expect(rows).toHaveCount(STEPS.length);
    for (const [index, step] of STEPS.entries()) {
      // The tick's word is part of the link's name, so a screen-reader user
      // Tabbing through hears it with the link.
      const link = rows.nth(index).getByRole("link");
      await expect(link).toHaveAccessibleName(
        new RegExp(`^(Done|To do): ${step.name}$`),
      );
      await expect(link).toHaveAttribute("href", step.href);
    }
    await expect(
      card.getByRole("button", { name: "Hide this card" }),
    ).toBeVisible();

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard with the first session card",
    );
  });

  test("ticks Connect on one call through the proxy", async ({
    page,
    request,
  }) => {
    const proxied = await request.get(`${PROXY}/v1/reporting/balances`, {
      headers: await authed(request),
    });
    expect(proxied.status()).toBeLessThan(500);

    await page.goto("/dashboard");
    const connect = page.locator(
      '[data-testid="first-session-step"][data-step="connect"]',
    );
    await expect(connect).toHaveAttribute("data-done", "true");
    await expect(connect.getByRole("link")).toHaveAccessibleName(
      "Done: Connect your app",
    );
    // The reason travels with the link (aria-describedby on the detail).
    await expect(connect.getByRole("link")).toHaveAccessibleDescription(
      "PayPal Emulator's proxy has recorded a call from your app.",
    );
  });

  test("is operable from the keyboard alone, and stays dismissed", async ({
    page,
  }) => {
    await page.goto("/dashboard");
    const card = page.getByRole("region", { name: "First session" });
    const dismiss = card.getByRole("button", { name: "Hide this card" });
    await expect(dismiss).toHaveAttribute("data-hydrated", "true");

    // Dismiss first, then the four links in order: the DOM order is the
    // visual order, the control beside the heading and the rows below it.
    await focusByTab(page, dismiss);
    for (const step of STEPS) {
      await page.keyboard.press("Tab");
      await expect(card.getByRole("link", { name: step.name })).toBeFocused();
    }
    // The last link still holds focus, and shows it.
    await expect(card.getByRole("link", { name: STEPS[3].name })).toHaveCSS(
      "outline-style",
      "solid",
    );
    await focusByTab(page, dismiss);
    await page.keyboard.press("Enter");

    await expect(card).toHaveCount(0);
    // The pressed button left with the card, so focus went to the page's
    // main region rather than to the body, and the toast says what happened.
    await expect(page.locator("#main")).toBeFocused();
    await expect(page.getByText(/^First session card hidden\./)).toBeVisible();

    const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
      config: Record<string, string>;
    };
    expect(state.config[DISMISSED_KEY]).toBe("true");

    await page.reload();
    await expect(
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "First session" }),
    ).toHaveCount(0);
  });
});
