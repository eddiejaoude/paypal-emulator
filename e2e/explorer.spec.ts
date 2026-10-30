import { test, expect } from "./support/coverage-fixture";
import { MOCK, authed, createOrder, disputedCapture } from "./support/api";
import {
  expectSameDocumentURL,
  waitForSoftNavigation,
} from "./support/navigation";
import { MODE_LABEL } from "@/lib/mode-copy";
import { NO_CALLS_FOR_ID } from "@/lib/request-correlation";

/**
 * The API Explorer, driven through the UI on the OFFLINE server, so its target
 * is the emulator and a send really reaches one.
 *
 * What is asserted here is the page's own promises, in the order a developer
 * meets them: the target is named before any control that makes a call, an
 * operation is findable by searching PayPal's own words, the form is built
 * from the published document rather than hand-written, the exact outgoing
 * request is on screen before Send, the call lands on API Requests, and an
 * operation the emulator does not serve says so instead of disappearing.
 *
 * The two refusals matter as much as the send: a draft that breaks PayPal's
 * contract is stopped with the field named and nothing is sent, and an
 * unparseable JSON body cannot silently discard the value the form holds.
 *
 * @action loadExplorerOperation
 * @action sendExplorerRequest
 */

const CREATE_ORDER = "POST /v2/checkout/orders";

/** `?op=` is the page's permalink, and the only state that belongs in a URL. */
function permalink(operationId: string): string {
  return `/dashboard/explorer?op=${encodeURIComponent(operationId)}`;
}

test.describe("API Explorer", () => {
  test("names the emulator as its target before offering any control", async ({
    page,
  }) => {
    await page.goto("/dashboard/explorer");
    await expect(
      page.getByRole("main").getByRole("heading", { level: 1 }),
    ).toHaveText("API Explorer");

    const target = page.getByTestId("explorer-target");
    await expect(target).toContainText(`Target: ${MODE_LABEL.offline}`);
    await expect(target).toBeInViewport();

    // The empty state offers common requests that need no input, as well as
    // the full catalog search.
    await expect(
      page.getByRole("heading", { name: "Quick requests" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: "GET List products /v1/catalogs/products: build request",
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Search all operations" }).click();
    await expect(page.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", {
        name: "GET List products /v1/catalogs/products: build request",
      }),
    ).toBeFocused();
  });

  test("opens and sends a quick request without required input", async ({
    page,
  }) => {
    await page.goto("/dashboard/explorer");

    await page
      .getByRole("button", {
        name: "GET List products /v1/catalogs/products: build request",
      })
      .click();
    await expectSameDocumentURL(page, /\?op=GET\+%2Fv1%2Fcatalogs%2Fproducts/);
    await expect(
      page.getByRole("heading", { name: "List products" }),
    ).toBeVisible();

    await page
      .getByRole("button", { name: "GET /v1/catalogs/products" })
      .click();
    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("200", { timeout: 15_000 });
    await expect(response).toContainText(MODE_LABEL.offline);
  });

  test("finds an operation by PayPal's own words and permalinks it", async ({
    page,
  }) => {
    await page.goto("/dashboard/explorer");

    const search = page.getByRole("combobox");
    await search.fill("create order");
    const option = page.getByRole("option", { name: /Create order/ }).first();
    await expect(option).toBeVisible();
    await option.click();

    // The selection IS the URL, so the address bar is a shareable link. The
    // body never goes in it: a draft can hold customer data.
    await expectSameDocumentURL(page, /\?op=POST\+%2Fv2%2Fcheckout%2Forders/);
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();
  });

  test("builds the form from the published document and previews the exact request", async ({
    page,
  }) => {
    await page.goto(permalink(CREATE_ORDER));
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();

    // The form is generated: `intent` is an enum in Orders v2, so it is a
    // select carrying PayPal's own two values and not a free-text box.
    const intent = page.getByLabel("intent Required", { exact: true });
    await expect(intent).toBeVisible();
    await expect(intent.locator("option")).toContainText(["CAPTURE"]);

    // The idempotency key is generated for a mutating call, so a retry of the
    // same draft cannot become a second order.
    const requestId = page.getByLabel("PayPal-Request-Id (optional)", {
      exact: true,
    });
    await expect(requestId).toHaveValue(/^paypal-emulator-/);

    // PayPal Emulator mints the credential, so the header is shown and refused rather
    // than missing: a developer reading PayPal's page has to see where it went.
    await expect(
      page.getByText("PayPal Emulator mints the token for every call"),
    ).toBeVisible();

    // And the refusal is tied to the field with aria-describedby, so the
    // field has to stay in the tab order for it to ever be announced:
    // readOnly and aria-disabled, never `disabled`.
    const authorization = page.getByLabel("Authorization (optional)", {
      exact: true,
    });
    await expect(authorization).toHaveAttribute("aria-disabled", "true");
    await expect(authorization).toHaveJSProperty("readOnly", true);
    await authorization.focus();
    await expect(authorization).toBeFocused();

    // The exact outgoing request, before anything is sent.
    const preview = page.getByRole("region", { name: "Request" });
    await expect(preview).toContainText("/api/paypal/v2/checkout/orders");
    await expect(preview).toContainText("Bearer");
    await expect(
      page.getByRole("button", { name: "Copy as curl" }),
    ).toBeVisible();
  });

  test("writes the request as PayPal Server SDK code, and as cURL", async ({
    page,
  }) => {
    await page.goto(permalink(CREATE_ORDER));
    await page.getByRole("tab", { name: "JSON" }).click();
    await page.getByLabel("Request body as JSON").fill(
      JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
      }),
    );
    await page
      .getByLabel("PayPal-Request-Id (optional)", { exact: true })
      .fill("paypal-emulator-e2e-code");

    const preview = page.getByRole("region", { name: "Request" });
    await preview.getByRole("button", { name: "Show code" }).click();
    await expect(
      preview.getByRole("button", { name: "Hide code" }),
    ).toHaveAttribute("aria-expanded", "true");

    // The SDK names: JSON keys become its properties and the enum string its
    // member, and the idempotency key travels as the SDK's own argument.
    const sdk = preview.getByRole("tabpanel", { name: "TypeScript SDK" });
    await expect(sdk).toContainText("@paypal/paypal-server-sdk@2.5.0");
    await expect(sdk).toContainText("intent: CheckoutPaymentIntent.Capture");
    await expect(sdk).toContainText("purchaseUnits: [");
    await expect(sdk).toContainText(
      'paypalRequestId: "paypal-emulator-e2e-code"',
    );
    await expect(sdk).not.toContainText("Bearer");

    // The keyboard reaches the other view the way every PayPal Emulator tablist does.
    await preview.getByRole("tab", { name: "TypeScript SDK" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(preview.getByRole("tabpanel", { name: "cURL" })).toContainText(
      "/api/paypal/v2/checkout/orders",
    );
  });

  test("says why an operation has no SDK code, and offers cURL in its place", async ({
    page,
  }) => {
    await page.goto(permalink("POST /v1/customer/disputes/{id}/escalate"));
    await page.getByLabel("id (required)", { exact: true }).fill("PP-D-1");

    const preview = page.getByRole("region", { name: "Request" });
    await preview.getByRole("button", { name: "Show code" }).click();
    const sdk = preview.getByRole("tabpanel", { name: "TypeScript SDK" });
    await expect(sdk).toContainText(
      "has no method for POST /v1/customer/disputes/PP-D-1/escalate",
    );
    await expect(sdk).toContainText(
      "/api/paypal/v1/customer/disputes/PP-D-1/escalate",
    );
  });

  test("refuses a draft that breaks the contract, naming the field, and sends nothing", async ({
    page,
  }) => {
    await page.goto(permalink(CREATE_ORDER));
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();

    // Empty the body through the JSON view, which is the one place a draft can
    // be made to disagree with the document.
    await page.getByRole("tab", { name: "JSON" }).click();
    await page.getByLabel("Request body as JSON").fill("{}");

    const requestId = await page
      .getByLabel("PayPal-Request-Id (optional)", { exact: true })
      .inputValue();

    await page.getByRole("button", { name: `${CREATE_ORDER}` }).click();

    const summary = page.getByRole("alert").filter({
      hasText: "PayPal Emulator did not send this request",
    });
    await expect(summary).toBeVisible();
    await expect(summary).toContainText("/purchase_units");

    // Refused on this machine, so the proxy never saw it: the log has no row
    // under the idempotency key the draft was carrying. Asserted by that key
    // rather than by the path, because the page ships a seeded sample session
    // that already contains Orders v2 calls.
    await page.goto(
      `/dashboard/requests?requestId=${encodeURIComponent(requestId)}`,
    );
    await expect(
      page.getByRole("main").getByText(NO_CALLS_FOR_ID),
    ).toBeVisible();
  });

  test("keeps the form intact while the JSON body does not parse", async ({
    page,
  }) => {
    await page.goto(permalink(CREATE_ORDER));
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();

    await page.getByRole("tab", { name: "JSON" }).click();
    await page.getByLabel("Request body as JSON").fill("{ oops");

    const send = page.getByRole("button", { name: `${CREATE_ORDER}` });
    await expect(send).toBeDisabled();
    await expect(
      page.getByText("The request body is not valid JSON"),
    ).toBeVisible();

    // The last valid value survives: the form still has the enum it had.
    await page.getByRole("tab", { name: "Form" }).click();
    await expect(page.getByLabel("intent Required")).toBeVisible();
  });

  test("sends a request to the emulator and lands it on API Requests", async ({
    page,
  }) => {
    await page.goto(permalink(CREATE_ORDER));
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();

    await page.getByRole("tab", { name: "JSON" }).click();
    await page.getByLabel("Request body as JSON").fill(
      JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
      }),
    );

    const requestId = await page
      .getByLabel("PayPal-Request-Id (optional)", { exact: true })
      .inputValue();

    await page.getByRole("button", { name: `${CREATE_ORDER}` }).click();

    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("201", { timeout: 15_000 });
    await expect(response).toContainText("CREATED");
    await expect(response).toContainText(MODE_LABEL.offline);

    // The call went through the recording proxy, so it is on the log, and the
    // link carries the idempotency key that finds it.
    await page.getByRole("link", { name: "Open in API Requests" }).click();
    await waitForSoftNavigation(
      page,
      `/dashboard/requests?requestId=${encodeURIComponent(requestId)}`,
    );
    await expect(
      page.getByRole("main").getByText("/v2/checkout/orders").first(),
    ).toBeVisible();
  });

  test("reads an order the emulator minted, whose id PayPal's own pattern refuses", async ({
    page,
    request,
  }) => {
    // PayPal Emulator's ids are readable and carry a dash (`ORD-4KJ2M9`), while Orders
    // v2 documents `id: ^[A-Z0-9]+$`. Enforcing the published pattern would
    // make "show me this order" unreachable offline, so the gate relaxes
    // parameter rules exactly as the emulator's own slices do.
    const order = await createOrder(request, { amount: "42.00" });

    await page.goto(permalink("GET /v2/checkout/orders/{id}"));
    await page.getByLabel("id (required)", { exact: true }).fill(order.id);
    await page
      .getByRole("button", { name: "GET /v2/checkout/orders/{id}" })
      .click();

    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("200", { timeout: 15_000 });
    await expect(response).toContainText(order.id);
  });

  test("gives an answer the whole screen, and hands the keyboard back", async ({
    page,
    request,
  }) => {
    // A real order is longer than the pane: the rail is 26rem wide and the
    // body is capped at half the viewport, so reading one means scrolling a
    // window. Expand is the way out of that window, and Escape is the way
    // back — with focus on the control that opened it, not on the page.
    const order = await createOrder(request, { amount: "42.00" });

    await page.goto(permalink("GET /v2/checkout/orders/{id}"));
    await page.getByLabel("id (required)", { exact: true }).fill(order.id);
    await page
      .getByRole("button", { name: "GET /v2/checkout/orders/{id}" })
      .click();

    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("200", { timeout: 15_000 });

    const expand = page.getByRole("button", { name: "Expand Response" });
    await expand.click();

    const overlay = page.getByRole("dialog", { name: "Response" });
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText(order.id);
    // The body, not a copy of the pane: the status line and the API Requests
    // link stay behind.
    await expect(overlay).not.toContainText("Open in API Requests");

    // Tab is kept inside. This needs a real browser: the body is in the tab
    // order because it scrolls, so it is the last stop, and without the trap
    // Tab off it would land on the page behind the backdrop.
    const close = overlay.getByRole("button", { name: "Close (Esc)" });
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(overlay.locator("pre")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(overlay).toBeHidden();
    await expect(expand).toBeFocused();
  });

  test("says an empty answer was empty, and offers nothing to expand", async ({
    page,
    request,
  }) => {
    // PayPal answers a patch with 204 and no body, and the emulator does the
    // same for an empty patch document. A pane that printed nothing there
    // would read as a send that never happened, and a control that opened an
    // empty overlay would be a lie.
    const order = await createOrder(request, { amount: "42.00" });

    await page.goto(permalink("PATCH /v2/checkout/orders/{id}"));
    await page.getByLabel("id (required)", { exact: true }).fill(order.id);
    await page.getByRole("tab", { name: "JSON" }).click();
    await page.getByLabel("Request body as JSON").fill("[]");
    await page
      .getByRole("button", { name: "PATCH /v2/checkout/orders/{id}" })
      .click();

    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("204", { timeout: 15_000 });
    await expect(response).toContainText("This answer had an empty body.");
    await expect(
      page.getByRole("button", { name: "Expand Response" }),
    ).toHaveCount(0);
  });

  test("sends a dispute action the emulator serves, escalate included", async ({
    page,
    request,
  }) => {
    // The router serves the merchant's dispute responses, so the catalog has
    // to say so: Send stays on and the call reaches the emulator (#695). A
    // .79 capture disputes itself, which gives escalate an inquiry to act on.
    const { disputeId } = await disputedCapture(request, { amount: "25.79" });

    const escalate = "POST /v1/customer/disputes/{id}/escalate";
    await page.goto(permalink(escalate));
    await expect(
      page.getByText("The local emulator serves this operation"),
    ).toBeVisible();
    await page.getByLabel("id (required)", { exact: true }).fill(disputeId);
    await page.getByRole("tab", { name: "JSON" }).click();
    await page
      .getByLabel("Request body as JSON")
      .fill(JSON.stringify({ note: "The buyer has not responded." }));

    await page.getByRole("button", { name: escalate }).click();
    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("200", { timeout: 15_000 });
    await expect(response).toContainText(MODE_LABEL.offline);

    // The emulator acted on it: the inquiry is now a claim.
    const detail = await request.get(
      `${MOCK}/v1/customer/disputes/${disputeId}`,
      { headers: await authed(request) },
    );
    expect(await detail.json()).toMatchObject({
      dispute_life_cycle_stage: "CHARGEBACK",
    });
  });

  test("keeps an operation the emulator does not serve, and says why Send is off", async ({
    page,
  }) => {
    // require-evidence is published and takes a JSON body, so the emulator
    // not serving it is the one reason Send is off.
    const requireEvidence = "POST /v1/customer/disputes/{id}/require-evidence";
    await page.goto(permalink(requireEvidence));
    await page.getByLabel("id (required)", { exact: true }).fill("PP-D-1");

    const send = page.getByRole("button", { name: requireEvidence });
    await expect(send).toBeDisabled();
    await expect(
      page.getByText(`The local emulator does not serve ${requireEvidence}`),
    ).toBeVisible();
    await expect(page.getByText(MODE_LABEL.sandbox).first()).toBeVisible();
  });

  test("runs a documented card decline from a test scenario, and the recorded call links back to it", async ({
    page,
  }) => {
    await page.goto(permalink(CREATE_ORDER));
    await expect(
      page.getByRole("heading", { name: "Create order" }),
    ).toBeVisible();

    // The answer is on screen before anything is sent.
    await page
      .getByLabel("Test scenario", { exact: true })
      .selectOption({ label: "Insufficient funds" });
    await expect(page.getByTestId("explorer-scenario-expected")).toContainText(
      "processor_response.response_code 5120 (INSUFFICIENT_FUNDS)",
    );

    await page.getByRole("button", { name: "Insert values" }).click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "carries the values of Insufficient funds" }),
    ).toBeVisible();
    // Visible, and editable, before Send.
    await page.getByRole("tab", { name: "JSON" }).click();
    await expect(page.getByLabel("Request body as JSON")).toHaveValue(
      /"name": "CCREJECT-IF"/,
    );

    const requestId = await page
      .getByLabel("PayPal-Request-Id (optional)", { exact: true })
      .inputValue();
    await page.getByRole("button", { name: CREATE_ORDER }).click();

    // The emulator's answer is the one the scenario promised.
    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("201", { timeout: 15_000 });
    await expect(response).toContainText("DECLINED");
    await expect(response).toContainText("5120");

    await page.getByRole("link", { name: "Open in API Requests" }).click();
    await waitForSoftNavigation(
      page,
      `/dashboard/requests?requestId=${encodeURIComponent(requestId)}`,
    );
    await page
      .getByRole("button", { name: `Expand request ${CREATE_ORDER}` })
      .first()
      .click();
    await page
      .getByRole("link", {
        name: "Open the scenario Insufficient funds in the API Explorer",
      })
      .click();
    await waitForSoftNavigation(page, /scenario=decline-CCREJECT-IF/);
    await expect(page.getByLabel("Test scenario", { exact: true })).toHaveValue(
      "decline-CCREJECT-IF",
    );
  });

  test("sends PayPal's negative-testing header through the proxy on the endpoints it applies to", async ({
    page,
    request,
  }) => {
    const order = await createOrder(request, { amount: "42.00" });
    const capture = "POST /v2/checkout/orders/{id}/capture";

    await page.goto(
      `${permalink(capture)}&scenario=${encodeURIComponent("mock-INSTRUMENT_DECLINED")}`,
    );
    await page.getByLabel("id (required)", { exact: true }).fill(order.id);
    // A card trigger belongs on create order: the capture never offers one.
    await expect(
      page
        .getByLabel("Test scenario", { exact: true })
        .locator("option", { hasText: "Insufficient funds" }),
    ).toHaveCount(0);
    await expect(page.getByTestId("explorer-scenario-expected")).toContainText(
      "HTTP 422 naming INSTRUMENT_DECLINED",
    );
    await page.getByRole("button", { name: "Insert values" }).click();
    await expect(
      page.getByLabel("PayPal-Mock-Response (optional)", { exact: true }),
    ).toHaveValue('{"mock_application_codes":"INSTRUMENT_DECLINED"}');

    await page.getByRole("button", { name: capture }).click();
    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("422", { timeout: 15_000 });
    await expect(response).toContainText("INSTRUMENT_DECLINED");
  });
});

// #1223: an object page's Open in API Explorer hands over the record's id.
test.describe("API Explorer ?id=", () => {
  const GET_ORDER = "GET /v2/checkout/orders/{id}";

  test("fills the operation's one path parameter, ready to send", async ({
    page,
    request,
  }) => {
    const order = await createOrder(request, { amount: "12.23" });
    await page.goto(`${permalink(GET_ORDER)}&id=${order.id}`);
    await expect(page.getByLabel("id (required)", { exact: true })).toHaveValue(
      order.id,
    );
    await page.getByRole("button", { name: GET_ORDER }).click();
    const response = page.getByRole("region", { name: "Response" });
    await expect(response).toContainText("200", { timeout: 15_000 });
    await expect(response).toContainText(order.id);
  });

  test("ignores an id that is not shaped like one, and the form opens as ?op= alone opens it", async ({
    page,
  }) => {
    await page.goto(`${permalink(GET_ORDER)}&id=${encodeURIComponent("../x")}`);
    await expect(page.getByLabel("id (required)", { exact: true })).toHaveValue(
      "",
    );
    await expect(page.getByRole("button", { name: GET_ORDER })).toBeDisabled();
  });
});
