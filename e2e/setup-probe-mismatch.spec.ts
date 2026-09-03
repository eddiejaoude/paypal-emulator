import { test, expect } from "./support/coverage-fixture";

/**
 * The setup probe's third state, against a server that really does hold a
 * different client id.
 *
 * This runs under the "switch" project, whose Studio boots with the dummy
 * PAYPAL_CLIENT_ID=test-client-id. That makes the disagreement genuine — the
 * server has credentials, they are not the ones typed into the wizard — which
 * is exactly the case that used to render the green "you're ready to go"
 * banner. No network stubbing: the branch is reached the way a developer
 * reaches it, by pasting into one project and restarting another.
 */

test("the probe reports a mismatch when the server holds a different id", async ({
  page,
}) => {
  await page.goto("/setup");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByLabel("Client ID").fill("A".repeat(25));
  await page.getByLabel("Client Secret").fill("B".repeat(25));
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(
    page.getByText(
      /Studio sees credentials, but they don't match what you entered here/,
    ),
  ).toBeVisible({ timeout: 15_000 });
  // Neither of the other two verdicts may appear for this state
  await expect(page.getByText(/Credentials detected/)).toHaveCount(0);
  await expect(page.getByText(/Not detected yet/)).toHaveCount(0);
});
