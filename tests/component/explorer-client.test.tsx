/**
 * The API Explorer's client root: the draft every pane reads.
 *
 * `e2e/explorer.spec.ts` proves the page works end to end against a real
 * emulator. What it cannot reach cheaply is the branch matrix: an operation
 * whose document declares its own `PayPal-Request-Id` against one that does
 * not, a header the proxy drops, an operation the emulator does not serve, a
 * body PayPal publishes only as multipart, a refusal that comes back with
 * field-level violations. Each of those is a different sentence on screen, and
 * a wrong one sends a developer to the wrong fix.
 *
 * The two Server Actions are doubled here. Everything else is the real
 * component: the picker, the generated form and both panes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type {
  CatalogIndex,
  CatalogOperation,
  CatalogOperationDetail,
  CatalogOperationSummary,
} from "@/lib/explorer/types";
import type {
  ExplorerOperationResult,
  ExplorerSendResult,
} from "@/app/actions/explorer";
import type { ExplorerDraft } from "@/lib/explorer/request";

const routing = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => routing.params,
}));

const actions = vi.hoisted(() => ({
  load: vi.fn(),
  send: vi.fn(),
}));
vi.mock("@/app/actions/explorer", () => ({
  loadExplorerOperation: actions.load,
  sendExplorerRequest: actions.send,
}));
// The "Save as a workflow step" form under Send (#361) imports its action.
vi.mock("@/app/actions/workflow", () => ({
  addStepToWorkflow: vi.fn(),
}));

const { ExplorerClient } = await import("@/components/dashboard/explorer");

const CREATE: CatalogOperationSummary = {
  id: "POST /v2/checkout/orders",
  family: "checkout_orders_v2",
  method: "POST",
  path: "/v2/checkout/orders",
  summary: "Create order",
  tags: ["orders"],
  emulated: true,
};

const REQUIRE_EVIDENCE: CatalogOperationSummary = {
  id: "POST /v1/customer/disputes/{id}/require-evidence",
  family: "customer_disputes_v1",
  method: "POST",
  path: "/v1/customer/disputes/{id}/require-evidence",
  summary: "Update dispute status",
  tags: ["disputes-actions"],
  emulated: false,
};

const LIST: CatalogOperationSummary = {
  id: "GET /v1/catalogs/products",
  family: "catalogs_products_v1",
  method: "GET",
  path: "/v1/catalogs/products",
  summary: "List products",
  tags: ["products"],
  emulated: true,
};

const INDEX: CatalogIndex = {
  commit: "90e8041ffe02d80c452d2b476bedd59a8d219bdc",
  families: [
    {
      key: "checkout_orders_v2",
      title: "Orders",
      version: "2.32",
      source: "openapi/checkout_orders_v2.json",
      docs: "https://developer.paypal.com/api/orders/v2",
    },
    {
      key: "customer_disputes_v1",
      title: "Disputes",
      version: "1.11",
      source: "openapi/customer_disputes_v1.json",
      docs: "https://developer.paypal.com/api/customer-disputes/v1",
    },
    {
      key: "catalogs_products_v1",
      title: "Catalog Products",
      version: "1.0",
      source: "openapi/catalogs_products_v1.json",
      docs: "https://developer.paypal.com/api/catalog-products/v1",
    },
  ],
  operations: [CREATE, REQUIRE_EVIDENCE, LIST],
};

function operation(
  summary: CatalogOperationSummary,
  extra: Partial<CatalogOperation> = {},
): CatalogOperation {
  return {
    ...summary,
    operationId: "ops.one",
    docs: `https://developer.paypal.com/api/x/v1/ops-one`,
    description: "Prose <code>with markup</code>.",
    parameters: [],
    requestBody: null,
    responses: [{ status: "200", description: "Fine." }],
    ...extra,
  };
}

function detail(one: CatalogOperation): CatalogOperationDetail {
  return { operation: one, schemas: {} };
}

/** Render with `?op=` already naming an operation, and its detail loaded. */
async function open(
  one: CatalogOperation,
  target: "emulator" | "sandbox" = "emulator",
) {
  routing.params = new URLSearchParams({ op: one.id });
  actions.load.mockResolvedValue({
    success: true,
    detail: detail(one),
  } satisfies ExplorerOperationResult);

  const view = render(<ExplorerClient index={INDEX} target={target} />);
  // The detail arrives from a promise inside a transition.
  await act(async () => {});
  return view;
}

beforeEach(() => {
  routing.params = new URLSearchParams();
  actions.load.mockReset();
  actions.send.mockReset();
  // `spyOn` returns the SAME spy on a second call, so its history has to be
  // cleared here or one test counts another's navigations.
  vi.spyOn(window.history, "pushState")
    .mockImplementation(() => {})
    .mockClear();
});

describe("choosing an operation", () => {
  it("offers a ready-to-send quick request and the full catalog search", () => {
    render(<ExplorerClient index={INDEX} target="emulator" />);
    expect(
      screen.getByRole("heading", { name: "Quick requests" }),
    ).toBeDefined();
    expect(screen.getByText(/90e8041/)).toBeDefined();

    fireEvent.click(
      screen.getByRole("button", {
        name: "GET List products /v1/catalogs/products: build request",
      }),
    );
    expect(window.history.pushState).toHaveBeenCalledWith(
      null,
      "",
      "/dashboard/explorer?op=GET+%2Fv1%2Fcatalogs%2Fproducts",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Search all operations" }),
    );
    expect(screen.getByLabelText("Search operations")).toHaveProperty(
      "id",
      (document.activeElement as HTMLElement).id,
    );
  });

  it("puts the pick in the URL and asks the server for its contract", () => {
    actions.load.mockResolvedValue({
      success: true,
    } satisfies ExplorerOperationResult);
    render(<ExplorerClient index={INDEX} target="emulator" />);

    const search = screen.getByLabelText("Search operations");
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "create order" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: /Create order/ }));

    expect(window.history.pushState).toHaveBeenCalledWith(
      null,
      "",
      "/dashboard/explorer?op=POST+%2Fv2%2Fcheckout%2Forders",
    );
  });

  it("reports a contract it could not read instead of an empty form", async () => {
    routing.params = new URLSearchParams({ op: CREATE.id });
    actions.load.mockResolvedValue({
      success: false,
      error: "PayPal Emulator could not read that operation from the catalog.",
    } satisfies ExplorerOperationResult);

    render(<ExplorerClient index={INDEX} target="emulator" />);
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain(
      "could not read that operation",
    );
  });

  it("offers a way back from a failed load, and says what is not on screen", async () => {
    routing.params = new URLSearchParams({ op: CREATE.id });
    actions.load.mockResolvedValue({
      success: false,
      error: "PayPal Emulator could not read that operation from the catalog.",
    } satisfies ExplorerOperationResult);

    render(<ExplorerClient index={INDEX} target="emulator" />);
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain(
      "stays off screen until its contract loads",
    );

    // The ref that makes a load run once per pick used to make a failure
    // final: the id had been requested, so nothing ever asked again.
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(operation(CREATE)),
    } satisfies ExplorerOperationResult);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => {});

    expect(screen.getByRole("heading", { name: "Create order" })).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(actions.load).toHaveBeenCalledTimes(2);
  });

  it("takes the form down when the URL stops naming an operation", async () => {
    const view = await open(operation(CREATE));
    expect(screen.getByRole("heading", { name: "Create order" })).toBeDefined();

    // Back to `/dashboard/explorer`. The URL IS the selection, so a form it
    // no longer names cannot stay up with no "Selected" chip beside it.
    routing.params = new URLSearchParams();
    view.rerender(<ExplorerClient index={INDEX} target="emulator" />);
    await act(async () => {});

    expect(screen.queryByRole("heading", { name: "Create order" })).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Quick requests" }),
    ).toBeDefined();
  });

  it("drops a contract that arrives for an operation the URL no longer names", async () => {
    routing.params = new URLSearchParams({ op: CREATE.id });
    let landFirst: (result: ExplorerOperationResult) => void = () => {};
    actions.load.mockImplementationOnce(
      () =>
        new Promise<ExplorerOperationResult>((resolve) => {
          landFirst = resolve;
        }),
    );

    const view = render(<ExplorerClient index={INDEX} target="emulator" />);

    // A second pick while the first is still in flight, and it lands first.
    routing.params = new URLSearchParams({ op: LIST.id });
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(operation(LIST)),
    } satisfies ExplorerOperationResult);
    view.rerender(<ExplorerClient index={INDEX} target="emulator" />);
    await act(async () => {});
    expect(
      screen.getByRole("heading", { name: "List products" }),
    ).toBeDefined();

    // The first answer arrives late. Seeding it would put A's form, and A's
    // Send, under `?op=B`.
    await act(async () => {
      landFirst({
        success: true,
        detail: detail(operation(CREATE)),
      } satisfies ExplorerOperationResult);
    });
    expect(
      screen.getByRole("heading", { name: "List products" }),
    ).toBeDefined();
    expect(screen.queryByRole("heading", { name: "Create order" })).toBeNull();
  });
});

describe("the idempotency key", () => {
  it("is generated for a mutating call and replaced only on request", async () => {
    await open(
      operation(CREATE, {
        requestBody: {
          kind: "json",
          required: true,
          schema: { type: "object" },
          examples: [],
        },
      }),
    );

    const field = screen.getByLabelText("PayPal-Request-Id (optional)");
    const first = (field as HTMLInputElement).value;
    expect(first).toMatch(/^paypal-emulator-/);

    // Stable while the draft is retried: PayPal answers a repeat of the same
    // id with the first answer, which is what makes a second Send safe.
    fireEvent.change(screen.getByLabelText("Request body as JSON"), {
      target: { value: '{"intent":"CAPTURE"}' },
    });
    expect((field as HTMLInputElement).value).toBe(first);

    fireEvent.click(screen.getByRole("button", { name: "Generate a new id" }));
    expect(
      (
        screen.getByLabelText(
          "PayPal-Request-Id (optional)",
        ) as HTMLInputElement
      ).value,
    ).not.toBe(first);
  });

  it("is not offered on a read, which has nothing to make idempotent", async () => {
    await open(operation(LIST, { method: "GET" }));
    expect(screen.queryByLabelText("PayPal-Request-Id (optional)")).toBeNull();
  });
});

describe("headers the proxy will not carry", () => {
  it("keeps them reachable, refuses the edit, and says where they went", async () => {
    await open(
      operation(CREATE, {
        parameters: [
          {
            name: "Authorization",
            in: "header",
            required: false,
            schema: { type: "string" },
          },
          {
            name: "PayPal-Auth-Assertion",
            in: "header",
            required: false,
            schema: { type: "string" },
          },
          {
            name: "Prefer",
            in: "header",
            required: false,
            schema: { type: "string" },
          },
        ],
      }),
    );

    // `readOnly` rather than `disabled`: a disabled field leaves the tab
    // order, and the reason it is empty is tied to the field with
    // `aria-describedby`, which is only read when the field takes focus.
    const auth = screen.getByLabelText("Authorization (optional)");
    expect(auth).toHaveProperty("readOnly", true);
    expect(auth).toHaveProperty("disabled", false);
    expect(auth.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getByText(/PayPal Emulator mints the token for every call/),
    ).toBeDefined();

    const assertion = screen.getByLabelText("PayPal-Auth-Assertion (optional)");
    expect(assertion).toHaveProperty("readOnly", true);
    expect(assertion.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getByText(/proxy does not forward this header/),
    ).toBeDefined();

    // The ones it does carry stay editable, and say nothing about a refusal.
    const prefer = screen.getByLabelText("Prefer (optional)");
    expect(prefer).toHaveProperty("readOnly", false);
    expect(prefer.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("why Send is off", () => {
  it("names the media types PayPal publishes instead of JSON", async () => {
    await open(
      operation(REQUIRE_EVIDENCE, {
        requestBody: {
          kind: "unsupported",
          required: true,
          mediaTypes: ["multipart/form-data"],
        },
      }),
      "sandbox",
    );

    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", true);
    expect(screen.getAllByText(/multipart\/form-data/).length).toBeGreaterThan(
      0,
    );
  });

  it("names the API target for an operation the emulator does not serve", async () => {
    await open(operation(REQUIRE_EVIDENCE));
    fireEvent.change(screen.getByLabelText("id (required)"), {
      target: { value: "PP-D-1" },
    });

    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", true);
    expect(screen.getByText(/The local emulator does not serve/)).toBeDefined();
    expect(screen.getByText(/API target control in the sidebar/)).toBeDefined();
  });

  it("sends the same operation once the target is the sandbox", async () => {
    await open(operation(REQUIRE_EVIDENCE), "sandbox");
    fireEvent.change(screen.getByLabelText("id (required)"), {
      target: { value: "PP-D-1" },
    });
    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", false);
  });

  it("refuses an empty path parameter, in the preview as well as the button", async () => {
    await open(operation(REQUIRE_EVIDENCE), "sandbox");
    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", true);
    const preview = screen.getByRole("region", { name: "Request" });
    expect(preview.textContent).toContain("id is required");
  });
});

describe("?id= (#1223)", () => {
  async function openWithId(id: string) {
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(operation(REQUIRE_EVIDENCE)),
    } satisfies ExplorerOperationResult);
    routing.params = new URLSearchParams({ op: REQUIRE_EVIDENCE.id, id });
    render(<ExplorerClient index={INDEX} target="sandbox" />);
    await act(async () => {});
  }

  it("fills the operation's one path parameter with an id-shaped value", async () => {
    await openWithId("PP-D-123");
    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", false);
    expect(
      screen.getByRole("region", { name: "Request" }).textContent,
    ).toContain("/v1/customer/disputes/PP-D-123/require-evidence");
  });

  it("ignores a value that is not an id, leaving the form as ?op= alone opens it", async () => {
    await openWithId("../x");
    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", true);
    expect(
      screen.getByRole("region", { name: "Request" }).textContent,
    ).toContain("id is required");
  });

  it("drops the id when another operation is picked, because it was for this one", async () => {
    await openWithId("PP-D-123");
    const search = screen.getByLabelText("Search operations");
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "create order" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: /Create order/ }));

    expect(window.history.pushState).toHaveBeenCalledWith(
      null,
      "",
      "/dashboard/explorer?op=POST+%2Fv2%2Fcheckout%2Forders",
    );
  });

  it("fills nothing in an operation with more than one path parameter", async () => {
    const twoParams: CatalogOperationSummary = {
      id: "GET /v1/customer/disputes/{id}/evidence/{evidence_id}",
      family: "customer_disputes_v1",
      method: "GET",
      path: "/v1/customer/disputes/{id}/evidence/{evidence_id}",
      summary: "Show evidence",
      tags: ["disputes"],
      emulated: false,
    };
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(operation(twoParams)),
    } satisfies ExplorerOperationResult);
    routing.params = new URLSearchParams({ op: twoParams.id, id: "PP-D-123" });
    render(
      <ExplorerClient
        index={{ ...INDEX, operations: [...INDEX.operations, twoParams] }}
        target="sandbox"
      />,
    );
    await act(async () => {});

    // Which of the two the id is for cannot be known, so neither is guessed.
    expect(screen.getByLabelText("id (required)")).toHaveProperty("value", "");
    expect(screen.getByLabelText("evidence_id (required)")).toHaveProperty(
      "value",
      "",
    );
    expect(screen.getByRole("button", { name: twoParams.id })).toHaveProperty(
      "disabled",
      true,
    );
  });
});

describe("examples", () => {
  it("loads one only when asked, and offers a choice when there are several", async () => {
    await open(
      operation(CREATE, {
        requestBody: {
          kind: "json",
          required: true,
          schema: { type: "object" },
          examples: [
            {
              name: "simple",
              summary: "Minimal",
              value: { intent: "CAPTURE" },
            },
            { name: "full", value: { intent: "AUTHORIZE" } },
          ],
        },
      }),
    );

    const editor = screen.getByLabelText("Request body as JSON");
    expect((editor as HTMLTextAreaElement).value).not.toContain("AUTHORIZE");

    fireEvent.change(screen.getByLabelText("PayPal example"), {
      target: { value: "full" },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /Replace the body with this example/,
      }),
    );
    expect((editor as HTMLTextAreaElement).value).toContain("AUTHORIZE");
  });
});

describe("sending", () => {
  const body: CatalogOperation = operation(CREATE, {
    requestBody: {
      kind: "json",
      required: true,
      schema: { type: "object" },
      examples: [],
    },
  });

  it("reports the answer, with a link to the row the proxy recorded", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: true,
      status: 201,
      responseBody: '{"id":"ORD-1","status":"CREATED"}',
      durationMs: 42,
      debugId: "abc123",
      requestId: "paypal-emulator-fixed",
      target: "emulator",
    } satisfies ExplorerSendResult);

    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});

    const response = screen.getByRole("region", { name: "Response" });
    expect(response.textContent).toContain("201");
    expect(response.textContent).toContain("42ms");
    expect(response.textContent).toContain("abc123");
    expect(response.textContent).toContain("CREATED");
    expect(
      screen.getByRole("link", { name: "Open in API Requests" }),
    ).toHaveProperty(
      "href",
      expect.stringContaining(
        "requestId=paypal-emulator-fixed",
      ) as unknown as string,
    );
  });

  it("hands the draft to the server without a method or a path of its own", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: true,
      status: 201,
      responseBody: "{}",
      target: "emulator",
      durationMs: 12,
    } satisfies ExplorerSendResult);

    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});

    const draft = actions.send.mock.calls.at(-1)?.[0] as ExplorerDraft;
    expect(Object.keys(draft).sort()).toEqual([
      "body",
      "headers",
      "operationId",
      "pathParams",
      "queryParams",
    ]);
    expect(draft.operationId).toBe(CREATE.id);
  });

  it("shows a field-level refusal where the field is, and moves focus to it", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: false,
      error: "1 field does not match the contract PayPal publishes.",
      violations: [
        {
          field: "/purchase_units",
          location: "body",
          issue: "MISSING_REQUIRED_PARAMETER",
          description: "A required field is missing.",
        },
      ],
    } satisfies ExplorerSendResult);

    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});

    const summary = screen
      .getAllByRole("alert")
      .find((one) => one.textContent?.includes("PayPal Emulator did not send"));
    expect(summary).toBeDefined();
    expect(summary?.textContent).toContain("/purchase_units");
    expect(summary?.textContent).toContain("A required field is missing.");
    expect(document.activeElement).toBe(summary);
  });
});

describe("the operation header", () => {
  it("names the API, its version and whether the emulator serves it", async () => {
    await open(operation(CREATE));
    const region = screen.getByRole("region", { name: "Create order" });
    expect(region.textContent).toContain("Orders v2.32");
    expect(region.textContent).toContain("The local emulator serves");
    // PayPal's prose is text, never markup.
    expect(region.textContent).toContain("Prose with markup.");
    expect(region.innerHTML).not.toContain("<code>");
    expect(
      within(region).getByRole("link", { name: /PayPal reference/ }),
    ).toHaveProperty("target", "_blank");
  });
});

describe("parameters", () => {
  const LISTING = operation(LIST, {
    method: "GET",
    parameters: [
      {
        name: "page_size",
        in: "query",
        required: false,
        description: "How many <b>per page</b>.",
        example: "20",
        schema: { type: "integer" },
      },
      {
        name: "total_required",
        in: "query",
        required: true,
        schema: { type: "boolean" },
      },
    ],
  });

  it("draws query parameters with the document's own help and example", async () => {
    await open(LISTING);

    const optional = screen.getByLabelText("page_size (optional)");
    expect(optional.getAttribute("placeholder")).toBe("20");
    expect(screen.getByText("How many per page.")).toBeDefined();
    expect(screen.getByLabelText("total_required (required)")).toBeDefined();
  });

  it("refuses to send until a required query parameter has a value", async () => {
    await open(LISTING);
    const send = screen.getByRole("button", { name: LIST.id });
    expect(send).toHaveProperty("disabled", true);
    expect(
      screen.getAllByText(/total_required is required/).length,
    ).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText("total_required (required)"), {
      target: { value: "true" },
    });
    expect(screen.getByRole("button", { name: LIST.id })).toHaveProperty(
      "disabled",
      false,
    );
  });

  it("puts the values it was given in the previewed URL, and drops the blanks", async () => {
    await open(LISTING);
    fireEvent.change(screen.getByLabelText("total_required (required)"), {
      target: { value: "true" },
    });
    fireEvent.change(screen.getByLabelText("page_size (optional)"), {
      target: { value: "  20  " },
    });

    const preview = screen.getByRole("region", { name: "Request" });
    expect(preview.textContent).toContain("/api/paypal/v1/catalogs/products?");
    expect(preview.textContent).toContain("total_required=true");
    // Trimmed, because trimmed is what goes on the wire.
    expect(preview.textContent).toContain("page_size=20");
  });

  it("says why a path value cannot be used, where the value is", async () => {
    await open(operation(REQUIRE_EVIDENCE), "sandbox");
    fireEvent.change(screen.getByLabelText("id (required)"), {
      target: { value: "PP-D-1/../token" },
    });
    expect(screen.getAllByText(/contains a slash/).length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: REQUIRE_EVIDENCE.id }),
    ).toHaveProperty("disabled", true);
  });

  it("falls back to saying a path parameter is part of the path", async () => {
    await open(operation(REQUIRE_EVIDENCE), "sandbox");
    expect(
      screen.getByText("Part of the path, so the request needs it."),
    ).toBeDefined();
  });
});

describe("the response pane", () => {
  const body: CatalogOperation = operation(CREATE, {
    requestBody: {
      kind: "json",
      required: true,
      schema: { type: "object" },
      examples: [],
    },
  });

  it("says nothing has been sent before anything is", async () => {
    await open(body);
    const response = screen.getByRole("region", { name: "Response" });
    expect(response.textContent).toContain("No request sent yet");
    expect(
      screen.queryByRole("link", { name: "Open in API Requests" }),
    ).toBeNull();
  });

  it("links an answer that carried no request id to the unfiltered log", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: true,
      status: 204,
      responseBody: "",
      target: "emulator",
      durationMs: 5,
    } satisfies ExplorerSendResult);

    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});

    const response = screen.getByRole("region", { name: "Response" });
    expect(response.textContent).toContain("204");
    expect(response.textContent).toContain("This answer had an empty body.");
    // With no request id sent, the link is the unfiltered log.
    expect(
      screen.getByRole("link", { name: "Open in API Requests" }),
    ).toHaveProperty(
      "href",
      expect.stringContaining("/dashboard/requests") as unknown as string,
    );
  });

  it("shows a refusal that carries no field, on its own", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: false,
      error: "Could not mint a token for the request: no sandbox app stored.",
    } satisfies ExplorerSendResult);

    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});

    const summary = screen
      .getAllByRole("alert")
      .find((one) => one.textContent?.includes("PayPal Emulator did not send"));
    expect(summary?.textContent).toContain("no sandbox app stored");
  });

  it("pretty-prints an answer, and leaves text that is not JSON alone", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: true,
      status: 200,
      responseBody: "not json at all",
      target: "sandbox",
      durationMs: 87,
    } satisfies ExplorerSendResult);

    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});
    expect(
      screen.getByRole("region", { name: "Response" }).textContent,
    ).toContain("not json at all");
  });
});

describe("the body views", () => {
  const body: CatalogOperation = operation(CREATE, {
    requestBody: {
      kind: "json",
      required: true,
      description: "The order to create.",
      schema: {
        type: "object",
        required: ["intent"],
        properties: { intent: { type: "string", enum: ["CAPTURE"] } },
      },
      examples: [{ name: "one", value: { intent: "CAPTURE" } }],
    },
  });

  it("keeps the form's value while the JSON does not parse, and blocks Send", async () => {
    await open(body);

    fireEvent.change(screen.getByLabelText("Request body as JSON"), {
      target: { value: "{ oops" },
    });
    expect(screen.getByRole("button", { name: CREATE.id })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByText(/not valid JSON/)).toBeDefined();

    // The form still has the control it had, with the last valid value.
    fireEvent.click(screen.getByRole("tab", { name: "Form" }));
    expect(screen.getByLabelText("intent Required")).toHaveProperty(
      "value",
      "",
    );
  });

  it("announces the JSON error once, politely, and ties it to the field", async () => {
    await open(body);
    const editor = screen.getByLabelText("Request body as JSON");
    fireEvent.change(editor, { target: { value: "{ oops" } });

    // The engine's message carries a character position, so it changes on
    // nearly every keystroke: an assertive region interrupts a screen-reader
    // user on each one, and this text was in two places at once.
    expect(screen.queryByRole("alert")).toBeNull();
    const blocker = screen.getByText(
      "The request body is not valid JSON yet. Nothing is sent until it parses.",
    );
    expect(blocker.closest("[aria-live]")?.getAttribute("aria-live")).toBe(
      "polite",
    );

    // The engine's own words stay beside the field, where taking focus reads
    // them out.
    const described = (editor.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(described).toContain("JSON");
    expect(described).toContain("keeps the last value that did");
  });

  it("serialises a form edit into the JSON view immediately", async () => {
    await open(body);
    fireEvent.click(screen.getByRole("tab", { name: "Form" }));
    fireEvent.change(screen.getByLabelText("intent Required"), {
      target: { value: "CAPTURE" },
    });
    expect(screen.getByLabelText("Request body as JSON")).toHaveProperty(
      "value",
      '{\n  "intent": "CAPTURE"\n}',
    );
  });

  it("treats an emptied editor as no body rather than as invalid JSON", async () => {
    await open(body);
    fireEvent.change(screen.getByLabelText("Request body as JSON"), {
      target: { value: "" },
    });
    expect(screen.queryByText(/not valid JSON/)).toBeNull();
    expect(
      screen.getByRole("region", { name: "Request" }).textContent,
    ).toContain("This operation sends no body.");
  });

  it("shows the body's own description as text", async () => {
    await open(body);
    expect(screen.getByText("The order to create.")).toBeDefined();
  });

  it("loads the only published example without asking which", async () => {
    await open(body);
    expect(screen.queryByLabelText("PayPal example")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Replace the body with this example/,
      }),
    );
    expect(screen.getByLabelText("Request body as JSON")).toHaveProperty(
      "value",
      '{\n  "intent": "CAPTURE"\n}',
    );
  });
});

describe("the preview a developer reads before sending", () => {
  it("masks the credential, names who mints it, and copies as curl", async () => {
    await open(
      operation(CREATE, {
        parameters: [
          {
            name: "Prefer",
            in: "header",
            required: false,
            schema: { type: "string" },
          },
        ],
        requestBody: {
          kind: "json",
          required: true,
          schema: { type: "object" },
          examples: [],
        },
      }),
    );

    fireEvent.change(screen.getByLabelText("Prefer (optional)"), {
      target: { value: "return=representation" },
    });

    const preview = screen.getByRole("region", { name: "Request" });
    expect(preview.textContent).toContain("Authorization: Bearer");
    expect(preview.textContent).toContain("Prefer: return=representation");
    expect(preview.textContent).toContain("Content-Type: application/json");
    expect(
      within(preview).getByRole("button", { name: "Copy as curl" }),
    ).toBeDefined();
  });

  it("says a read sends no body", async () => {
    await open(operation(LIST, { method: "GET" }));
    expect(
      screen.getByRole("region", { name: "Request" }).textContent,
    ).toContain("This operation sends no body.");
  });
});

describe("what the operation header says", () => {
  it("sends a developer to the sandbox for an operation the emulator lacks", async () => {
    await open(operation(REQUIRE_EVIDENCE));
    const region = screen.getByRole("region", {
      name: "Update dispute status",
    });
    expect(region.textContent).toContain("PayPal sandbox");
    expect(region.textContent).toContain("Disputes v1.11");
  });

  it("marks an operation PayPal is retiring", async () => {
    await open(operation(LIST, { method: "GET", deprecated: true }));
    expect(screen.getAllByText("Deprecated").length).toBeGreaterThan(0);
  });

  it("renders an operation the document gives no prose", async () => {
    const bare = operation(LIST, { method: "GET" });
    delete bare.description;
    await open(bare);
    expect(screen.getByRole("region", { name: "List products" })).toBeDefined();
  });
});

describe("the URL a permalink carries", () => {
  it("ignores an ?op= the catalog does not publish", () => {
    routing.params = new URLSearchParams({ op: "POST /nope" });
    render(<ExplorerClient index={INDEX} target="emulator" />);
    expect(actions.load).not.toHaveBeenCalled();
    expect(
      screen.getByRole("heading", { name: "Quick requests" }),
    ).toBeDefined();
  });

  it("does not re-ask for the operation already open", () => {
    routing.params = new URLSearchParams({ op: CREATE.id });
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(operation(CREATE)),
    } satisfies ExplorerOperationResult);

    render(<ExplorerClient index={INDEX} target="emulator" />);
    const search = screen.getByLabelText("Search operations");
    fireEvent.focus(search);
    fireEvent.mouseDown(screen.getByRole("option", { name: /Create order/ }));
    expect(window.history.pushState).not.toHaveBeenCalled();
  });
});

describe("sending from the keyboard", () => {
  const body: CatalogOperation = operation(CREATE, {
    requestBody: {
      kind: "json",
      required: true,
      schema: { type: "object" },
      examples: [],
    },
  });

  it("sends on Cmd or Ctrl with Enter, and on neither alone", async () => {
    await open(body);
    actions.send.mockResolvedValue({
      success: true,
      status: 201,
      responseBody: "{}",
      target: "emulator",
      durationMs: 12,
    } satisfies ExplorerSendResult);

    const editor = screen.getByLabelText("Request body as JSON");
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(actions.send).not.toHaveBeenCalled();

    fireEvent.keyDown(editor, { key: "a", metaKey: true });
    expect(actions.send).not.toHaveBeenCalled();

    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    await act(async () => {});
    expect(actions.send).toHaveBeenCalledTimes(1);
  });

  it("will not start a second send while one is in flight", async () => {
    await open(body);
    let release = (): void => {};
    actions.send.mockImplementation(
      () =>
        new Promise<ExplorerSendResult>((resolve) => {
          release = () =>
            resolve({
              success: true,
              status: 201,
              responseBody: "{}",
              target: "emulator",
              durationMs: 12,
            });
        }),
    );

    const send = screen.getByRole("button", { name: CREATE.id });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(actions.send).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("region", { name: "Response" }).textContent,
    ).toContain("Sending the request");

    release();
    await act(async () => {});
  });
});

describe("what the document itself declares", () => {
  it("uses the document's own PayPal-Request-Id row rather than adding a second", async () => {
    await open(
      operation(CREATE, {
        parameters: [
          {
            name: "PayPal-Request-Id",
            in: "header",
            required: false,
            description: "The server stores keys for 6 hours.",
            schema: { type: "string" },
          },
        ],
      }),
    );

    const rows = screen.getAllByLabelText("PayPal-Request-Id (optional)");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveProperty(
      "value",
      expect.stringMatching(/^paypal-emulator-/),
    );
    // The idempotency help replaces the document's own prose here, because
    // what a developer needs to know about this header is that a retry is
    // safe, not how long PayPal keeps the key.
    expect(screen.getByText(/PayPal answers a retry of this id/)).toBeDefined();
  });

  it("shows a path parameter's own description instead of the fallback", async () => {
    await open(
      operation(REQUIRE_EVIDENCE, {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            description: "The ID of the dispute.",
            schema: { type: "string" },
          },
        ],
      }),
      "sandbox",
    );
    expect(screen.getByText("The ID of the dispute.")).toBeDefined();
    expect(
      screen.queryByText("Part of the path, so the request needs it."),
    ).toBeNull();
  });

  it("names an example with a summary, and one without", async () => {
    await open(
      operation(CREATE, {
        requestBody: {
          kind: "json",
          required: true,
          schema: { type: "object" },
          examples: [
            { name: "with_summary", summary: "The short one", value: { a: 1 } },
            { name: "bare", value: { b: 2 } },
          ],
        },
      }),
    );
    const select = screen.getByLabelText("PayPal example");
    const labels = within(select)
      .getAllByRole("option")
      .map((one) => one.textContent);
    expect(labels[0]).toContain("The short one");
    expect(labels[1]).toContain("bare");
  });

  it("falls back to the first example when the chosen name is gone", async () => {
    const withExamples = operation(CREATE, {
      requestBody: {
        kind: "json",
        required: true,
        schema: { type: "object" },
        examples: [
          { name: "one", value: { a: 1 } },
          { name: "two", value: { b: 2 } },
        ],
      },
    });
    await open(withExamples);

    fireEvent.change(screen.getByLabelText("PayPal example"), {
      target: { value: "two" },
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /Replace the body with this example/,
      }),
    );
    expect(screen.getByLabelText("Request body as JSON")).toHaveProperty(
      "value",
      '{\n  "b": 2\n}',
    );
  });

  it("names a family the index does not describe by its key", async () => {
    routing.params = new URLSearchParams({ op: CREATE.id });
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(operation({ ...CREATE, family: "unlisted" })),
    } satisfies ExplorerOperationResult);

    render(
      <ExplorerClient
        index={{ ...INDEX, operations: [{ ...CREATE, family: "unlisted" }] }}
        target="emulator"
      />,
    );
    await act(async () => {});
    // No family record, so no "Orders v2.32" chip is invented for it.
    expect(
      screen.getByRole("region", { name: "Create order" }).textContent,
    ).not.toContain("v2.32");
  });
});

describe("the answer pane, status by status", () => {
  const body: CatalogOperation = operation(CREATE, {
    requestBody: {
      kind: "json",
      required: true,
      schema: { type: "object" },
      examples: [],
    },
  });

  async function answered(result: ExplorerSendResult) {
    await open(body);
    actions.send.mockResolvedValue(result);
    fireEvent.click(screen.getByRole("button", { name: CREATE.id }));
    await act(async () => {});
    return screen.getByRole("region", { name: "Response" });
  }

  it("colours a rejection differently from a success, and says neither with colour alone", async () => {
    const pane = await answered({
      success: true,
      status: 422,
      responseBody: '{"name":"UNPROCESSABLE_ENTITY"}',
      target: "sandbox",
      durationMs: 64,
    });
    expect(pane.textContent).toContain("422");
    expect(pane.textContent).toContain("UNPROCESSABLE_ENTITY");
    expect(pane.textContent).toContain("PayPal sandbox");
  });

  it("reports an answer that carried no debug id without a gap", async () => {
    const pane = await answered({
      success: true,
      status: 204,
      responseBody: "",
      target: "emulator",
      durationMs: 3,
    });
    expect(pane.textContent).toContain("204");
    expect(pane.textContent).toContain("3ms");
    expect(pane.textContent).not.toContain("debug_id");
  });

  it("gives the body the whole screen on request", async () => {
    // The pane is 26rem of a sticky rail with a max-height of half the
    // viewport, so a real order is read through a window. An empty 204 has
    // nothing to open, and a control that opens an empty overlay is a lie.
    const pane = await answered({
      success: true,
      status: 201,
      responseBody: '{"id":"ORD-1","status":"CREATED"}',
      target: "emulator",
      durationMs: 12,
    });
    const expand = screen.getByRole("button", { name: "Expand Response" });
    expect(pane.contains(expand)).toBe(true);

    fireEvent.click(expand);
    const overlay = screen.getByRole("dialog", { name: "Response" });
    expect(overlay.textContent).toContain('"status": "CREATED"');

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("has nothing to expand when the answer had no body", async () => {
    await answered({
      success: true,
      status: 204,
      responseBody: "",
      target: "emulator",
      durationMs: 5,
    });
    expect(
      screen.queryByRole("button", { name: "Expand Response" }),
    ).toBeNull();
  });
});

describe("test scenarios", () => {
  const CAPTURE: CatalogOperationSummary = {
    id: "POST /v2/checkout/orders/{id}/capture",
    family: "checkout_orders_v2",
    method: "POST",
    path: "/v2/checkout/orders/{id}/capture",
    summary: "Capture payment for order",
    tags: ["orders"],
    emulated: true,
  };
  const WITH_CAPTURE: CatalogIndex = {
    ...INDEX,
    operations: [...INDEX.operations, CAPTURE],
  };
  const createOrder = operation(CREATE, {
    requestBody: {
      kind: "json",
      required: true,
      schema: { type: "object" },
      examples: [],
    },
  });
  const capture = operation(CAPTURE);

  /** `open`, on an index that also publishes the capture. */
  async function openScenario(
    one: CatalogOperation,
    query: Record<string, string> = {},
    knownOrders: Array<{ id: string; status: string }> = [],
  ) {
    routing.params = new URLSearchParams({ op: one.id, ...query });
    actions.load.mockResolvedValue({
      success: true,
      detail: detail(one),
    } satisfies ExplorerOperationResult);
    render(
      <ExplorerClient
        index={WITH_CAPTURE}
        target="emulator"
        knownOrders={knownOrders}
      />,
    );
    await act(async () => {});
  }

  async function sentDraft(): Promise<ExplorerDraft> {
    actions.send.mockResolvedValue({
      success: true,
      status: 201,
      responseBody: "{}",
      target: "emulator",
      durationMs: 12,
    } satisfies ExplorerSendResult);
    fireEvent.click(
      screen.getByRole("button", { name: /^POST \/v2\/checkout\/orders/ }),
    );
    await act(async () => {});
    return actions.send.mock.calls.at(-1)?.[0] as ExplorerDraft;
  }

  function optionLabels(): string[] {
    const select = screen.getByLabelText("Test scenario");
    return within(select)
      .getAllByRole("option")
      .map((option) => option.textContent ?? "");
  }

  it("states the processor's answer before anything is sent, then inserts values the developer can see", async () => {
    await openScenario(createOrder);

    fireEvent.change(screen.getByLabelText("Test scenario"), {
      target: { value: "decline-CCREJECT-IF" },
    });
    // The answer, before the call: PayPal's response code for the trigger.
    expect(
      screen.getByTestId("explorer-scenario-expected").textContent,
    ).toContain("processor_response.response_code 5120 (INSUFFICIENT_FUNDS)");
    expect(actions.send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Insert values" }));

    // In the draft, where it can be read and changed before Send.
    const json = (
      screen.getByLabelText("Request body as JSON") as HTMLTextAreaElement
    ).value;
    expect(json).toContain('"name": "CCREJECT-IF"');
    expect(json).toContain('"number": "4012888888881881"');
    expect(screen.getByRole("status").textContent).toContain(
      "carries the values of Insufficient funds",
    );

    // An edit after insertion is what is sent, still linked to the scenario.
    fireEvent.change(screen.getByLabelText("Request body as JSON"), {
      target: { value: json.replace('"USD"', '"EUR"') },
    });
    const draft = await sentDraft();
    expect(draft.scenarioId).toBe("decline-CCREJECT-IF");
    expect(draft.body).toContain('"EUR"');
  });

  it("will not insert over a JSON edit that does not parse yet", async () => {
    await openScenario(createOrder);
    fireEvent.change(screen.getByLabelText("Test scenario"), {
      target: { value: "decline-CCREJECT-IF" },
    });

    const editor = screen.getByLabelText(
      "Request body as JSON",
    ) as HTMLTextAreaElement;
    const halfTyped = '{ "intent": "CAPTURE", "purchase_units": [';
    fireEvent.change(editor, { target: { value: halfTyped } });

    const insert = screen.getByRole("button", { name: "Insert values" });
    expect(insert).toHaveProperty("disabled", true);
    expect(
      document.getElementById(insert.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toContain("The request body is not valid JSON yet.");
    fireEvent.click(insert);
    expect(editor.value).toBe(halfTyped);

    // Once it parses, the values go in over the developer's own body.
    fireEvent.change(editor, { target: { value: '{ "intent": "CAPTURE" }' } });
    expect(insert).toHaveProperty("disabled", false);
    fireEvent.click(insert);
    expect(editor.value).toContain('"name": "CCREJECT-IF"');
  });

  it("lists only what PayPal documents for the operation", async () => {
    await openScenario(capture, { scenario: "decline-CCREJECT-IF" });

    const labels = optionLabels();
    expect(labels).toContain("INSTRUMENT_DECLINED");
    expect(labels).toContain("ORDER_ALREADY_CAPTURED");
    // A card-name trigger is a create-order value, and ORDER_ALREADY_AUTHORIZED
    // an authorize one: neither is offered, even when a link asks for it.
    expect(labels).not.toContain("Insufficient funds");
    expect(labels).not.toContain("ORDER_ALREADY_AUTHORIZED");
    expect(
      (screen.getByLabelText("Test scenario") as HTMLSelectElement).value,
    ).toBe("");
  });

  it("puts a negative-testing code in its own editable header row, and detaches on request", async () => {
    await openScenario(capture, { scenario: "mock-INSTRUMENT_DECLINED" });
    expect(
      (screen.getByLabelText("Test scenario") as HTMLSelectElement).value,
    ).toBe("mock-INSTRUMENT_DECLINED");

    fireEvent.click(screen.getByRole("button", { name: "Insert values" }));
    const header = screen.getByLabelText("PayPal-Mock-Response (optional)", {
      exact: true,
    }) as HTMLInputElement;
    expect(header.value).toBe(
      '{"mock_application_codes":"INSTRUMENT_DECLINED"}',
    );
    expect(header.readOnly).toBe(false);

    fireEvent.change(screen.getByLabelText("id (required)"), {
      target: { value: "ORD-1" },
    });
    expect((await sentDraft()).scenarioId).toBe("mock-INSTRUMENT_DECLINED");

    // Detached: the values stay, and the next send claims no scenario.
    fireEvent.click(
      screen.getByRole("button", { name: "Detach the scenario" }),
    );
    const detached = await sentDraft();
    expect(detached.scenarioId).toBeUndefined();
    expect(detached.headers["PayPal-Mock-Response"]).toBe(
      '{"mock_application_codes":"INSTRUMENT_DECLINED"}',
    );
  });

  it("offers no scenarios where PayPal documents none", async () => {
    await openScenario(operation(LIST));
    expect(screen.queryByLabelText("Test scenario")).toBeNull();
    expect(
      screen.queryByLabelText("PayPal-Mock-Response (optional)"),
    ).toBeNull();
  });

  it("fills an order id from the orders PayPal Emulator holds", async () => {
    await openScenario(capture, {}, [{ id: "ORD-KNOWN1", status: "APPROVED" }]);
    fireEvent.change(screen.getByLabelText("Known order (optional)"), {
      target: { value: "ORD-KNOWN1" },
    });
    expect(
      (screen.getByLabelText("id (required)") as HTMLInputElement).value,
    ).toBe("ORD-KNOWN1");
  });
});
