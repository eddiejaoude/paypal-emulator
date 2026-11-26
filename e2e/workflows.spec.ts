import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { PROXY, approveOrder, authed } from "./support/api";
import { expectNoSeriousA11yViolations } from "./support/axe";
import {
  gotoDashboard,
  waitForShellHydrated,
  waitForSoftNavigation,
} from "./support/navigation";
import { WORKFLOW_FORMAT, WORKFLOW_VERSION } from "@/lib/workflow";

/**
 * Saved API workflows (#361), driven through the UI on the OFFLINE server, so
 * every step really goes through PayPal Emulator's recording proxy to the emulator.
 *
 * What is asserted is what the issue promises a developer:
 *   • the checkout example runs create, approve, capture (with its webhook)
 *     and refund, pausing for the buyer instead of pretending approval is
 *     headless, and passes once the buyer approves in the new tab;
 *   • a failed assertion names the step, the check, what was expected and
 *     what was observed, and links the recorded API request that failed;
 *   • a retry continues THAT run from the failure and resends the same
 *     PayPal-Request-Id, so the retried capture is the same operation;
 *   • a request already sent, from API Requests or the Explorer, becomes a
 *     step; a broken definition is refused with every problem listed; and a
 *     workflow can be edited and deleted;
 *   • the Run in CI card hands a headless workflow a copyable step carrying
 *     its id, which the run route passes, and tells a workflow with a buyer
 *     approval step why it cannot run in CI instead (#1254).
 *
 * @action createWorkflow
 * @action saveWorkflowDefinition
 * @action deleteWorkflow
 * @action addStepToWorkflow
 * @action runWorkflow
 * @action resumeWorkflowRun
 * @action retryWorkflowRun
 * @route /api/paypal-emulator/workflows
 * @route /api/paypal-emulator/workflows/run
 */

/** The run summary card: its heading names the run, its chip the state. */
function runSummary(page: Page): Locator {
  return page
    .getByRole("status")
    .filter({ has: page.getByRole("heading", { name: /^Run wr-/ }) });
}

/** One step's record on the run page, by its 1-based number. */
function stepRecord(page: Page, n: number): Locator {
  return page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: new RegExp(`^Step ${n}: `) }),
  });
}

/**
 * Click a button and wait for its effect, re-clicking if the first click
 * landed before React hydrated (the approval page is a fresh document).
 */
async function clickUntil(
  button: Locator,
  effect: () => Promise<void>,
): Promise<void> {
  await expect(button).toBeVisible();
  await expect(async () => {
    if (await button.isVisible()) await button.click();
    await effect();
  }).toPass({ timeout: 10_000 });
}

/**
 * A create, approve, capture sequence whose order amount ends in .59: the
 * emulator answers that order's FIRST capture 500 and the next one 201
 * (lib/emulator/failures.ts), which is the failure a retry exists for.
 */
function flakyCaptureDefinition(name: string): string {
  return JSON.stringify(
    {
      format: WORKFLOW_FORMAT,
      version: WORKFLOW_VERSION,
      name,
      steps: [
        {
          kind: "request",
          name: "Create order",
          method: "POST",
          path: "/v2/checkout/orders",
          body: {
            intent: "CAPTURE",
            purchase_units: [
              { amount: { currency_code: "USD", value: "10.59" } },
            ],
          },
          extract: [
            { variable: "order_id", from: "json", pointer: "/id" },
            { variable: "approve_url", from: "link", rel: "approve" },
          ],
          assert: [{ kind: "status", equals: 201 }],
        },
        { kind: "approval", name: "Buyer approves", url: "{{approve_url}}" },
        {
          kind: "request",
          name: "Capture order",
          method: "POST",
          path: "/v2/checkout/orders/{{order_id}}/capture",
          body: {},
          assert: [{ kind: "status", equals: 201 }],
        },
      ],
    },
    null,
    2,
  );
}

/**
 * One create-order step and no approval, so headlessRefusal lets it through
 * and the Run in CI card offers its step (#1254).
 */
function headlessDefinition(name: string): string {
  return JSON.stringify({
    format: WORKFLOW_FORMAT,
    version: WORKFLOW_VERSION,
    name,
    steps: [
      {
        kind: "request",
        name: "Create order",
        method: "POST",
        path: "/v2/checkout/orders",
        body: {
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: "USD", value: "8.00" } }],
        },
        assert: [{ kind: "status", equals: 201 }],
      },
    ],
  });
}

test.describe("Workflows", () => {
  test("runs the checkout example: pauses for the buyer, resumes, passes", async ({
    page,
  }) => {
    await page.goto("/dashboard/workflows");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("Workflows");

    await page
      .getByRole("button", { name: "Add the checkout example" })
      .click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows\/wf-/);
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "Checkout: create, approve, capture, refund",
      }),
    ).toBeVisible();
    // The card hands the developer the recording proxy on this server's port,
    // the base URL Connect shows, not the emulator's unrecorded route (#1044).
    const base = new URL(
      await page.getByTestId("workflow-target").locator("code").innerText(),
    );
    expect([base.port, base.pathname]).toEqual([
      new URL(page.url()).port,
      "/api/paypal",
    ]);
    // A buyer approval step cannot run in CI: the card says why, in
    // headlessRefusal's own words, and offers nothing to copy (#1254).
    const ci = page.getByRole("region", { name: "Run in CI" });
    await expect(ci).toContainText("This workflow cannot run in CI.");
    await expect(ci).toContainText(
      "Step 2 (Buyer approves) waits for a buyer to approve in a browser, so this workflow cannot run headlessly.",
    );
    await expect(ci.getByRole("button")).toHaveCount(0);
    await expect(ci).not.toContainText("curl");

    await page.getByRole("button", { name: "Run workflow" }).click();
    await waitForSoftNavigation(page, /\?run=wr-[0-9a-f]{12}/);
    await expect(runSummary(page)).toContainText("Waiting for approval");
    await expect(stepRecord(page, 1)).toContainText("Passed");
    await expect(stepRecord(page, 1)).toContainText("{{order_id}}");
    await expect(
      page.getByText(/Step 2 \(Buyer approves\) is waiting/),
    ).toBeVisible();
    // A soft navigation: the title arrives with the route's metadata a moment
    // after the content, so wait for it before auditing (see a11y.spec.ts).
    await expect(page).toHaveTitle("Workflow · PayPal Emulator");
    await expectNoSeriousA11yViolations(
      page,
      "a workflow run paused for approval",
    );

    // The approval is a browser page for a buyer, opened in its own tab.
    const popup = page.waitForEvent("popup");
    await page
      .getByRole("link", { name: "Open the approval page (new tab)" })
      .click();
    const buyer = await popup;
    await clickUntil(
      buyer.getByRole("button", { name: "Approve payment" }),
      async () => {
        await buyer.waitForURL(/PayerID=/, { timeout: 2_000 });
      },
    );
    await buyer.close();

    // Resumed from the keyboard: the control is a real, focusable button.
    const resume = page.getByRole("button", {
      name: "Buyer approved, resume run",
    });
    await resume.focus();
    await expect(resume).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(runSummary(page)).toContainText("Passed", { timeout: 30_000 });
    await expect(stepRecord(page, 2)).toContainText("Approved");
    // The capture's webhook assertion waited for the delivery and found it.
    await expect(stepRecord(page, 3)).toContainText(
      "PAYMENT.CAPTURE.COMPLETED",
    );
    await expect(stepRecord(page, 3)).toContainText("Passed");
    await expect(stepRecord(page, 4)).toContainText("Passed");
    // The credential PayPal Emulator minted for the run is never part of its record.
    await expect(page.getByRole("main")).not.toContainText(
      /Bearer [A-Za-z0-9]/,
    );
  });

  test("hands a headless workflow to CI: a copyable step with its id that the run route passes (#1254)", async ({
    page,
    context,
    request,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/dashboard/workflows");
    await page
      .getByLabel("Workflow definition (JSON)")
      .fill(headlessDefinition("Create an order in CI (e2e)"));
    await page.getByRole("button", { name: "Import workflow" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows\/wf-/);
    const workflowId =
      /\/dashboard\/workflows\/(wf-[0-9a-f]{12})/.exec(page.url())?.[1] ?? "";
    expect(workflowId).not.toBe("");

    const ci = page.getByRole("region", { name: "Run in CI" });
    await expect(ci).not.toContainText("cannot run in CI");
    await expect(ci).toContainText(`workflows/${workflowId}.json`);
    // curl and jq are the only command-line tools the card names.
    await expect(ci).not.toContainText("workflows:run");
    await expect(
      ci.getByRole("link", { name: "Read the Run in CI guide" }),
    ).toHaveAttribute("href", "/docs/guides/run-in-ci");

    // Copying flips the button's name to "Copied".
    const copy = ci.getByRole("button", { name: "Copy CI step" });
    await copy.click();
    await expect(ci.getByRole("button", { name: "Copied" })).toBeVisible();
    const snippet = await page.evaluate(() => navigator.clipboard.readText());
    expect(snippet).toContain(
      "http://127.0.0.1:2999/api/paypal-emulator/workflows/run",
    );
    expect(snippet).toContain(`"workflowId":"${workflowId}"`);
    expect(snippet).toContain(`jq -e '., .status == "passed"'`);

    // The body the step sends, sent as written, runs this workflow to a pass.
    const body = /-d '([^']+)'/.exec(snippet)?.[1] ?? "";
    const run = await request.post("/api/paypal-emulator/workflows/run", {
      headers: { "content-type": "application/json" },
      data: body,
    });
    expect(run.status()).toBe(200);
    expect(await run.json()).toMatchObject({ status: "passed" });

    await expect(page).toHaveTitle("Workflow · PayPal Emulator");
    await expectNoSeriousA11yViolations(
      page,
      "a headless workflow's Run in CI card",
    );
  });

  test("names the failed step, check, expected and observed, then retries it with the same request id", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard/workflows");
    const importBox = page.getByLabel("Workflow definition (JSON)");
    await importBox.fill(
      flakyCaptureDefinition("Capture that fails once (e2e)"),
    );
    await page.getByRole("button", { name: "Import workflow" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows\/wf-/);

    await page.getByRole("button", { name: "Run workflow" }).click();
    await expect(runSummary(page)).toContainText("Waiting for approval");
    const href = await page
      .getByRole("link", { name: "Open the approval page (new tab)" })
      .getAttribute("href");
    const orderId = new URL(
      href ?? "",
      "http://paypal-emulator.test",
    ).searchParams.get("token");
    expect(orderId).toBeTruthy();
    await approveOrder(request, orderId ?? "");

    await page
      .getByRole("button", { name: "Buyer approved, resume run" })
      .click();
    const failure = page
      .getByRole("alert")
      .filter({ hasText: "Step 3 (Capture order) failed" });
    await expect(failure).toContainText("HTTP status");
    await expect(failure).toContainText(/Expected\s*201/);
    await expect(failure).toContainText(/Observed\s*500/);
    await expect(runSummary(page)).toContainText("Failed");
    // A soft navigation: the title arrives with the route's metadata a moment
    // after the content, so wait for it before auditing (see a11y.spec.ts).
    await expect(page).toHaveTitle("Workflow · PayPal Emulator");
    await expectNoSeriousA11yViolations(page, "a failed workflow run");

    const firstAttempt = await stepRecord(page, 3).textContent();
    const requestId = /PayPal-Request-Id\s*(\S+?)\./.exec(
      firstAttempt ?? "",
    )?.[1];
    expect(requestId).toBeTruthy();

    // The failure links the exact call that answered 500.
    const runUrl = page.url();
    await failure
      .getByRole("link", { name: "Open the API request that failed" })
      .click();
    await waitForSoftNavigation(page, /\/dashboard\/requests\?log=req-/);
    await expect(page.getByText("One recorded call")).toBeVisible();
    await expect(page.getByRole("main")).toContainText(
      `/v2/checkout/orders/${orderId}/capture`,
    );
    // The link names one call, so that call is open with its answer (#1261).
    const linkedCall = page.getByRole("button", {
      name: `Collapse request POST /v2/checkout/orders/${orderId}/capture`,
    });
    await expect(linkedCall).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByText("Response headers", { exact: true }),
    ).toBeVisible();
    // Applying another filter keeps the workflow's exact-row lookup. The
    // filter form submits from FormData, so the linked log id must ride as a
    // hidden input rather than disappear on the first investigation.
    const filters = page.getByRole("region", { name: "Search and filter" });
    // A linked call's id is a hidden input, so the Filters disclosure
    // arrives closed (#1231).
    await page
      .getByTestId("requests-filters-disclosure")
      .locator("summary")
      .click();
    await filters.getByLabel("Status", { exact: true }).selectOption("failed");
    await filters.getByRole("button", { name: "Apply filters" }).click();
    await waitForSoftNavigation(page, /\?status=failed&log=req-/);
    await expect(
      page.getByText(/1 call that matches every active filter/),
    ).toBeVisible();
    // Still open beside the other filter.
    await expect(linkedCall).toHaveAttribute("aria-expanded", "true");
    await page.goto(runUrl);

    await page.getByRole("button", { name: "Retry from step 3" }).click();
    await expect(runSummary(page)).toContainText("Passed", { timeout: 30_000 });
    await expect(stepRecord(page, 3)).toContainText("sent 2 times in this run");
    await expect(stepRecord(page, 3)).toContainText(requestId ?? "");
  });

  test("refuses a broken definition with every problem, then saves an edit and deletes", async ({
    page,
  }) => {
    await page.goto("/dashboard/workflows");
    await page.getByLabel("Workflow definition (JSON)").fill(
      JSON.stringify({
        format: WORKFLOW_FORMAT,
        version: WORKFLOW_VERSION,
        name: "",
        steps: [
          {
            kind: "request",
            method: "POST",
            path: "https://api-m.sandbox.paypal.com/v2/checkout/orders",
          },
        ],
      }),
    );
    await page.getByRole("button", { name: "Import workflow" }).click();
    const problems = page.getByRole("list", {
      name: "Problems in the definition",
    });
    await expect(problems).toBeVisible();
    // More than one problem is listed in one attempt.
    expect(await problems.getByRole("listitem").count()).toBeGreaterThan(1);
    await expect(page).toHaveURL(/\/dashboard\/workflows$/);

    await page.getByLabel("Workflow name").fill("Edit and delete (e2e)");
    await page.getByRole("button", { name: "Create workflow" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows\/wf-/);
    await expect(
      page.getByText("No steps yet. Add a request from API Requests"),
    ).toBeVisible();

    const editor = page.getByLabel("Definition", { exact: true });
    const text = await editor.inputValue();
    await editor.fill(
      text.replace('"Edit and delete (e2e)"', '"Edited workflow (e2e)"'),
    );
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: "Edited workflow (e2e)" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Delete workflow" }).click();
    await expect(
      page.getByText("Delete this workflow and its runs in this mode?"),
    ).toBeVisible();
    await page.getByRole("button", { name: "Delete workflow" }).click();
    await waitForSoftNavigation(page, /\/dashboard\/workflows$/);
    await expect(
      page.getByRole("link", { name: "Edited workflow (e2e)" }),
    ).toHaveCount(0);
  });

  test("turns a recorded request and an Explorer draft into steps", async ({
    page,
    request,
  }) => {
    const requestId = `e2e-workflow-${Date.now()}`;
    const sent = await request.post(`${PROXY}/v2/checkout/orders`, {
      headers: {
        ...(await authed(request)),
        "Content-Type": "application/json",
        "PayPal-Request-Id": requestId,
      },
      data: {
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "12.00" } }],
      },
    });
    expect(sent.status()).toBe(201);
    expect(sent.headers()["x-paypal-emulator-log-id"]).toMatch(/^req-/);

    await page.goto(
      `/dashboard/requests?requestId=${encodeURIComponent(requestId)}`,
    );
    await page
      .getByRole("button", {
        name: /Expand request POST \/v2\/checkout\/orders/,
      })
      .first()
      .click();
    await page.getByRole("button", { name: "Add to workflow" }).click();
    const fromRow = page.getByRole("form", { name: "Add to workflow" });
    await fromRow.getByLabel("Workflow", { exact: true }).selectOption({
      label: "New workflow",
    });
    await fromRow
      .getByLabel("New workflow name")
      .fill("From a recorded call (e2e)");
    await fromRow.getByRole("button", { name: "Add as a step" }).click();
    await expect(fromRow.getByRole("status")).toContainText("Added as step 1.");
    await fromRow.getByRole("link", { name: "Open the workflow" }).click();
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "From a recorded call (e2e)",
      }),
    ).toBeVisible();
    const workflowUrl = page.url();
    await expect(
      page.getByText("Step 1: POST /v2/checkout/orders"),
    ).toBeVisible();
    // The PayPal-Request-Id the call carried is not kept: each run mints its own.
    await expect(
      page.getByLabel("Definition", { exact: true }),
    ).not.toContainText(requestId);

    // Both presses below land on handlers only once React has hydrated the
    // page: the save-step form mounts from the disclosure's toggle handler,
    // and Run workflow is an onClick button. A press before that is
    // swallowed and surfaces only as a wait running out (#920).
    await gotoDashboard(
      page,
      "/dashboard/explorer?op=POST+%2Fv2%2Fcheckout%2Forders",
    );
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();
    await waitForShellHydrated(page);
    await page.getByText("Save as a workflow step").click();
    const fromDraft = page.getByRole("form", { name: "Add to workflow" });
    await fromDraft.getByLabel("Workflow", { exact: true }).selectOption({
      label: "From a recorded call (e2e)",
    });
    const addStep = fromDraft.getByRole("button", { name: "Add as a step" });
    // Where keyboard focus puts it is on screen. In the sticky rail it was
    // not (focused at y=744-786 in a 720px window), and every click here
    // first spent Playwright's scroll retries on it, one in twenty without
    // ever landing (#920).
    await addStep.focus();
    await expect(addStep).toBeInViewport();
    await addStep.click();
    await expect(fromDraft.getByRole("status")).toContainText(
      "Added as step 2.",
    );

    await gotoDashboard(page, workflowUrl);
    await expect(page.getByText(/^Step 2: /)).toBeVisible();
    await waitForShellHydrated(page);
    await page.getByRole("button", { name: "Run workflow" }).click();
    // The run is finished when its page is: the action runs every step,
    // then lands on ?run=<id>, and the summary card only exists once that
    // soft navigation commits. Same wait as the first test's run (#920).
    await waitForSoftNavigation(page, /\?run=wr-[0-9a-f]{12}/);
    await expect(runSummary(page)).toContainText("Passed");
  });
});
