import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { PROXY, approveOrder, authed, createOrder } from "./support/api";
import { SINK_HOOK_URL } from "./support/ports";

/**
 * The handler step, settled by a real forwarding attempt (#444).
 *
 * Five of the six guide steps settle from evidence PayPal Emulator recorded on its own
 * proxy, and e2e/journey-recording.spec.ts covers those on the offline server.
 * The sixth is the developer's own code answering, so it needs a forwarding
 * target to answer at all: on a server with PAYPAL_EMULATOR_FORWARD_URL empty the step
 * can only ever say "Not configured", which is exactly what that spec
 * asserts. This one runs on the "forward" project instead, whose PayPal Emulator
 * points at the sink in e2e/support/forward-sink.mjs (playwright.config.ts),
 * so the attempt PayPal Emulator records is a request a handler really received.
 *
 * Nothing here reloads, and that is the assertion rather than a detail of how
 * it is written. The forward is fire-and-forget from the receive path, so its
 * status lands on the stored delivery seconds after the event itself: without
 * the nudge that follows each recorded attempt (eventBus.emit(REFRESH_UI) in
 * lib/webhook-ingest.ts, and the WEBHOOK_RECEIVED the emulator's own delivery
 * path emits in lib/emulator/events.ts) the step would sit on "Waiting" until
 * the developer pressed reload on a result PayPal Emulator already had. Asserted after
 * a reload, this test would pass with both of those lines deleted.
 *
 * @action startRecordingAction
 * @action discardRecordingAction
 */

/**
 * Progress, read from the live region the guide announces it in. That region
 * is the accessibility contract for "a step just settled", so asserting on it
 * checks the announcement and the count at once.
 */
function progress(page: Page) {
  return page
    .getByRole("status")
    .filter({ hasText: /of 6 steps checked/ })
    .first();
}

/**
 * One row of the selected step's evidence table, addressed by the field name
 * the projection gives it: the name is the term, and the recorded value is
 * the definition beside it. Read as a pair, so a field that lost its value
 * cannot pass on the label alone.
 */
function evidenceValue(panel: Locator, field: string): Locator {
  return panel
    .getByRole("term")
    .filter({ hasText: new RegExp(`^${field}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

/**
 * Land on the record page with no session open.
 *
 * A recording is global state by design — the proxy can only stamp one
 * session id — and this project's PayPal Emulator is shared with the other specs that
 * need a forwarding target, so the session this test reasons about has to be
 * one it opened itself.
 */
async function withNoOpenRecording(page: Page): Promise<void> {
  await page.goto("/dashboard/journeys/record");
  // Wait for whichever of the two states the server rendered before reading
  // it: asking too early answers "no session" for any page.
  const discard = page.getByRole("button", { name: "Discard recording" });
  await expect(
    page
      .getByRole("button")
      .filter({ hasText: /^(Start recording|Discard recording)$/ })
      .first(),
  ).toBeVisible();
  if (await discard.isVisible()) {
    await discard.click();
    await page
      .getByRole("alertdialog", { name: "Discard this recording?" })
      .getByRole("button", { name: "Discard recording" })
      .click();
  }
  await expect(
    page.getByRole("button", { name: "Start recording" }),
  ).toBeVisible();
}

test.describe.configure({ mode: "serial" });

test.describe("Guided journey recording with a forwarding target", () => {
  test("settles the handler step live from the forwarding attempt it recorded", async ({
    page,
    request,
  }) => {
    await withNoOpenRecording(page);
    await page.getByRole("button", { name: "Start recording" }).click();
    await expect(progress(page)).toContainText("1 of 6 steps checked");

    const { id } = await createOrder(request, { base: PROXY, amount: "62.00" });
    await expect(progress(page)).toContainText("2 of 6 steps checked", {
      timeout: 15_000,
    });

    // A target is configured, so the handler step waits on a forward that is
    // genuinely due rather than reporting itself unconfigured.
    await expect(
      page.getByRole("button", {
        name: /Waiting Application handler accepted or rejected/,
      }),
    ).toBeVisible();

    // Approve as the buyer and capture: the capture is what makes the
    // emulator generate the webhook, and the webhook is what PayPal Emulator forwards.
    await approveOrder(request, id);
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);

    // All six, with no reload between the capture and this expectation: the
    // delivery was verified, forwarded, and answered, and the count moved on
    // its own as each of those was recorded.
    await expect(progress(page)).toContainText("6 of 6 steps checked", {
      timeout: 25_000,
    });
    const handler = page.getByRole("button", {
      name: /Completed Application handler accepted or rejected/,
    });
    await expect(handler).toBeVisible();

    // The evidence is the attempt itself: where PayPal Emulator sent it, what came
    // back, and how many times it tried. A step that said "Completed" over
    // anything less would be the unearned claim this guide exists to stop.
    await handler.click();
    const panel = page.getByRole("complementary", { name: "Selected step" });
    await expect(
      panel.getByText("Forwarding attempt", { exact: true }),
    ).toBeVisible();
    await expect(evidenceValue(panel, "Target")).toHaveText(SINK_HOOK_URL);
    await expect(evidenceValue(panel, "Status")).toHaveText("200");
    await expect(evidenceValue(panel, "Attempts")).toHaveText("1");

    /* This project's PayPal Emulator is shared, and an open session stamps its
       recording id onto every proxy call that follows, so this one closes
       itself rather than leaving the next spec inside it. */
    await page.getByRole("button", { name: "Discard recording" }).click();
    await page
      .getByRole("alertdialog", { name: "Discard this recording?" })
      .getByRole("button", { name: "Discard recording" })
      .click();
    await expect(
      page.getByRole("button", { name: "Start recording" }),
    ).toBeVisible();
  });
});
