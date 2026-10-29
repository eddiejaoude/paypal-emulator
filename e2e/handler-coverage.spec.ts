import { test, expect } from "./support/coverage-fixture";
import { capturedOrder } from "./support/api";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * Handler coverage report — per-event-type verdicts on what the developer's
 * webhook handler has proven it can process.
 *
 * The e2e environment has no forward target, which is also the state a
 * developer opens PayPal Emulator in for the first time. Nothing can be covered
 * without somewhere to deliver, so the panel reports the missing target once
 * instead of 20 rows of gaps PayPal Emulator created itself. The measured side of the
 * report (rows, verdicts, the acceptance rate) is proven in
 * webhook-forward-policy.spec.ts, against a server that has a forward target
 * and a sink that answers 200.
 */

test.describe("Handler coverage", () => {
  test("reports the missing forward target once, instead of a wall of gaps", async ({
    page,
    request,
  }) => {
    // Guarantee at least one PAYMENT.CAPTURE.COMPLETED event exists,
    // independent of which other specs ran first — the zero-state must hold
    // even when PayPal Emulator HAS events, because it still has nowhere to send them.
    await capturedOrder(request, { amount: "21.00" });

    await page.goto("/dashboard/webhooks");
    const section = page.locator("section", {
      has: page.getByRole("heading", { name: "Handler Coverage" }),
    });
    await expect(section).toBeVisible();

    // One zero-state that names the fix, and a link to where the fix lives.
    await expect(
      section.getByText(
        "Coverage needs somewhere to deliver. Set your handler's URL as the forward target in Settings, then capture an order from the Test Lab.",
      ),
    ).toBeVisible();
    // The tab that mounts the field, and the field's own section: Settings
    // mounts one tab's sections at a time. Followed rather than only read,
    // because an href that resolves to a tab without the field would still
    // pass the attribute check.
    const setTarget = section.getByRole("link", {
      name: /Set the forward target/,
    });
    await expect(setTarget).toHaveAttribute(
      "href",
      "/dashboard/settings?tab=webhooks#forward-target",
    );

    // No red gap count, and nothing per-type to read a verdict from —
    // neither the chip strip nor the cards behind it: none of it says
    // anything about the developer's handler in this state.
    await expect(section.getByText(/critical gaps/)).toHaveCount(0);
    await expect(
      section.getByText("Not measured", { exact: true }),
    ).toBeVisible();
    await expect(section.getByText("PAYMENT.CAPTURE.COMPLETED")).toHaveCount(0);
    await expect(section.getByTestId("coverage-chips")).toHaveCount(0);
    await expect(section.getByTestId("coverage-detail")).toHaveCount(0);
    await expect(section.locator("li")).toHaveCount(0);

    // It lands on a control that can do what the copy says: a field that
    // takes the handler's URL, and the button that saves it (#1015).
    await setTarget.click();
    await waitForSoftNavigation(
      page,
      /\/dashboard\/settings\?tab=webhooks#forward-target$/,
    );
    await expect(page.getByLabel("Forward target URL")).toBeEditable();
    await expect(
      page.getByRole("button", { name: "Save target" }),
    ).toBeEnabled();
  });

  test("the Test Lab simulator is still reachable with the type preselected", async ({
    page,
  }) => {
    // The coverage rows' deep links are gone in this state, so the simulator
    // has to be reachable on its own — the zero-state's instruction to
    // "capture an order from the Test Lab" depends on it.
    await page.goto(
      "/dashboard/sandbox?simulate=" +
        encodeURIComponent("CHECKOUT.ORDER.APPROVED"),
    );
    await expect(
      page.getByRole("tab", { name: "Webhooks", selected: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Event type")).toHaveValue(
      "CHECKOUT.ORDER.APPROVED",
    );
  });
});
