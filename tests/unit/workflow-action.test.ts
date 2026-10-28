/**
 * The workflow Server Actions (app/actions/workflow.ts, #361), against a real
 * temporary data directory and a fetch that stands in for PayPal Emulator's own
 * recording proxy.
 *
 * What is asserted is what a caller of a public endpoint observes: the gate
 * refuses before any work, a definition that breaks the format is refused
 * with every problem named, a request becomes a step without the parts that
 * must not be saved (a credential, an idempotency key that would make every
 * future run replay the first one), and a run sends each step to this
 * PayPal Emulator's proxy with a bearer token PayPal Emulator minted and nowhere records it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as WorkflowActions from "@/app/actions/workflow";
import type * as ApiLogStore from "@/lib/api-log-store";
import type * as WorkflowStore from "@/lib/workflow-store";
import { clearPayPalToken } from "@/lib/paypal-api";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";
import {
  checkoutExampleWorkflow,
  MAX_STEPS,
  workflowText,
  type WorkflowDefinition,
} from "@/lib/workflow";
import { tempDataDir } from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const LOCAL_HOST = "127.0.0.1:2999";
const requestHeaders = vi.hoisted(() => ({
  values: { host: "127.0.0.1:2999" } as Record<string, string>,
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders.values),
}));

const dir = tempDataDir("workflow-action", {
  environment: "offline",
  noForwardUrl: true,
});

let actions: typeof WorkflowActions;
let logs: typeof ApiLogStore;
let store: typeof WorkflowStore;
let fetchMock: Mock;

/** The proxy's answer to each path, and every call it received. */
let proxy: (path: string, init: RequestInit) => Response;

function tokenAnswer(): Response {
  return new Response(
    JSON.stringify({ access_token: "minted-token", expires_in: 32000 }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function proxyCalls(): Array<{ url: string; init: RequestInit }> {
  return fetchMock.mock.calls
    .map(([input, init]) => ({
      url: String(input),
      init: (init ?? {}) as RequestInit,
    }))
    .filter((call) => call.url.includes("/api/paypal/"));
}

function definition(steps: unknown[]): string {
  return JSON.stringify({
    format: "paypal-emulator-workflow",
    version: 1,
    name: "Under test",
    steps,
  });
}

async function created(source: string): Promise<string> {
  const result = await actions.createWorkflow({
    kind: "import",
    definition: source,
  });
  expect(result).toMatchObject({ success: true });
  return result.workflowId ?? "";
}

beforeEach(async () => {
  clearPayPalToken();
  requestHeaders.values = { host: LOCAL_HOST };
  proxy = () =>
    new Response(JSON.stringify({ products: [] }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-paypal-emulator-log-id": "req-1-abc",
      },
    });
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/v1/oauth2/token")) return tokenAnswer();
    return proxy(
      new URL(url).pathname.replace(/^\/api\/paypal/, ""),
      init ?? {},
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  actions = await import("@/app/actions/workflow");
  logs = await import("@/lib/api-log-store");
  store = await import("@/lib/workflow-store");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the request gate", () => {
  it("refuses a cross-origin call to every action before doing anything", async () => {
    requestHeaders.values = {
      host: LOCAL_HOST,
      origin: "https://evil.example",
    };
    const calls: Array<() => Promise<unknown>> = [
      () => actions.createWorkflow({ kind: "example" }),
      () =>
        actions.saveWorkflowDefinition({
          workflowId: "wf-000000000000",
          definition: "{}",
        }),
      () => actions.deleteWorkflow("wf-000000000000"),
      () =>
        actions.addStepToWorkflow({
          source: { kind: "recorded", logId: "req-1-a" },
          target: { newName: "x" },
        }),
      () => actions.runWorkflow("wf-000000000000"),
      () => actions.resumeWorkflowRun("wr-000000000000"),
      () => actions.retryWorkflowRun("wr-000000000000"),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toThrow(/refuses cross-origin requests/);
    }
    expect(store.countWorkflows()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("creating and editing", () => {
  it("saves the checkout example as a file every mode shares", async () => {
    const result = await actions.createWorkflow({ kind: "example" });
    expect(result.success).toBe(true);
    const onDisk = JSON.parse(
      readFileSync(join(dir, "workflows", `${result.workflowId}.json`), "utf8"),
    ) as WorkflowDefinition;
    expect(onDisk.steps).toEqual(checkoutExampleWorkflow().steps);
  });

  it("refuses a blank name and an over-long one", async () => {
    for (const name of ["   ", "x".repeat(121)]) {
      expect(
        await actions.createWorkflow({ kind: "blank", name }),
      ).toMatchObject({
        success: false,
        error: expect.stringMatching(
          /Name the workflow in 1 to 120 characters/,
        ),
      });
    }
    expect(
      await actions.createWorkflow({ kind: "blank", name: "Renewals" }),
    ).toMatchObject({ success: true });
  });

  it("names every problem in an import it refuses", async () => {
    const result = await actions.createWorkflow({
      kind: "import",
      definition: definition([
        { kind: "request", name: "A", method: "TRACE", path: "/x" },
        {
          kind: "request",
          name: "B",
          method: "GET",
          path: "https://example.com/x",
        },
      ]),
    });
    expect(result.success).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it("refuses a webhook type PayPal Emulator does not track, on save", async () => {
    const id = await created(definition([]));
    const result = await actions.saveWorkflowDefinition({
      workflowId: id,
      definition: definition([
        {
          kind: "request",
          name: "Capture",
          method: "POST",
          path: "/v2/checkout/orders/X/capture",
          assert: [
            {
              kind: "webhook",
              eventType: "PAYMENT.CAPTURE.DONE",
              resourceId: "X",
            },
          ],
        },
      ]),
    });
    expect(result.errors?.join(" ")).toMatch(
      /not an event type PayPal Emulator knows/,
    );
  });

  it("saves an edited definition over the same workflow and keeps its creation time", async () => {
    const id = await created(definition([]));
    const before = store.getWorkflow(id);
    const result = await actions.saveWorkflowDefinition({
      workflowId: id,
      definition: workflowText(checkoutExampleWorkflow()),
    });
    expect(result).toEqual({ success: true, workflowId: id });
    const after = store.getWorkflow(id);
    expect(after.kind === "workflow" && after.workflow.steps).toHaveLength(4);
    expect(
      after.kind === "workflow" &&
        before.kind === "workflow" &&
        after.workflow.createdAt,
    ).toBe(before.kind === "workflow" && before.workflow.createdAt);
  });

  it("answers the same refusal for a missing workflow and an id it never mints", async () => {
    for (const workflowId of ["wf-ffffffffffff", "../state"]) {
      expect(
        await actions.saveWorkflowDefinition({ workflowId, definition: "{}" }),
      ).toMatchObject({
        success: false,
        error: expect.stringMatching(/no longer exists/),
      });
      expect(await actions.deleteWorkflow(workflowId)).toMatchObject({
        success: false,
      });
    }
  });

  it("deletes a workflow", async () => {
    const id = await created(definition([]));
    expect(await actions.deleteWorkflow(id)).toEqual({ success: true });
    expect(store.getWorkflow(id)).toEqual({ kind: "absent" });
  });
});

describe("adding a request as a step", () => {
  async function recorded(
    over: Partial<ApiLogStore.ApiLogEntry> = {},
  ): Promise<string> {
    const id =
      over.id ?? `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await logs.addApiLog({
      id,
      method: "POST",
      path: "/v2/checkout/orders",
      status: 201,
      durationMs: 10,
      target: "emulator",
      requestHeaders: {
        authorization: "Bearer ••••••••",
        "content-type": "application/json",
        prefer: "return=representation",
        "paypal-request-id": "recorded-key",
      },
      requestBody: JSON.stringify({ intent: "CAPTURE" }),
      responseBody: "{}",
      createdAt: new Date().toISOString(),
      ...over,
    });
    return id;
  }

  it("keeps the method, path, body and allowed headers, and drops the credential and the key", async () => {
    const logId = await recorded();
    const result = await actions.addStepToWorkflow({
      source: { kind: "recorded", logId },
      target: { newName: "From the log" },
    });
    expect(result).toMatchObject({
      success: true,
      stepNumber: 1,
      masked: false,
    });
    const read = store.getWorkflow(result.workflowId ?? "");
    expect(read.kind === "workflow" && read.workflow.steps[0]).toEqual({
      kind: "request",
      name: "POST /v2/checkout/orders",
      method: "POST",
      path: "/v2/checkout/orders",
      headers: { Prefer: "return=representation" },
      body: { intent: "CAPTURE" },
      extract: [],
      assert: [{ kind: "status", equals: 201 }],
      continueOnFailure: false,
    });
  });

  it("appends to an existing workflow and says when the body held masked values", async () => {
    const id = await created(definition([]));
    const logId = await recorded({
      requestBody: JSON.stringify({ card: { number: "••••••••" } }),
    });
    const result = await actions.addStepToWorkflow({
      source: { kind: "recorded", logId },
      target: { workflowId: id },
    });
    expect(result).toMatchObject({
      success: true,
      workflowId: id,
      masked: true,
    });
  });

  it("adds a row from the offline sample session, whose ids PayPal Emulator seeds", async () => {
    const logId = await recorded({
      id: `${MOCK_REQUEST_ID_PREFIX}002`,
      status: 429,
    });
    const result = await actions.addStepToWorkflow({
      source: { kind: "recorded", logId },
      target: { newName: "From the sample session" },
    });
    expect(result).toMatchObject({ success: true, stepNumber: 1 });
    const read = store.getWorkflow(result.workflowId ?? "");
    expect(read.kind === "workflow" && read.workflow.steps[0]).toMatchObject({
      method: "POST",
      path: "/v2/checkout/orders",
      assert: [{ kind: "status", equals: 429 }],
    });
  });

  it("refuses the token exchange, a body that is not JSON, and a row no longer kept", async () => {
    const token = await recorded({ path: "/v1/oauth2/token", requestBody: "" });
    const form = await recorded({
      requestBody: "grant_type=client_credentials",
    });
    for (const [logId, message] of [
      [token, /cannot be a step/],
      [form, /recorded body is not JSON/],
      ["req-1-gone", /no longer recorded/],
      [`${MOCK_REQUEST_ID_PREFIX}999`, /no longer recorded/],
      ["../etc", /not one PayPal Emulator writes/],
    ] as const) {
      expect(
        await actions.addStepToWorkflow({
          source: { kind: "recorded", logId },
          target: { newName: "x" },
        }),
      ).toMatchObject({
        success: false,
        error: expect.stringMatching(message),
      });
    }
  });

  it("refuses a step past the cap", async () => {
    const full = definition(
      Array.from({ length: MAX_STEPS }, () => ({
        kind: "request",
        name: "List",
        method: "GET",
        path: "/v1/catalogs/products",
      })),
    );
    const id = await created(full);
    const logId = await recorded();
    expect(
      await actions.addStepToWorkflow({
        source: { kind: "recorded", logId },
        target: { workflowId: id },
      }),
    ).toMatchObject({
      success: false,
      error: expect.stringMatching(/already has 25 steps/),
    });
  });

  it("builds a step from an Explorer draft the way Send would build the request", async () => {
    const result = await actions.addStepToWorkflow({
      source: {
        kind: "explorer",
        draft: {
          operationId: "GET /v2/checkout/orders/{id}",
          pathParams: { id: "ORD-1" },
          queryParams: {},
          headers: { "PayPal-Request-Id": "paypal-emulator-draft-key" },
        },
      },
      target: { newName: "From the Explorer" },
    });
    expect(result.success).toBe(true);
    const read = store.getWorkflow(result.workflowId ?? "");
    expect(read.kind === "workflow" && read.workflow.steps[0]).toMatchObject({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headers: {},
    });
  });

  it("refuses a draft for an operation the catalog does not publish, or with a broken body", async () => {
    expect(
      await actions.addStepToWorkflow({
        source: {
          kind: "explorer",
          draft: {
            operationId: "GET /nope",
            pathParams: {},
            queryParams: {},
            headers: {},
          },
        },
        target: { newName: "x" },
      }),
    ).toMatchObject({
      success: false,
      error: expect.stringMatching(/not in the pinned catalog/),
    });
    expect(
      await actions.addStepToWorkflow({
        source: {
          kind: "explorer",
          draft: {
            operationId: "POST /v2/checkout/orders",
            pathParams: {},
            queryParams: {},
            headers: {},
            body: "{ broken",
          },
        },
        target: { newName: "x" },
      }),
    ).toMatchObject({
      success: false,
      error: expect.stringMatching(/not valid JSON/),
    });
  });
});

describe("running", () => {
  const listStep = {
    kind: "request",
    name: "List products",
    method: "GET",
    path: "/v1/catalogs/products?page_size=2",
    assert: [{ kind: "status", equals: 200 }],
  };

  it("sends every step to this PayPal Emulator's proxy with a minted token and records none of it", async () => {
    const id = await created(definition([listStep]));
    const result = await actions.runWorkflow(id);
    expect(result).toMatchObject({
      success: true,
      runId: expect.stringMatching(/^wr-[0-9a-f]{12}$/),
    });

    const [call] = proxyCalls();
    expect(call?.url).toBe(
      `http://${LOCAL_HOST}/api/paypal/v1/catalogs/products?page_size=2`,
    );
    expect((call?.init.headers as Record<string, string>).authorization).toBe(
      "Bearer minted-token",
    );
    // A run is PayPal Emulator's call, so the proxy keeps it out of "your app" (#1052).
    expect(
      (call?.init.headers as Record<string, string>)[
        "x-paypal-emulator-origin"
      ],
    ).toBe("workflow");

    const run = await store.getRun(result.runId ?? "");
    expect(run).toMatchObject({ status: "passed", target: "emulator" });
    expect(run?.steps[0]?.logId).toBe("req-1-abc");
    expect(JSON.stringify(run)).not.toContain("minted-token");
  });

  it("refuses to run a workflow with no steps", async () => {
    const id = await created(definition([]));
    expect(await actions.runWorkflow(id)).toMatchObject({
      success: false,
      error: expect.stringMatching(/no steps yet/),
    });
  });

  it("records an unreachable proxy on the run rather than failing the action", async () => {
    proxy = () => {
      throw new TypeError("fetch failed");
    };
    const id = await created(definition([listStep]));
    const result = await actions.runWorkflow(id);
    const run = await store.getRun(result.runId ?? "");
    expect(run?.firstFailure).toMatchObject({
      check: "Request",
      observed: expect.stringMatching(
        /could not reach its own proxy on 127\.0\.0\.1:2999/,
      ),
    });
  });

  it("does not create a run when no token can be minted", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    const id = await created(definition([listStep]));
    expect(await actions.runWorkflow(id)).toMatchObject({
      success: false,
      error: expect.stringMatching(
        /could not mint a token for the workflow run/,
      ),
    });
    expect(await store.listRuns(id)).toEqual([]);
  });

  it("pauses at an approval, then resumes and retries the same run", async () => {
    let captures = 0;
    proxy = (path) => {
      if (path === "/v2/checkout/orders") {
        return Response.json(
          {
            id: "ORD-7",
            status: "CREATED",
            links: [
              {
                rel: "approve",
                href: "http://127.0.0.1:2999/api/mock/approve?token=ORD-7",
              },
            ],
          },
          { status: 201 },
        );
      }
      captures += 1;
      return Response.json(
        captures === 1
          ? { name: "UNPROCESSABLE_ENTITY" }
          : { id: "ORD-7", status: "COMPLETED" },
        { status: captures === 1 ? 422 : 201 },
      );
    };
    const id = await created(
      definition([
        {
          kind: "request",
          name: "Create",
          method: "POST",
          path: "/v2/checkout/orders",
          body: { intent: "CAPTURE" },
          extract: [
            { variable: "order_id", from: "json", pointer: "/id" },
            { variable: "approve_url", from: "link", rel: "approve" },
          ],
        },
        { kind: "approval", name: "Approve", url: "{{approve_url}}" },
        {
          kind: "request",
          name: "Capture",
          method: "POST",
          path: "/v2/checkout/orders/{{order_id}}/capture",
          assert: [{ kind: "status", equals: 201 }],
        },
      ]),
    );
    const { runId = "" } = await actions.runWorkflow(id);
    expect((await store.getRun(runId))?.status).toBe("paused");

    // A second resume of the same pause cannot run the rest twice.
    expect(await actions.resumeWorkflowRun(runId)).toMatchObject({
      success: true,
    });
    expect(await actions.resumeWorkflowRun(runId)).toMatchObject({
      success: false,
      error: expect.stringMatching(/not waiting for an approval/),
    });
    const failed = await store.getRun(runId);
    expect(failed?.firstFailure).toMatchObject({
      index: 2,
      expected: "201",
      observed: "422",
    });

    expect(await actions.retryWorkflowRun(runId)).toMatchObject({
      success: true,
      runId,
    });
    const passed = await store.getRun(runId);
    expect(passed?.status).toBe("passed");
    const keys = proxyCalls()
      .filter((call) => call.url.endsWith("/capture"))
      .map(
        (call) =>
          (call.init.headers as Record<string, string>)["PayPal-Request-Id"],
      );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^paypal-emulator-/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("refuses a run id it never minted, one it does not hold, and one from the other mode", async () => {
    for (const runId of ["../x", "wr-ffffffffffff"]) {
      expect(await actions.resumeWorkflowRun(runId)).toMatchObject({
        success: false,
        error: expect.stringMatching(/not recorded in this environment/),
      });
    }
    const id = await created(definition([listStep]));
    const { runId = "" } = await actions.runWorkflow(id);
    const stored = await store.getRun(runId);
    if (!stored) throw new Error("the run was not stored");
    await store.saveRun({ ...stored, target: "sandbox", status: "failed" });
    expect(await actions.retryWorkflowRun(runId)).toMatchObject({
      success: false,
      error: expect.stringMatching(/not recorded in this environment/),
    });
  });
});
