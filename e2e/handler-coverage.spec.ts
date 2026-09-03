import { test, expect } from "./support/coverage-fixture";
import { authed } from "./support/api";

/**
 * Handler coverage report — per-event-type verdicts on what the developer's
 * webhook handler has proven it can process.
 *
 * The e2e environment has no STUDIO_FORWARD_URL, which is also the state a
 * developer opens Studio in for the first time. Nothing can be covered
 * without somewhere to deliver, so the panel reports the missing target once
 * instead of 20 rows of gaps Studio created itself. The measured side of the
 * report (rows, verdicts, the acceptance rate) is proven in
 * webhook-forward-policy.spec.ts, against a server that has a forward target
 * and a sink that answers 200.
 */

const MOCK = "/api/mock";

test.describe("Handler coverage", () => {
  test("reports the missing forward target once, instead of a wall of gaps", async ({
    page,
    request,
  }) => {
    // Guarantee at least one PAYMENT.CAPTURE.COMPLETED event exists,
    // independent of which other specs ran first — the zero-state must hold
    // even when Studio HAS events, because it still has nowhere to send them.
    const create = await request.post(`${MOCK}/v2/checkout/orders`, {
      headers: await authed(request),
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "21.00" } }],
      },
    });
    const { id } = (await create.json()) as { id: string };
    await request.get(`${MOCK}/approve?token=${id}`);
    await request.post(`${MOCK}/v2/checkout/orders/${id}/capture`, {
      headers: await authed(request),
    });

    await page.goto("/dashboard/webhooks");
    const section = page.locator("section", {
      has: page.getByRole("heading", { name: "Handler Coverage" }),
    });
    await expect(section).toBeVisible();

    // One zero-state that names the fix, and a link to where the fix lives.
    await expect(
      section.getByText(
        "Coverage needs somewhere to deliver. Set STUDIO_FORWARD_URL in .env to your handler, then capture an order from the Test Lab.",
      ),
    ).toBeVisible();
    await expect(
      section.getByRole("link", { name: /Open Settings/ }),
    ).toHaveAttribute("href", "/dashboard/settings");

    // No red gap count, and nothing per-type to read a verdict from —
    // neither the chip strip nor the cards behind it: none of it says
    // anything about the developer's handler in this state.
    await expect(section.getByText(/critical gaps/)).toHaveCount(0);
    await expect(section.getByText("Not measured yet")).toBeVisible();
    await expect(section.getByText("PAYMENT.CAPTURE.COMPLETED")).toHaveCount(0);
    await expect(section.getByTestId("coverage-chips")).toHaveCount(0);
    await expect(section.getByTestId("coverage-detail")).toHaveCount(0);
    await expect(section.locator("li")).toHaveCount(0);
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
    await expect(page.getByLabel("Event type")).toHaveValue(
      "CHECKOUT.ORDER.APPROVED",
    );
  });
});
