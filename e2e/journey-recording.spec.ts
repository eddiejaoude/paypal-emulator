import type { Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { PROXY, approveOrder, authed, createOrder } from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { waitForSoftNavigation } from "./support/navigation";

/**
 * Guided journey recording, end to end (#444, #356).
 *
 * The walk a developer takes on a fresh installation: the empty Journeys
 * page, a source, an open recording, a real checkout through PayPal Emulator's proxy,
 * and the saved journey it becomes. Every assertion below is about evidence
 * PayPal Emulator recorded, because that is the whole claim of the feature: a step
 * checks itself off from a request, a response, a resource state, a webhook
 * payload or a forwarding attempt, and from nothing else.
 *
 * The steps are asserted WITHOUT reloading the page. The proxy emits
 * REFRESH_UI as it records, the header's EventSource turns that into
 * router.refresh(), and the server re-correlates: if liveness broke, these
 * expectations would time out rather than pass on a manual reload.
 *
 * One test reloads on purpose, and it is the opposite claim: a recording is
 * server state, so the session and the steps it has already checked off have
 * to survive a page that was thrown away and rendered again.
 *
 * This project runs offline with PAYPAL_EMULATOR_FORWARD_URL empty
 * (playwright.config.ts), so the handler step has nothing to forward to and
 * settles as "Not configured" rather than waiting on a target that does not
 * exist. That is the honest answer, and it is the one asserted here.
 *
 * @action startRecordingAction
 * @action saveRecordingAction
 * @action discardRecordingAction
 * @action switchFocusAction
 * @action keepSeparateAction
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
 * Land on the record page with no session open.
 *
 * The suite shares one PayPal Emulator, and a recording is global state by design:
 * the proxy can only stamp one session id. A spec that assumed the chooser
 * inherited whatever an earlier run left open, so it discards first, which is
 * also the control this asserts elsewhere.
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

test.describe("Guided journey recording", () => {
  test("records a checkout from the proxy and saves it as history", async ({
    page,
    request,
  }) => {
    await withNoOpenRecording(page);

    // The chooser names the target a session opened now would record, and the
    // recommended source is the developer's own application.
    await expect(
      page.getByText("PayPal Emulator will record against the local emulator", {
        exact: false,
      }),
    ).toBeVisible();
    await page.getByRole("radio", { name: /My application/ }).check();
    await page.getByRole("button", { name: "Start recording" }).click();

    // Only the session's own step is checked: nothing has been recorded yet.
    const count = progress(page);
    await expect(count).toContainText("1 of 6 steps checked");
    await expect(
      page.getByText(
        "Nothing recorded yet. The first request your application sends",
        { exact: false },
      ),
    ).toBeVisible();

    // A real create order through the proxy, exactly as an SDK pointed at
    // PayPal Emulator would send it.
    const { id } = await createOrder(request, { base: PROXY, amount: "84.00" });

    // No reload: the recorded call is what flips the step.
    await expect(count).toContainText("2 of 6 steps checked", {
      timeout: 15_000,
    });
    await expect(page.getByText(id, { exact: false }).first()).toBeVisible();

    // Approve as the buyer, then capture: approval settles from the accepted
    // capture or from the order's own state, never from elapsed time.
    await approveOrder(request, id);
    const capture = await request.post(
      `${PROXY}/v2/checkout/orders/${id}/capture`,
      { headers: await authed(request) },
    );
    expect(capture.status()).toBe(201);

    // Create, approve, capture and the emulator's generated webhook: five of
    // six, with the handler step unconfigured in this project.
    await expect(count).toContainText("5 of 6 steps checked", {
      timeout: 20_000,
    });
    await expect(
      page.getByRole("button", {
        name: /Not configured Application handler accepted or rejected/,
      }),
    ).toBeVisible();

    // Selecting a checklist step focuses its evidence and its trace row.
    await page
      .getByRole("button", { name: /Capture completed or failed$/ })
      .click();
    const panel = page.getByRole("complementary", { name: "Selected step" });
    await expect(panel.getByText("Capture response")).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Capture order/ }),
    ).toHaveAttribute("aria-current", "true");

    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/journeys/record with a settled recording",
    );

    // Save: the journey becomes read-only history at its own URL.
    await page.getByRole("button", { name: "Save journey" }).click();
    await waitForSoftNavigation(
      page,
      /\/dashboard\/journeys\/jr_[a-f0-9]+\?saved=1/,
    );
    await expect(
      page.getByRole("status").filter({ hasText: "Saved." }),
    ).toBeVisible();
    await expect(
      page.getByText("Recorded from your application").first(),
    ).toBeVisible();

    // And THIS journey is listed as the developer's own history. Matched by
    // its own id: a retry saves another 84.00 checkout, and "some row says
    // 84.00" would pass while linking to the wrong one.
    const savedPath = new URL(page.url()).pathname;
    await page.getByRole("link", { name: "Back to journeys" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/journeys$/);
    await expect(page.locator(`a[href="${savedPath}"]`)).toContainText(
      "Checkout for 84.00 USD, captured",
    );
    await expect(
      page.getByRole("heading", { name: "Example journeys" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: /^Successful checkout/ }),
    ).toHaveAttribute(
      "href",
      "/dashboard/journeys/examples/successful-checkout",
    );
  });

  test("keeps a second checkout as its own journey, and discards on request", async ({
    page,
    request,
  }) => {
    await withNoOpenRecording(page);
    await page.getByRole("button", { name: "Start recording" }).click();
    await expect(progress(page)).toContainText("1 of 6 steps checked");

    const first = await createOrder(request, {
      base: PROXY,
      amount: "12.00",
    });
    await expect(progress(page)).toContainText("2 of 6 steps checked", {
      timeout: 15_000,
    });
    const second = await createOrder(request, {
      base: PROXY,
      amount: "34.00",
    });
    expect(second.id).not.toBe(first.id);

    // Concurrent roots are never merged: the developer is asked.
    const offer = page.getByRole("status").filter({
      hasText: "A second create order request arrived",
    });
    await expect(offer).toBeVisible({ timeout: 15_000 });
    await offer
      .getByRole("button", { name: "Keep it as a separate journey" })
      .click();

    // Answered once: the offer does not come back, and the preserved checkout
    // is now a journey of its own.
    await expect(offer).toBeHidden({ timeout: 15_000 });
    await expect(progress(page)).toContainText("2 of 6 steps checked");

    // Discarding asks first, and keeps nothing.
    await page.getByRole("button", { name: "Discard recording" }).click();
    const confirm = page.getByRole("alertdialog", {
      name: "Discard this recording?",
    });
    await expect(
      confirm.getByRole("button", { name: "Keep recording" }),
    ).toBeFocused();
    await confirm.getByRole("button", { name: "Discard recording" }).click();
    await expect(
      page.getByRole("button", { name: "Start recording" }),
    ).toBeVisible();

    await page.goto("/dashboard/journeys");
    await expect(
      page.getByRole("link", { name: /Checkout for 34.00 USD/ }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: /Checkout for 12.00 USD/ }),
    ).toBeHidden();
  });

  test("restores the open session and its recorded steps after a reload", async ({
    page,
    request,
  }) => {
    await withNoOpenRecording(page);
    await page.getByRole("button", { name: "Start recording" }).click();
    await expect(progress(page)).toContainText("1 of 6 steps checked");

    const { id } = await createOrder(request, { base: PROXY, amount: "71.00" });
    await expect(progress(page)).toContainText("2 of 6 steps checked", {
      timeout: 15_000,
    });

    /* The session id as the page prints it: "rec_" and 12 hex digits
       (lib/journey-store.ts). Read from the session line BEFORE the reload,
       because what this asserts afterwards is that the same session is still
       open rather than that some session is: a reload that lost the old one
       and opened a new one would also show an id here. */
    const printedId = page.getByText(/^rec_[0-9a-f]{12}$/).first();
    const sessionId = (await printedId.textContent()) ?? "";
    expect(sessionId).toMatch(/^rec_[0-9a-f]{12}$/);

    await page.reload();

    // The same session, and a session rather than the chooser the page would
    // come back to if the reload had closed it.
    await expect(page.getByText(sessionId, { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Save journey" }),
    ).toBeVisible();

    // The same count, off the same recorded evidence: the create order call
    // is still on the trace and still the thing that checked step 2 off.
    await expect(progress(page)).toContainText("2 of 6 steps checked");
    await expect(page.getByText(id, { exact: false }).first()).toBeVisible();
  });

  test("saves an incomplete journey that names the step it stopped waiting on", async ({
    page,
    request,
  }) => {
    await withNoOpenRecording(page);
    await page.getByRole("button", { name: "Start recording" }).click();
    await expect(progress(page)).toContainText("1 of 6 steps checked");

    // One create order and nothing else. No buyer approves it and nothing
    // captures it, so the recording is stopped with step 3 still waiting.
    await createOrder(request, { base: PROXY, amount: "23.00" });
    await expect(progress(page)).toContainText("2 of 6 steps checked", {
      timeout: 15_000,
    });

    await page.getByRole("button", { name: "Save journey" }).click();
    await waitForSoftNavigation(
      page,
      /\/dashboard\/journeys\/jr_[a-f0-9]+\?saved=1/,
    );

    // Labeled incomplete, and the label NAMES the step it stopped on:
    // "incomplete" on its own sends the developer looking for evidence that
    // was never due. The chip is asserted exactly, so the banner's longer
    // sentence cannot stand in for it.
    await expect(
      page.getByText("Incomplete: 2 of 6", { exact: true }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Journey · PayPal Emulator");
    // The save is announced from the persistent live region, and the visible
    // outcome card carries the sentence that names the step.
    await expect(
      page.getByRole("status").filter({ hasText: "Saved." }),
    ).toBeAttached();
    const banner = page.getByText(/^Saved\. Incomplete: 2 of 6\./);
    await expect(banner).toContainText(
      "step 3 of 6 was still waiting when it was saved: Buyer approved",
    );

    // And the steps that never settled are kept as waits rather than turned
    // into verdicts: nothing in this journey failed, and a saved journey that
    // said one did would be making a claim no evidence supports.
    const guide = page.getByRole("list", { name: "Checkout guide" });
    await expect(
      guide.getByRole("button", { name: /Waiting when saved Buyer approved/ }),
    ).toBeVisible();
    await expect(guide).not.toContainText("Failed");
    await expect(
      page.getByText("Waiting never became a failure", { exact: false }),
    ).toBeVisible();

    /* The only state in the guide that no other audit reaches: a journey
       saved with later steps still unsettled is the one render that draws the
       quiet "waiting-later" chip, and that chip failed WCAG AA here at 4.12:1
       until it moved to zinc-400 (#444). */
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/journeys/<id> for a journey saved incomplete",
    );
  });

  test("answers an unknown journey id with the not-found page", async ({
    page,
  }) => {
    await page.goto("/dashboard/journeys/jr_does_not_exist");
    await expect(page.getByText(/does not exist|doesn't exist/i)).toBeVisible();
  });
});
