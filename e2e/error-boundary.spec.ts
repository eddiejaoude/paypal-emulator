import { type Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import {
  expectNoSeriousA11yViolations,
  expectNoViolationsOfRule,
  expectPageOutline,
} from "./support/axe";
import { SWITCH_PORT } from "./support/ports";

/**
 * The two error boundaries (#73 §2.5) — no spec triggered either, so neither
 * "it renders" nor "Try again recovers" was ever a claim about running code.
 *
 * PayPal Emulator deliberately lets store errors throw instead of quietly substituting
 * sample data, which makes these boundaries the developer's actual failure
 * experience. The throw comes from the test-only routes gated in
 * lib/e2e-only.ts, armed per browser tab so `reset()` has something to recover
 * TO — see components/dev/throw-on-render.tsx.
 *
 * Each boundary is also put through axe here rather than in e2e/a11y.spec.ts.
 * That project's server does not set PAYPAL_EMULATOR_E2E, so these two routes 404
 * there and its route loop exempts them — this is the only place a boundary
 * is on screen at all, and a failure screen nobody can read is a bad day
 * made worse.
 */

/** Disarm the throw for this tab, so the next render succeeds. */
async function disarm(page: Page, label: string): Promise<void> {
  await page.evaluate(
    (key) => window.sessionStorage.setItem(key, "disarmed"),
    `paypal-emulator-throw:${label}`,
  );
}

test.describe("Error boundaries", () => {
  test("the dashboard boundary renders, names the failure, and recovers", async ({
    page,
  }) => {
    await page.goto("/dashboard/paypal-emulator-throw");

    const heading = page.getByRole("heading", {
      level: 1,
      name: "PayPal Emulator could not load this page",
    });
    const alert = page
      .getByRole("alert")
      .filter({ hasText: "PayPal Emulator could not load this page" });
    await expect(heading).toBeVisible();
    await expect(alert).toBeVisible();
    await expect(heading).toBeFocused();
    // The boundary shows the error, and it is OUR error, not Next's screen.
    await expect(page.getByText(/Forced dashboard failure/)).toBeVisible();
    // A client-side throw carries no digest, so there is no reference line
    // to search the server log for, not even an empty one.
    await expect(alert).not.toContainText("digest");

    // The recovery advice names the narrow route first and warns before the
    // destructive one: it never tells the developer to delete the data
    // directory without saying that the credentials go with it (#845).
    await expect(alert).not.toContainText(/delete .*\.paypal-emulator\/?,/);
    await expect(
      alert.getByRole("link", { name: "Reset all data in Settings" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/settings?tab=maintenance#danger-zone",
    );
    await expect(alert).toContainText(
      "Deleting the whole data directory also deletes your stored sandbox credentials.",
    );

    // The dashboard chrome survives: this boundary is inside the layout, so a
    // page-level throw must not take the sidebar with it.
    await expect(
      page.getByRole("link", { name: "Overview" }).first(),
    ).toBeVisible();

    // The chrome renders no page title (components/layout/header), so the
    // boundary's heading is the page's one <h1>. axe rates a page with none
    // moderate, which the severity-gated audit below would only print.
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expectNoViolationsOfRule(
      page,
      "the dashboard error boundary",
      "page-has-heading-one",
    );
    await expectNoSeriousA11yViolations(page, "the dashboard error boundary");

    // Keyboard only, from the focused heading: Tab reaches "Try again", then
    // the Settings link, and Enter on the button recovers.
    const retry = page.getByRole("button", { name: "Try again" });
    await page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Reset all data in Settings" }),
    ).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(retry).toBeFocused();

    await disarm(page, "dashboard");
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("throw-recovered")).toBeVisible();
    await expect(heading).toHaveCount(0);
  });

  test("the root boundary renders outside the dashboard, and recovers", async ({
    page,
  }) => {
    await page.goto("/paypal-emulator-throw");

    const heading = page.getByRole("heading", {
      level: 1,
      name: "PayPal Emulator hit an unexpected error",
    });
    const alert = page
      .getByRole("alert")
      .filter({ hasText: "PayPal Emulator hit an unexpected error" });
    await expect(heading).toBeVisible();
    await expect(alert).toBeVisible();
    await expect(heading).toBeFocused();
    await expect(page.getByText(/Forced root failure/)).toBeVisible();
    await expect(alert).not.toContainText("digest");
    await expect(alert).not.toContainText(/delete .*\.paypal-emulator\/?,/);
    await expect(alert).toContainText(
      "Deleting the whole data directory also deletes your stored sandbox credentials.",
    );
    // This boundary also catches the dashboard layout's own database reads,
    // and Settings mounts that layout, so the link can land back here: the
    // file-level step follows it, naming the files and their sidecars.
    await expect(
      alert.getByRole("link", { name: "Reset all data in Settings" }),
    ).toBeVisible();
    await expect(alert).toContainText(
      "If Settings does not open either, stop PayPal Emulator again and delete only the current environment's database files",
    );
    await expect(alert).toContainText(
      "together with the -wal and -shm files beside it.",
    );

    // Nothing above this boundary renders a landmark or a heading, so it
    // brings the page's whole outline: one <main>, one <h1>.
    await expectPageOutline(
      page,
      "the root error boundary",
      "PayPal Emulator hit an unexpected error",
    );
    await expectNoSeriousA11yViolations(page, "the root error boundary");

    await disarm(page, "root");
    await page.getByRole("button", { name: "Try again" }).click();

    await expect(page.getByTestId("throw-recovered")).toBeVisible();
    await expect(heading).toHaveCount(0);
  });

  // A Server Component's throw reaches the boundary under `next start` with
  // Next's generic message and a digest (node_modules/next/dist/docs/01-app/
  // 03-api-reference/03-file-conventions/error.md, "error.message"). The
  // digest is then the developer's only way to find the real error in the
  // server log, so both segment boundaries have to show it (#845).
  for (const { boundary, path, heading, message } of [
    {
      boundary: "dashboard",
      path: "/dashboard/paypal-emulator-throw?on=server",
      heading: "PayPal Emulator could not load this page",
      message: "Forced dashboard server failure",
    },
    {
      boundary: "root",
      path: "/paypal-emulator-throw?on=server",
      heading: "PayPal Emulator hit an unexpected error",
      message: "Forced root server failure",
    },
  ]) {
    test(`the ${boundary} boundary shows the digest when the message is replaced`, async ({
      page,
    }) => {
      await page.goto(path);

      const alert = page.getByRole("alert").filter({ hasText: heading });
      await expect(
        alert.getByRole("heading", { level: 1, name: heading }),
      ).toBeFocused();
      // The message really was replaced, which is the state under test: the
      // e2e servers run `next start`, never `next dev`.
      await expect(alert).not.toContainText(message);
      await expect(alert).toContainText(
        /Search the server log for this digest: \S+/,
      );
      // A state of its own for axe: the replaced message is one long line,
      // which a box that scrolled instead of wrapping would hide.
      await expectNoSeriousA11yViolations(
        page,
        `the ${boundary} error boundary with a digest`,
      );
    });
  }

  test("the throw routes do not exist without PAYPAL_EMULATOR_E2E", async ({
    request,
  }) => {
    // Only the offline e2e server sets PAYPAL_EMULATOR_E2E=1 (playwright.config.ts).
    // On any other server the routes must be indistinguishable from absent —
    // otherwise this seam would be a way to crash somebody's PayPal Emulator.
    const other = `http://localhost:${SWITCH_PORT}`;
    for (const path of [
      "/paypal-emulator-throw",
      "/dashboard/paypal-emulator-throw",
    ]) {
      const res = await request.get(`${other}${path}`);
      expect(res.status()).toBe(404);
    }
  });
});
