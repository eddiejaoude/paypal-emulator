import { test, expect } from "./support/coverage-fixture";
import { FORWARD_TARGET_ENV_LOCKED } from "@/lib/mode-copy";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { SINK_HOOK_URL, SINK_URL } from "./support/ports";

/**
 * Connect step 2 on the server whose forward target is set in its
 * environment (PAYPAL_EMULATOR_FORWARD_URL=SINK_HOOK_URL, the "forward"
 * project): the field is locked with the reason, exactly as on Settings
 * (#1244), and "Fire PAYMENT.CAPTURE.COMPLETED at my handler" delivers to
 * the recording sink, reports what it answered, and links to the stored
 * delivery (#1248).
 *
 * The sink is shared by the forwarding servers and never reset, so the
 * delivery is found by the event id the result links to.
 */

const FIRE = "Fire PAYMENT.CAPTURE.COMPLETED at my handler";

interface SinkDelivery {
  url: string;
  headers: Record<string, string>;
  body: string;
}

async function sinkInbox(): Promise<SinkDelivery[]> {
  const res = await fetch(`${SINK_URL}/_received`);
  return (await res.json()) as SinkDelivery[];
}

test.describe("Connect step 2 with the forward target in the environment", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/dashboard/connect");
    const tab = page
      .getByRole("tablist", { name: "Connect steps" })
      .getByRole("tab", { name: "2. Receive webhooks" });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  });

  test("the field is locked with the reason, and the environment sentence stays", async ({
    page,
  }) => {
    const step = page.getByRole("tabpanel", {
      name: "2. Receive webhooks",
      exact: true,
    });
    const field = step.getByLabel("Forward target URL");
    await expect(field).toBeDisabled();
    await expect(field).toHaveValue(SINK_HOOK_URL);
    await expect(field).toHaveAccessibleDescription(FORWARD_TARGET_ENV_LOCKED);
    await expect(step.getByRole("button", { name: "Save target" })).toHaveCount(
      0,
    );
    await expect(
      step.getByText(/It outranks this field\./).first(),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/connect step 2, target locked by the environment",
    );
  });

  test("the fire reaches the handler, reports its status, latency and answer, and links to the delivery", async ({
    page,
  }) => {
    const step = page.getByRole("tabpanel", {
      name: "2. Receive webhooks",
      exact: true,
    });
    const fire = step.getByRole("button", { name: FIRE });
    // From the keyboard: focus stays on the button through the result.
    await fire.focus();
    await page.keyboard.press("Enter");

    const result = step.getByTestId("fire-result");
    await expect(result).toContainText(/HTTP 200 · \d+ ms/, {
      timeout: 15_000,
    });
    await expect(result).toContainText("Your handler accepted it.");
    await expect(fire).toBeFocused();
    await expect(step.getByRole("alert")).toHaveCount(0);
    // The sink's own answer, as the attempt recorded it (#1220).
    await result
      .getByRole("button", { name: /^Response \(application\/json/ })
      .click();
    await expect(result).toContainText('"received": true');

    const link = result.getByRole("link", { name: "Open the delivery" });
    const href = (await link.getAttribute("href")) ?? "";
    const eventId = new URL(href, "http://localhost").searchParams.get("event");
    expect(eventId).toMatch(/^WH-MOCK-/);

    // It reached the handler, and carried the certificate URL step 2 shows.
    const delivery = (await sinkInbox()).find((d) =>
      d.body.includes(`"id":"${eventId}"`),
    );
    expect(delivery?.body).toContain(
      '"event_type":"PAYMENT.CAPTURE.COMPLETED"',
    );
    const certUrl = delivery?.headers["paypal-cert-url"] ?? "";
    expect(certUrl).toMatch(/\/v1\/notifications\/certs\/CERT-/);
    await expect(step.getByText(certUrl, { exact: true })).toBeVisible();

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/connect step 2, after a delivered fire",
    );

    await link.click();
    const drawer = page.getByRole("dialog", { name: /Webhook event/ });
    await expect(drawer).toContainText(eventId ?? "");
    await expect(drawer).toContainText("PAYMENT.CAPTURE.COMPLETED");
    await expect(drawer.getByText("HTTP 200").first()).toBeVisible();
  });

  test("two quick presses fire one event", async ({ page }) => {
    const step = page.getByRole("tabpanel", {
      name: "2. Receive webhooks",
      exact: true,
    });
    const before = (await sinkInbox()).length;
    const fire = step.getByRole("button", { name: FIRE });
    await fire.dblclick();
    await expect(step.getByTestId("fire-result")).toContainText("HTTP 200", {
      timeout: 15_000,
    });
    // Only this server fires at the sink during this spec.
    expect((await sinkInbox()).length).toBe(before + 1);
  });
});
