/**
 * The headless run endpoint (#352), against a real temporary data directory
 * and a fetch that stands in for PayPal Emulator's own recording proxy, as
 * workflow-action.test.ts drives the Run button's Server Action.
 *
 * @route /api/paypal-emulator/workflows/run
 *
 * What a caller of the endpoint observes: a saved workflow runs through the
 * same Server Action the Run button calls and answers a bounded result; a
 * workflow that needs a buyer is refused before anything is sent; a body,
 * id or workflow it cannot run is refused with a reason; and nothing in the
 * answer carries the token PayPal Emulator minted.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as RunRoute from "@/app/api/paypal-emulator/workflows/run/route";
import type * as WorkflowStore from "@/lib/workflow-store";
import { clearPayPalToken } from "@/lib/paypal-api";
import {
  checkoutExampleWorkflow,
  WORKFLOW_FORMAT,
  WORKFLOW_VERSION,
  type WorkflowStep,
} from "@/lib/workflow";
import type { HeadlessResult } from "@/lib/workflow-runner";
import { tempDataDir } from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const dir = tempDataDir("workflow-run-route", {
  environment: "offline",
  noForwardUrl: true,
});

let route: typeof RunRoute;
let store: typeof WorkflowStore;
let fetchMock: Mock;
/** The proxy's answer to each call: the status the list step receives. */
let listStatus: number;

const listStep: WorkflowStep = {
  kind: "request",
  name: "List products",
  method: "GET",
  path: "/v1/catalogs/products?page_size=2",
  headers: {},
  extract: [],
  assert: [{ kind: "status", equals: 200 }],
  continueOnFailure: false,
};

function proxyCalls(): string[] {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.includes("/api/paypal/"));
}

function saved(steps: WorkflowStep[], id = "wf-0000000000a1"): string {
  store.writeWorkflow({
    format: WORKFLOW_FORMAT,
    version: WORKFLOW_VERSION,
    name: "Under test",
    steps,
    id,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  });
  return id;
}

function post(
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return route.POST(
    new Request("http://localhost:2999/api/paypal-emulator/workflows/run", {
      method: "POST",
      headers: { host: "localhost:2999", ...headers },
      body,
    }),
  );
}

beforeEach(async () => {
  clearPayPalToken();
  listStatus = 200;
  fetchMock = vi.fn(async (input: string) => {
    if (String(input).includes("/v1/oauth2/token")) {
      return Response.json({ access_token: "minted-token", expires_in: 32000 });
    }
    return Response.json(
      { products: [] },
      {
        status: listStatus,
        headers: { "x-paypal-emulator-log-id": "req-1-abc" },
      },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  // Imported after tempDataDir has pointed PAYPAL_EMULATOR_DATA_DIR at this file's
  // directory and fetch is stubbed, as workflow-action.test.ts does: a
  // static import would load the stores first (#285).
  route = await import("@/app/api/paypal-emulator/workflows/run/route");
  store = await import("@/lib/workflow-store");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("running a saved workflow headlessly", () => {
  it("runs it through the Run button's action and answers a passed result", async () => {
    const id = saved([listStep]);
    const res = await post(JSON.stringify({ workflowId: id }));
    expect(res.status).toBe(200);
    const result = (await res.json()) as HeadlessResult;
    expect(result).toMatchObject({
      workflowId: id,
      name: "Under test",
      runId: expect.stringMatching(/^wr-[0-9a-f]{12}$/),
      target: "emulator",
      status: "passed",
      steps: [
        {
          number: 1,
          status: "passed",
          httpStatus: 200,
          logId: "req-1-abc",
          path: "/v1/catalogs/products",
        },
      ],
    });
    expect(result.parity).toMatch(/emulator evidence|recorded sandbox/);
    expect(proxyCalls()).toEqual([
      "http://127.0.0.1:2999/api/paypal/v1/catalogs/products?page_size=2",
    ]);
    // The run is stored the way an interactive one is, so it is on the
    // run page of the PayPal Emulator that ran it.
    expect(await store.getRun(result.runId)).toMatchObject({
      status: "passed",
    });
    expect(JSON.stringify(result)).not.toContain("minted-token");
  });

  it("answers a failed run with its first failure, still as a result", async () => {
    listStatus = 404;
    const id = saved([listStep, { ...listStep, name: "Never sent" }]);
    const res = await post(JSON.stringify({ workflowId: id }));
    expect(res.status).toBe(200);
    const result = (await res.json()) as HeadlessResult;
    expect(result.status).toBe("failed");
    expect(result.firstFailure).toMatchObject({
      index: 0,
      stepName: "List products",
      check: "HTTP status",
      expected: "200",
      observed: "404",
    });
    expect(result.steps[1]?.status).toBe("not-run");
    expect(proxyCalls()).toHaveLength(1);
  });

  it("refuses a workflow with a buyer approval before sending anything", async () => {
    const id = saved(checkoutExampleWorkflow().steps);
    const res = await post(JSON.stringify({ workflowId: id }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      name: "PAYPAL_EMULATOR_WORKFLOW_NOT_HEADLESS",
      message: expect.stringMatching(/^Step 2 \(Buyer approves\) waits/),
    });
    expect(proxyCalls()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers the Run button's refusal for a workflow with no steps", async () => {
    const id = saved([]);
    const res = await post(JSON.stringify({ workflowId: id }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_WORKFLOW_NOT_RUN",
      message: expect.stringMatching(/no steps yet/),
    });
  });
});

describe("what it refuses", () => {
  it.each([
    ["a body that is not JSON", "not json"],
    ["no workflowId", "{}"],
    ["a workflowId that is not a string", '{"workflowId": 7}'],
    ["an id the store never mints", '{"workflowId": "../state"}'],
    ["a JSON value that is not an object", "null"],
  ])("refuses %s with a 400", async (_, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      name: "PAYPAL_EMULATOR_BAD_REQUEST",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 404 for a workflow that is not saved", async () => {
    const res = await post(JSON.stringify({ workflowId: "wf-0000000000ff" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      name: "PAYPAL_EMULATOR_WORKFLOW_NOT_FOUND",
      message: "No saved workflow has the id wf-0000000000ff.",
    });
  });

  it("answers 404 with the store's reason for a file it cannot read", async () => {
    mkdirSync(join(dir, "workflows"), { recursive: true });
    writeFileSync(join(dir, "workflows", "wf-0000000000ee.json"), "{");
    const res = await post(JSON.stringify({ workflowId: "wf-0000000000ee" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      message: "The file is not valid JSON. Fix or delete it.",
    });
  });

  it("refuses a cross-origin caller before reading the body", async () => {
    const id = saved([listStep]);
    const res = await post(JSON.stringify({ workflowId: id }), {
      origin: "https://example.com",
    });
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
