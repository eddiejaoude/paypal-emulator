/**
 * Running a saved workflow (lib/workflow-runner.ts, #361), against fake
 * ports so every rule is observable without a server.
 *
 * The fake target below behaves like the emulator for the four calls the
 * checkout example makes, and every call it receives is kept, so a test can
 * assert what was SENT (the rendered path, the idempotency key, the absence
 * of any credential) as well as what the run recorded.
 */
import { describe, expect, it } from "vitest";
import { at } from "../support/at";
import {
  advanceRun,
  beginAdvance,
  headlessRefusal,
  headlessResult,
  MAX_HEADLESS_TEXT,
  createRun,
  matrixCapability,
  parityNote,
  resumeRun,
  retryRun,
  settleStaleRun,
  type OutgoingRequest,
  type RunnerPorts,
  type SendResult,
  type StepCapability,
  type WebhookObservation,
  type WorkflowRun,
} from "@/lib/workflow-runner";
import {
  checkoutExampleWorkflow,
  WORKFLOW_FORMAT,
  WORKFLOW_VERSION,
  type RequestStep,
  type WorkflowDefinition,
  type WorkflowStep,
} from "@/lib/workflow";

type Answer = (request: OutgoingRequest) => SendResult;

interface Fake {
  ports: RunnerPorts;
  sent: OutgoingRequest[];
  /** Every run the runner stored, as it stood when stored. */
  saved: WorkflowRun[];
  /** How many times findWebhook was asked. */
  polls: () => number;
  /** What each findWebhook call asked for, in order. */
  lookups: Array<{ eventType: string; resourceId: string; since: string }>;
  /** The fake clock's ISO instant at each `send`, in order. */
  sendInstants: string[];
}

const APPROVE = "http://127.0.0.1:2999/api/mock/approve?token=ORD-1";

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): SendResult {
  return {
    ok: true,
    status,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    durationMs: 12,
  };
}

/** The emulator's answers for the checkout example, one per path. */
const checkoutTarget: Answer = (request) => {
  if (request.path === "/v2/checkout/orders") {
    return json(
      201,
      {
        id: "ORD-1",
        status: "CREATED",
        links: [{ rel: "approve", href: APPROVE, method: "GET" }],
      },
      { "x-paypal-emulator-log-id": "req-1-a" },
    );
  }
  if (request.path === "/v2/checkout/orders/ORD-1/capture") {
    return json(
      201,
      {
        id: "ORD-1",
        status: "COMPLETED",
        purchase_units: [{ payments: { captures: [{ id: "CAP-1" }] } }],
      },
      { "x-paypal-emulator-log-id": "req-2-b" },
    );
  }
  if (request.path === "/v2/payments/captures/CAP-1/refund") {
    return json(
      201,
      { id: "REF-1", status: "COMPLETED" },
      {
        "x-paypal-emulator-log-id": "req-3-c",
      },
    );
  }
  return json(404, { name: "RESOURCE_NOT_FOUND" });
};

function fake(
  options: {
    answer?: Answer;
    webhook?: (poll: number) => WebhookObservation | null;
    capability?: (method: string, path: string) => StepCapability;
    supportsRequestId?: (method: string, path: string) => boolean;
  } = {},
): Fake {
  const sent: OutgoingRequest[] = [];
  const saved: WorkflowRun[] = [];
  const lookups: Fake["lookups"] = [];
  const sendInstants: string[] = [];
  let clock = 1_000;
  let polls = 0;
  let keys = 0;
  const ports: RunnerPorts = {
    async send(request) {
      sent.push(request);
      sendInstants.push(new Date(clock).toISOString());
      return (options.answer ?? checkoutTarget)(request);
    },
    async findWebhook(eventType, resourceId, since) {
      polls += 1;
      lookups.push({ eventType, resourceId, since });
      return (
        options.webhook ??
        (() => ({
          id: "WH-1",
          type: "PAYMENT.CAPTURE.COMPLETED",
          forwarded: false,
          attempts: 0,
          lastStatus: null,
        }))
      )(polls);
    },
    async sleep(ms) {
      clock += ms;
    },
    now: () => clock,
    nowIso: () => new Date(clock).toISOString(),
    newRequestId: () => `key-${++keys}`,
    supportsRequestId: options.supportsRequestId ?? (() => true),
    capability:
      options.capability ??
      (() => ({ servedOffline: true, sandboxComparison: null })),
    async save(run) {
      saved.push(structuredClone(run));
    },
  };
  return { ports, sent, saved, polls: () => polls, lookups, sendInstants };
}

function start(
  definition: WorkflowDefinition = checkoutExampleWorkflow(),
  target: "emulator" | "sandbox" = "emulator",
): WorkflowRun {
  return createRun({
    id: "wr-000000000001",
    workflowId: "wf-000000000001",
    definition,
    target,
    startedAt: "2026-09-30T12:00:00.000Z",
    builtIns: {
      returnUrl: "http://localhost:2999/approve",
      cancelUrl: "http://localhost:2999/approve?cancelled=1",
    },
  });
}

function oneStep(
  step: Partial<RequestStep>,
  more: WorkflowStep[] = [],
): WorkflowDefinition {
  return {
    format: WORKFLOW_FORMAT,
    version: WORKFLOW_VERSION,
    name: "One",
    steps: [
      {
        kind: "request",
        name: "Create order",
        method: "POST",
        path: "/v2/checkout/orders",
        headers: {},
        body: { intent: "CAPTURE" },
        extract: [],
        assert: [],
        continueOnFailure: false,
        ...step,
      },
      ...more,
    ],
  };
}

describe("a run of the checkout example", () => {
  it("pauses at the approval with the extracted link, then resumes to a pass", async () => {
    const { ports, sent } = fake();
    const run = await advanceRun(start(), ports);

    expect(run.status).toBe("paused");
    expect(run.nextStep).toBe(1);
    expect(run.steps[1]).toMatchObject({
      status: "paused",
      approvalUrl: APPROVE,
    });
    expect(run.variables.order_id).toBe("ORD-1");
    expect(sent).toHaveLength(1);

    const resumed = resumeRun(run, "2026-09-30T12:01:00.000Z");
    expect(resumed.ok).toBe(true);
    await advanceRun(run, ports);

    expect(run.status).toBe("passed");
    expect(run.firstFailure).toBeUndefined();
    expect(run.steps.map((step) => step.status)).toEqual([
      "passed",
      "approved",
      "passed",
      "passed",
    ]);
    // Values flowed from one answer into the next request's path.
    expect(sent.map((request) => request.path)).toEqual([
      "/v2/checkout/orders",
      "/v2/checkout/orders/ORD-1/capture",
      "/v2/payments/captures/CAP-1/refund",
    ]);
    expect(run.steps[2]?.logId).toBe("req-2-b");
    expect(run.steps[2]?.assertions.map((a) => a.passed)).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it("fills the built-in return URLs into the create body", async () => {
    const { ports, sent } = fake();
    await advanceRun(start(), ports);
    expect(JSON.parse(sent[0]?.body ?? "{}")).toMatchObject({
      application_context: {
        return_url: "http://localhost:2999/approve",
        cancel_url: "http://localhost:2999/approve?cancelled=1",
      },
    });
    expect(sent[0]?.headers["Content-Type"]).toBe("application/json");
  });

  it("never sends or records a credential", async () => {
    const { ports, sent } = fake();
    const run = await advanceRun(start(), ports);
    for (const request of sent) {
      expect(
        Object.keys(request.headers).map((h) => h.toLowerCase()),
      ).not.toContain("authorization");
    }
    expect(JSON.stringify(run)).not.toMatch(/authorization/i);
  });
});

describe("idempotency keys", () => {
  it("sends one per supported mutating step and keeps it across a retry", async () => {
    let captures = 0;
    const { ports, sent } = fake({
      answer: (request) => {
        if (request.path.endsWith("/capture")) {
          captures += 1;
          if (captures === 1)
            return json(500, { name: "INTERNAL_SERVER_ERROR" });
        }
        return checkoutTarget(request);
      },
    });
    const run = await advanceRun(start(), ports);
    resumeRun(run, "t");
    await advanceRun(run, ports);
    expect(run.status).toBe("failed");
    expect(run.firstFailure).toMatchObject({ index: 2, check: "HTTP status" });

    const retried = retryRun(run, "t2");
    expect(retried.ok).toBe(true);
    await advanceRun(run, ports);
    expect(run.status).toBe("passed");

    const keysByPath = sent.map((r) => [
      r.path,
      r.headers["PayPal-Request-Id"],
    ]);
    expect(keysByPath).toEqual([
      ["/v2/checkout/orders", "key-1"],
      ["/v2/checkout/orders/ORD-1/capture", "key-2"],
      // The retry sends the capture's FIRST key, which is what makes it safe.
      ["/v2/checkout/orders/ORD-1/capture", "key-2"],
      ["/v2/payments/captures/CAP-1/refund", "key-3"],
    ]);
    expect(run.steps[2]).toMatchObject({ attempts: 2, requestId: "key-2" });
  });

  it("accepts the 200 a replayed key answers on a retry, and only there", async () => {
    // The capture reached PayPal and answered 201, but a later assertion on
    // it failed. The retry resends the key, and PayPal answers the replay
    // with 200 and the capture's current state.
    let attempt = 0;
    const { ports } = fake({
      answer: () => {
        attempt += 1;
        return attempt === 1
          ? json(201, { status: "PENDING" })
          : json(200, { status: "COMPLETED" });
      },
    });
    const run = await advanceRun(
      start(
        oneStep({
          assert: [
            { kind: "status", equals: 201 },
            { kind: "field", pointer: "/status", equals: "COMPLETED" },
          ],
        }),
      ),
      ports,
    );
    expect(run.firstFailure).toMatchObject({ check: "Field /status" });

    retryRun(run, "t2");
    await advanceRun(run, ports);
    expect(run.status).toBe("passed");
    expect(run.steps[0]?.assertions[0]).toMatchObject({
      label: "HTTP status",
      passed: true,
      observed: expect.stringMatching(/^200 \(a replay/),
    });

    // A first attempt that answers 200 sent no earlier key: no replay.
    const first = await advanceRun(
      start(oneStep({ assert: [{ kind: "status", equals: 201 }] })),
      fake({ answer: () => json(200, {}) }).ports,
    );
    expect(first.firstFailure).toMatchObject({
      check: "HTTP status",
      expected: "201",
      observed: "200",
    });
  });

  it("sends none for a GET or an operation PayPal documents no key for", async () => {
    const { ports, sent } = fake({
      supportsRequestId: (method) => method === "POST",
      answer: () => json(200, {}),
    });
    await advanceRun(
      start(
        oneStep(
          { method: "GET", path: "/v1/catalogs/products", body: undefined },
          [
            {
              kind: "request",
              name: "Cancel",
              method: "POST",
              path: "/v1/billing/subscriptions/I-1/cancel",
              headers: {},
              extract: [],
              assert: [],
              continueOnFailure: false,
            },
          ],
        ),
      ),
      { ...ports, supportsRequestId: (_m, path) => !path.endsWith("/cancel") },
    );
    expect(sent.map((r) => r.headers["PayPal-Request-Id"])).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("sends an author's explicit key as written", async () => {
    const { ports, sent } = fake({ answer: () => json(201, {}) });
    const run = await advanceRun(
      start(oneStep({ headers: { "PayPal-Request-Id": "mine-{{run.id}}" } })),
      ports,
    );
    expect(sent[0]?.headers["PayPal-Request-Id"]).toBe("mine-wr-000000000001");
    expect(run.requestIds).toEqual({});
  });
});

describe("failures", () => {
  it("stops at the first failed step by default and names step, check, expected, observed and call", async () => {
    const { ports, sent } = fake({
      answer: () =>
        json(
          422,
          { name: "UNPROCESSABLE_ENTITY" },
          { "x-paypal-emulator-log-id": "req-9-z" },
        ),
    });
    const run = await advanceRun(
      start(
        oneStep({ assert: [{ kind: "status", equals: 201 }] }, [
          {
            kind: "request",
            name: "Never sent",
            method: "GET",
            path: "/v1/catalogs/products",
            headers: {},
            extract: [],
            assert: [],
            continueOnFailure: false,
          },
        ]),
      ),
      ports,
    );
    expect(run.status).toBe("failed");
    expect(run.firstFailure).toEqual({
      index: 0,
      stepName: "Create order",
      check: "HTTP status",
      expected: "201",
      observed: "422",
      logId: "req-9-z",
      requestId: "key-1",
    });
    expect(sent).toHaveLength(1);
    expect(run.steps[1]?.status).toBe("not-run");
  });

  it("continues past a failing step that says so, and still fails the run on its first failure", async () => {
    const { ports, sent } = fake({ answer: () => json(400, {}) });
    const run = await advanceRun(
      start(
        oneStep(
          {
            continueOnFailure: true,
            assert: [{ kind: "status", equals: 201 }],
          },
          [
            {
              kind: "request",
              name: "Second",
              method: "GET",
              path: "/v1/catalogs/products",
              headers: {},
              extract: [],
              assert: [{ kind: "status", equals: 200 }],
              continueOnFailure: false,
            },
          ],
        ),
      ),
      ports,
    );
    expect(sent).toHaveLength(2);
    expect(run.status).toBe("failed");
    expect(run.firstFailure?.index).toBe(0);
    expect(run.steps.map((s) => s.status)).toEqual(["failed", "failed"]);
  });

  it("fails a step whose extraction finds nothing, and the next step never sends a blank", async () => {
    const { ports, sent } = fake({
      answer: () => json(201, { status: "CREATED" }),
    });
    const run = await advanceRun(
      start(
        oneStep({
          extract: [{ variable: "order_id", from: "json", pointer: "/id" }],
        }),
      ),
      ports,
    );
    expect(run.firstFailure).toMatchObject({
      check: "Extraction",
      observed:
        "Could not extract order_id: the response body has nothing at /id.",
    });
    expect(run.variables.order_id).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it("refuses to send a step whose path needs a value no step produced", async () => {
    const { ports, sent } = fake();
    const definition = oneStep({ path: "/v2/checkout/orders/{{order_id}}" });
    const run = await advanceRun(start(definition), ports);
    expect(run.firstFailure).toMatchObject({ check: "Variables" });
    expect(run.firstFailure?.observed).toMatch(/\{\{order_id\}\} has no value/);
    expect(sent).toHaveLength(0);
  });

  it("refuses a path value that is empty or only dots before sending it", async () => {
    // ".." the path check would catch after rendering; "." and "" it would
    // not, and the URL parser would resolve them into a different call.
    for (const id of ["..", ".", ""]) {
      const { ports, sent } = fake({
        answer: () => json(201, { id }),
      });
      const run = await advanceRun(
        start(
          oneStep(
            {
              extract: [{ variable: "order_id", from: "json", pointer: "/id" }],
            },
            [
              {
                kind: "request",
                name: "Read",
                method: "GET",
                path: "/v2/checkout/orders/{{order_id}}?fields={{order_id}}",
                headers: {},
                extract: [],
                assert: [],
                continueOnFailure: false,
              },
            ],
          ),
        ),
        ports,
      );
      expect(run.firstFailure).toMatchObject({ index: 1, check: "Path" });
      expect(run.firstFailure?.observed).toMatch(/^\{\{order_id\}\} /);
      expect(sent).toHaveLength(1);
    }
  });

  it("does not judge a value that only fills the query", async () => {
    const { ports, sent } = fake({ answer: () => json(200, { id: "" }) });
    const run = await advanceRun(
      start(
        oneStep(
          {
            method: "GET",
            path: "/v1/catalogs/products",
            body: undefined,
            extract: [{ variable: "page", from: "json", pointer: "/id" }],
          },
          [
            {
              kind: "request",
              name: "List",
              method: "GET",
              path: "/v1/catalogs/products?page_token={{page}}",
              headers: {},
              extract: [],
              assert: [],
              continueOnFailure: false,
            },
          ],
        ),
      ),
      ports,
    );
    expect(run.status).toBe("passed");
    expect(sent[1]?.path).toBe("/v1/catalogs/products?page_token=");
  });

  it("records a request that could not be sent", async () => {
    const { ports } = fake({
      answer: () => ({
        ok: false,
        error: "PayPal Emulator could not reach its own proxy.",
      }),
    });
    const run = await advanceRun(start(oneStep({})), ports);
    expect(run.firstFailure).toMatchObject({
      check: "Request",
      observed: "PayPal Emulator could not reach its own proxy.",
    });
    expect(run.steps[0]?.request?.path).toBe("/v2/checkout/orders");
  });

  it("stops rather than open an approval link that is not PayPal Emulator or the sandbox", async () => {
    const live = ["https://www", "paypal", "com/checkoutnow?token=1"].join(".");
    const { ports } = fake({
      answer: () =>
        json(201, {
          id: "O",
          status: "CREATED",
          links: [{ rel: "approve", href: live }],
        }),
    });
    const run = await advanceRun(start(), ports);
    expect(run.status).toBe("failed");
    expect(run.firstFailure).toMatchObject({
      index: 1,
      check: "Approval link",
    });
    expect(run.steps[1]?.approvalUrl).toBeUndefined();
  });
});

describe("webhook assertions", () => {
  function webhookStep(
    handler: "any" | "accepted" | "rejected",
  ): WorkflowDefinition {
    return oneStep({
      extract: [{ variable: "id", from: "json", pointer: "/id" }],
      assert: [
        {
          kind: "webhook",
          eventType: "PAYMENT.CAPTURE.COMPLETED",
          resourceId: "{{id}}",
          handler,
          withinMs: 2_000,
        },
      ],
    });
  }
  const answer: Answer = () => json(201, { id: "CAP-9" });

  it("waits for the delivery, polling until it arrives", async () => {
    const { ports, polls } = fake({
      answer,
      webhook: (poll) =>
        poll < 3
          ? null
          : {
              id: "WH-9",
              type: "x",
              forwarded: true,
              attempts: 1,
              lastStatus: 200,
            },
    });
    const run = await advanceRun(start(webhookStep("accepted")), ports);
    expect(run.status).toBe("passed");
    expect(polls()).toBe(3);
    expect(run.steps[0]?.assertions[0]?.observed).toBe(
      "delivered WH-9, accepted by your handler (200)",
    );
  });

  it("fails with a sandbox hint when nothing arrives in the window", async () => {
    const { ports, polls } = fake({ answer, webhook: () => null });
    const run = await advanceRun(start(webhookStep("any"), "sandbox"), ports);
    expect(run.firstFailure?.observed).toMatch(
      /no PAYMENT.CAPTURE.COMPLETED naming CAP-9 arrived in time\. Sandbox deliveries/,
    );
    // 2 000 ms at 500 ms a poll: the first look plus four after sleeping.
    expect(polls()).toBe(5);
  });

  it("judges the local handler's answer", async () => {
    const refused: WebhookObservation = {
      id: "WH-9",
      type: "x",
      forwarded: false,
      attempts: 1,
      lastStatus: 500,
    };
    const accepted = await advanceRun(
      start(webhookStep("accepted")),
      fake({ answer, webhook: () => refused }).ports,
    );
    expect(accepted.firstFailure).toMatchObject({
      expected: "delivered within 2000 ms and accepted by your handler",
      observed: "delivered WH-9, refused by your handler (500)",
    });
    const rejected = await advanceRun(
      start(webhookStep("rejected")),
      fake({ answer, webhook: () => refused }).ports,
    );
    expect(rejected.status).toBe("passed");
  });

  it("keeps waiting for the handler's attempt when one is asserted", async () => {
    const { ports, polls } = fake({
      answer,
      webhook: (poll) => ({
        id: "WH-9",
        type: "x",
        forwarded: poll >= 2,
        attempts: poll >= 2 ? 1 : 0,
        lastStatus: poll >= 2 ? 204 : null,
      }),
    });
    const run = await advanceRun(start(webhookStep("accepted")), ports);
    expect(run.status).toBe("passed");
    expect(polls()).toBe(2);
  });

  it("does not wait out the window when an earlier assertion already failed", async () => {
    const { ports, polls } = fake({ answer: () => json(422, { id: "X" }) });
    const definition = webhookStep("any");
    const step = definition.steps[0] as RequestStep;
    step.assert.unshift({ kind: "status", equals: 201 });
    const run = await advanceRun(start(definition), ports);
    expect(polls()).toBe(0);
    expect(run.steps[0]?.assertions[1]?.observed).toMatch(/not checked/);
  });

  it("asks only for deliveries stored since the instant before the step's request went out (#1263)", async () => {
    const { ports, lookups, sendInstants } = fake({
      answer,
      webhook: () => null,
    });
    const run = await advanceRun(start(webhookStep("any")), ports);
    const since = run.steps[0]?.sentAt;
    expect(since).toBe(sendInstants[0]);
    expect(lookups).toHaveLength(5);
    for (const lookup of lookups) {
      expect(lookup).toEqual({
        eventType: "PAYMENT.CAPTURE.COMPLETED",
        resourceId: "CAP-9",
        since,
      });
    }
  });

  it("asks from each step's own send, so an earlier step's delivery cannot answer a later one", async () => {
    const definition = webhookStep("any");
    const first = definition.steps[0] as RequestStep;
    definition.steps.push({ ...structuredClone(first), name: "Again" });
    const { ports, lookups, sendInstants } = fake({
      answer,
      // The first step's delivery shows up on its third look, after two
      // sleeps have moved the clock on.
      webhook: (poll) =>
        poll < 3
          ? null
          : {
              id: "WH-9",
              type: "x",
              forwarded: true,
              attempts: 1,
              lastStatus: 200,
            },
    });
    const run = await advanceRun(start(definition), ports);
    expect(run.status).toBe("passed");
    expect(sendInstants).toHaveLength(2);
    expect(lookups.map((lookup) => lookup.since)).toEqual([
      sendInstants[0],
      sendInstants[0],
      sendInstants[0],
      sendInstants[1],
    ]);
    expect(at(sendInstants, 1) > at(sendInstants, 0)).toBe(true);
  });

  it("keeps the first attempt's since on a retry, so a replayed call's delivery still counts", async () => {
    const { ports, lookups, sendInstants } = fake({
      answer,
      webhook: () => null,
    });
    const failed = await advanceRun(start(webhookStep("any")), ports);
    expect(failed.status).toBe("failed");
    const firstSince = failed.steps[0]?.sentAt;
    const retried = retryRun(failed, "2026-09-30T12:05:00.000Z");
    if (!retried.ok) throw new Error(retried.error);
    const again = await advanceRun(retried.run, ports);
    expect(sendInstants).toHaveLength(2);
    expect(at(sendInstants, 1) > at(sendInstants, 0)).toBe(true);
    expect(again.steps[0]?.sentAt).toBe(firstSince);
    expect(lookups.at(-1)?.since).toBe(firstSince);
  });

  it("keeps a later step's since across a retry that resets it, so its replayed call's delivery still counts", async () => {
    // Step 1 fails but continues; step 2 runs, sends, and its webhook
    // arrives. Retrying from step 1 resets step 2, which then replays its
    // key and causes no new delivery: it must still look from its first send.
    const definition = oneStep(
      {
        name: "Fails and continues",
        assert: [{ kind: "status", equals: 200 }],
        continueOnFailure: true,
      },
      webhookStep("any").steps,
    );
    const { ports, lookups, sendInstants } = fake({
      answer,
      webhook: () => ({
        id: "WH-9",
        type: "x",
        forwarded: true,
        attempts: 1,
        lastStatus: 200,
      }),
    });
    const failed = await advanceRun(start(definition), ports);
    expect(failed.status).toBe("failed");
    expect(failed.firstFailure?.index).toBe(0);
    const firstSince = failed.steps[1]?.sentAt;
    expect(firstSince).toBe(sendInstants[1]);
    const retried = retryRun(failed, "2026-09-30T12:05:00.000Z");
    if (!retried.ok) throw new Error(retried.error);
    expect(retried.run.steps[1]?.status).toBe("not-run");
    expect(retried.run.steps[1]?.sentAt).toBe(firstSince);
    // The fake clock only moves on a sleep, so make the retry's sends later.
    await ports.sleep(1_000);
    const again = await advanceRun(retried.run, ports);
    expect(sendInstants).toHaveLength(4);
    expect(at(sendInstants, 3) > at(sendInstants, 1)).toBe(true);
    expect(again.steps[1]?.sentAt).toBe(firstSince);
    expect(lookups.at(-1)?.since).toBe(firstSince);
  });

  it("keeps the in-flight step's sentAt when a stale run is settled", async () => {
    const { ports, saved } = fake({ answer, webhook: () => null });
    await advanceRun(start(webhookStep("any")), ports);
    // The run as stored just before the call went out.
    const inFlight = structuredClone(
      at(
        saved.filter((run) => run.steps[0]?.sentAt && !run.steps[0].response),
        0,
      ),
    );
    inFlight.status = "running";
    inFlight.staleAfter = "1970-01-01T00:00:00.000Z";
    const settled = settleStaleRun(inFlight, Date.now());
    expect(settled.status).toBe("failed");
    expect(settled.steps[0]?.sentAt).toBe(inFlight.steps[0]?.sentAt);
  });
});

describe("schema assertions", () => {
  it("passes a matching body and lists what a mismatching one breaks", async () => {
    const schemaStep = oneStep({
      assert: [
        {
          kind: "schema",
          schema: {
            type: "object",
            required: ["id", "status"],
            properties: { status: { type: "string", enum: ["CREATED"] } },
          },
        },
      ],
    });
    const good = await advanceRun(
      start(schemaStep),
      fake({ answer: () => json(201, { id: "O", status: "CREATED" }) }).ports,
    );
    expect(good.status).toBe("passed");

    const bad = await advanceRun(
      start(schemaStep),
      fake({ answer: () => json(201, { status: "DONE" }) }).ports,
    );
    expect(bad.firstFailure).toMatchObject({ check: "Response schema" });
    expect(bad.firstFailure?.observed).toMatch(
      /\/id MISSING_REQUIRED_PARAMETER/,
    );

    const notJson = await advanceRun(
      start(schemaStep),
      fake({
        answer: () => ({
          ok: true,
          status: 502,
          headers: {},
          body: "<html>",
          durationMs: 1,
        }),
      }).ports,
    );
    expect(notJson.firstFailure?.observed).toBe("the body is not JSON");
  });
});

describe("redaction", () => {
  it("extracts the redacted value, so a credential never becomes a variable", async () => {
    const { ports } = fake({
      answer: () => json(200, { access_token: "A21AAsecret", id: "X" }),
    });
    const run = await advanceRun(
      start(
        oneStep({
          method: "GET",
          path: "/v1/identity/oauth2/userinfo",
          body: undefined,
          extract: [
            { variable: "token", from: "json", pointer: "/access_token" },
          ],
        }),
      ),
      ports,
    );
    expect(run.variables.token).toBe("••••••••");
    expect(JSON.stringify(run)).not.toContain("A21AAsecret");
  });
});

describe("capability and parity", () => {
  it("stops an emulator run before sending anything when a step is not served offline", async () => {
    const { ports, sent } = fake({
      capability: (_m, path) => ({
        servedOffline: !path.startsWith("/v2/payments"),
        sandboxComparison: null,
      }),
    });
    const run = await advanceRun(start(), ports);
    expect(sent).toHaveLength(0);
    expect(run.firstFailure).toMatchObject({ index: 3, check: "Capability" });
    expect(run.steps[3]?.error).toMatch(
      /does not serve POST \/v2\/payments\/captures\/\{\{capture_id\}\}\/refund/,
    );
    expect(retryRun(run, "t")).toMatchObject({ ok: false });
  });

  it("does not ask the emulator question of a sandbox run", async () => {
    const { ports, sent } = fake({
      capability: () => ({ servedOffline: false, sandboxComparison: null }),
    });
    const run = await advanceRun(start(undefined, "sandbox"), ports);
    expect(run.status).toBe("paused");
    expect(sent).toHaveLength(1);
    expect(run.steps[0]?.evidence).toBe("Answered by the PayPal sandbox.");
  });

  it("never claims sandbox parity for steps with only emulator evidence", () => {
    const run = start();
    expect(
      parityNote(run, () => ({ servedOffline: true, sandboxComparison: null })),
    ).toBe(
      "3 of 3 request steps have no recorded sandbox comparison, so this run " +
        "is emulator evidence for them, not sandbox parity.",
    );
    expect(
      parityNote(run, () => ({
        servedOffline: true,
        sandboxComparison: "abc on 2026-01-01",
      })),
    ).toMatch(/still the Local emulator's/);
    expect(parityNote(start(undefined, "sandbox"), matrixCapability)).toBe(
      "Every request in this run was answered by the PayPal sandbox.",
    );
  });

  it("reads the compatibility matrix, templates included", () => {
    expect(
      matrixCapability("POST", "/v2/checkout/orders/{{order_id}}/capture"),
    ).toMatchObject({ servedOffline: true });
    expect(matrixCapability("POST", "/v9/nothing/here")).toEqual({
      servedOffline: false,
      sandboxComparison: null,
    });
  });
});

describe("transitions", () => {
  it("resumes only a paused run", () => {
    const run = start();
    expect(resumeRun(run, "t")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/already running/),
    });
    run.status = "passed";
    expect(resumeRun(run, "t")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not waiting/),
    });
  });

  it("retries only a failed run", () => {
    const run = start();
    expect(retryRun(run, "t")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/already running/),
    });
    run.status = "passed";
    expect(retryRun(run, "t")).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Only a failed run/),
    });
  });

  it("reads a run nothing can still be advancing as failed, so it can be retried", () => {
    const run = start();
    beginAdvance(run, 0, 1_000);
    // Within the longest wait the advance could still be in: still running.
    expect(settleStaleRun(run, 1_000)).toBe(run);

    // Stored by beginAdvance and never again: the first call never went
    // out, so nothing is counted and no key is claimed.
    const stale = settleStaleRun(run, 10 * 60_000);
    expect(stale).toMatchObject({
      status: "failed",
      firstFailure: {
        index: 0,
        stepName: "Create order",
        check: "PayPal Emulator",
      },
    });
    expect(stale.firstFailure?.observed).toMatch(/had not gone out yet/);
    expect(stale.steps[0]).toMatchObject({ status: "failed", attempts: 0 });
    expect(stale.staleAfter).toBeUndefined();
    expect(retryRun(stale, "t")).toMatchObject({ ok: true });

    // A run that is not running is never settled, whatever the clock says.
    const paused = { ...start(), status: "paused" as const };
    expect(settleStaleRun(paused, Number.MAX_SAFE_INTEGER)).toBe(paused);
  });

  it("stores the key before the call goes out, so a stop mid-call retries under it", async () => {
    const run = start();
    beginAdvance(run, 0, 1_000);
    const stopped = fake({
      answer: () => {
        throw new Error("PayPal Emulator stopped");
      },
    });
    await expect(advanceRun(run, stopped.ports)).rejects.toThrow();

    // What a restarted PayPal Emulator reads: the step in flight and its key.
    const left = stopped.saved.at(-1);
    if (!left) throw new Error("nothing was stored");
    expect(left).toMatchObject({ nextStep: 0, requestIds: { "0": "key-1" } });
    const stale = settleStaleRun(left, 10 * 60_000);
    expect(stale.steps[0]).toMatchObject({ attempts: 1, requestId: "key-1" });
    expect(stale.firstFailure).toMatchObject({
      index: 0,
      check: "PayPal Emulator",
      requestId: "key-1",
      observed: expect.stringMatching(/resends this step's PayPal-Request-Id/),
    });

    const retried = retryRun(stale, "t");
    if (!retried.ok) throw new Error(retried.error);
    const { ports, sent } = fake();
    await advanceRun(retried.run, ports);
    expect(sent[0]?.headers["PayPal-Request-Id"]).toBe("key-1");
  });

  it("keeps an author-set key through a stop mid-call, so the retry is a replay", async () => {
    // The step sets PayPal-Request-Id itself, so nothing is minted: the key
    // lives only on the record saved before the call went out.
    const definition = oneStep({
      headers: { "PayPal-Request-Id": "author-key" },
      assert: [{ kind: "status", equals: 201 }],
    });
    const run = start(definition);
    beginAdvance(run, 0, 1_000);
    const stopped = fake({
      answer: () => {
        throw new Error("PayPal Emulator stopped");
      },
    });
    await expect(advanceRun(run, stopped.ports)).rejects.toThrow();

    const left = stopped.saved.at(-1);
    if (!left) throw new Error("nothing was stored");
    expect(left.requestIds).toEqual({});
    const stale = settleStaleRun(left, 10 * 60_000);
    expect(stale.steps[0]).toMatchObject({ requestId: "author-key" });
    expect(stale.firstFailure).toMatchObject({
      check: "PayPal Emulator",
      requestId: "author-key",
      observed: expect.stringMatching(
        /PayPal-Request-Id this step's definition sets/,
      ),
    });

    // The first call did arrive, so PayPal answers the resent key with 200.
    const retried = retryRun(stale, "t");
    if (!retried.ok) throw new Error(retried.error);
    const { ports, sent } = fake({ answer: () => json(200, {}) });
    const done = await advanceRun(retried.run, ports);
    expect(sent[0]?.headers["PayPal-Request-Id"]).toBe("author-key");
    expect(done.status).toBe("passed");
    expect(done.steps[0]?.assertions[0]).toMatchObject({
      passed: true,
      observed: expect.stringMatching(/^200 \(a replay/),
    });
  });

  it("names the step in flight, not the first step of the advance", async () => {
    const { ports } = fake();
    const run = await advanceRun(start(), ports);
    const resumed = resumeRun(run, "t");
    if (!resumed.ok) throw new Error(resumed.error);
    beginAdvance(run, 0, 1_000);
    // The resume runs capture then refund in one advance; PayPal Emulator stops
    // while the refund is out.
    const stopped = fake({
      answer: (request) => {
        if (request.path.endsWith("/refund"))
          throw new Error("PayPal Emulator stopped");
        return checkoutTarget(request);
      },
    });
    await expect(advanceRun(run, stopped.ports)).rejects.toThrow();

    const left = stopped.saved.at(-1);
    if (!left) throw new Error("nothing was stored");
    const stale = settleStaleRun(left, 10 * 60_000);
    expect(stale.steps[2]).toMatchObject({ status: "passed" });
    expect(stale.firstFailure).toMatchObject({
      index: 3,
      check: "PayPal Emulator",
      requestId: left.requestIds["3"],
    });
    expect(left.requestIds["3"]).toBeDefined();
  });

  it("settles a stop between steps by what was stored", () => {
    // After the last step's outcome, before the run's own: every step ran.
    const done = start();
    beginAdvance(done, 0, 1_000);
    done.nextStep = done.definition.steps.length;
    expect(settleStaleRun(done, 10 * 60_000)).toMatchObject({
      status: "passed",
      finishedAt: done.staleAfter,
    });

    // Before the run paused for its buyer: a retry pauses it there again.
    const approval = start();
    approval.nextStep = 1;
    beginAdvance(approval, 0, 1_000);
    const stale = settleStaleRun(approval, 10 * 60_000);
    expect(stale.firstFailure).toMatchObject({
      index: 1,
      check: "PayPal Emulator",
    });
    expect(stale.firstFailure?.observed).toMatch(/pauses it here again/);
  });

  it("waits out a step's webhook windows before calling its run stale", () => {
    const run = start();
    run.nextStep = 2; // the capture, which waits for its webhook
    run.requestIds["2"] = "key-2";
    beginAdvance(run, 0, 1_000);
    const capture = run.definition.steps[2];
    const window =
      capture?.kind === "request"
        ? capture.assert.reduce(
            (sum, a) => sum + (a.kind === "webhook" ? a.withinMs : 0),
            0,
          )
        : 0;
    expect(window).toBeGreaterThan(0);
    expect(settleStaleRun(run, 2_000 + window).status).toBe("running");

    const stale = settleStaleRun(run, 2_000 + window + 10 * 60_000);
    expect(stale.firstFailure).toMatchObject({
      index: 2,
      check: "PayPal Emulator",
    });
    // The key this step saved is resent, and the failure says so.
    expect(stale.firstFailure?.observed).toMatch(/resends this step's/);
  });
});

describe("strict cassette replay misses (#352)", () => {
  const miss = () =>
    json(
      599,
      { name: "PAYPAL_EMULATOR_CASSETTE_MISS" },
      {
        "x-paypal-emulator-cassette": "miss",
        "x-paypal-emulator-log-id": "req-5-m",
      },
    );

  it("fails a step whose call no recording answered, even with no status assertion", async () => {
    const { ports } = fake({ answer: miss });
    const run = await advanceRun(start(oneStep({ assert: [] })), ports);
    expect(run.status).toBe("failed");
    expect(run.firstFailure).toMatchObject({
      index: 0,
      check: "Cassette",
      expected: "a recorded answer",
    });
    expect(run.firstFailure?.observed).toMatch(
      /^No recording matches POST \/v2\/checkout\/orders/,
    );
    // The refusal is still on the record, so the run page shows what came back.
    expect(run.steps[0]?.response?.status).toBe(599);
    expect(run.steps[0]?.logId).toBe("req-5-m");
  });

  it("judges a 599 without the miss header by its assertions alone", async () => {
    const { ports } = fake({ answer: () => json(599, {}) });
    const run = await advanceRun(start(oneStep({ assert: [] })), ports);
    expect(run.status).toBe("passed");
  });
});

describe("headless runs (#352)", () => {
  it("refuses nothing in a workflow with no approval step", () => {
    expect(headlessRefusal(oneStep({}))).toBeNull();
  });

  it("names the one approval step a headless run cannot pass", () => {
    expect(headlessRefusal(checkoutExampleWorkflow())).toBe(
      "Step 2 (Buyer approves) waits for a buyer to approve in a browser, " +
        "so this workflow cannot run headlessly. Run it from the Workflows " +
        "page, where the run pauses for the approval.",
    );
  });

  it("names every approval step when there are several", () => {
    const approval = { kind: "approval", url: "{{run.id}}" } as const;
    const refusal = headlessRefusal(
      oneStep({}, [
        { ...approval, name: "First buyer" },
        { ...approval, name: "Second buyer" },
      ]),
    );
    expect(refusal).toMatch(
      /^Steps 2 \(First buyer\), 3 \(Second buyer\) wait for a buyer/,
    );
  });

  it("reports each step's outcome, assertions, duration and ids, and no payload", async () => {
    const { ports } = fake({
      answer: () =>
        json(
          201,
          { id: "ORD-1", status: "CREATED", payer: { email: "a@b.test" } },
          { "x-paypal-emulator-log-id": "req-1-a", "paypal-debug-id": "dbg-1" },
        ),
    });
    const run = await advanceRun(
      start(
        oneStep({
          path: "/v2/checkout/orders?debug=1",
          headers: { Prefer: "return=representation" },
          assert: [{ kind: "status", equals: 201 }],
        }),
      ),
      ports,
    );
    const result = headlessResult(run, "parity sentence");
    expect(result).toEqual({
      workflowId: "wf-000000000001",
      name: "One",
      runId: "wr-000000000001",
      target: "emulator",
      status: "passed",
      startedAt: "2026-09-30T12:00:00.000Z",
      durationMs: expect.any(Number),
      parity: "parity sentence",
      steps: [
        {
          number: 1,
          name: "Create order",
          kind: "request",
          status: "passed",
          method: "POST",
          path: "/v2/checkout/orders",
          httpStatus: 201,
          durationMs: 12,
          requestId: "key-1",
          logId: "req-1-a",
          debugId: "dbg-1",
          assertions: [
            {
              label: "HTTP status",
              passed: true,
              expected: "201",
              observed: "201",
            },
          ],
        },
      ],
    });
    // Neither body nor any header travels into a result.
    const text = JSON.stringify(result);
    expect(text).not.toContain("a@b.test");
    expect(text).not.toContain("CAPTURE");
    expect(text).not.toContain("return=representation");
  });

  it("reports a failed run with its first failure and the steps it never reached", async () => {
    const { ports } = fake({ answer: () => json(422, {}) });
    const run = await advanceRun(
      start(
        oneStep({ assert: [{ kind: "status", equals: 201 }] }, [
          {
            kind: "request",
            name: "Never sent",
            method: "GET",
            path: "/v1/catalogs/products",
            headers: {},
            extract: [],
            assert: [],
            continueOnFailure: false,
          },
        ]),
      ),
      ports,
    );
    const result = headlessResult(run, "");
    expect(result.status).toBe("failed");
    expect(result.firstFailure).toMatchObject({
      index: 0,
      check: "HTTP status",
      expected: "201",
      observed: "422",
    });
    expect(result.steps[1]).toEqual({
      number: 2,
      name: "Never sent",
      kind: "request",
      status: "not-run",
      assertions: [],
    });
  });

  it("keeps free text at the bound whole and cuts text one past it", async () => {
    // `observed` is the JSON string, so two quote marks around the value.
    const atBound = "x".repeat(MAX_HEADLESS_TEXT - 2);
    const pastBound = "y".repeat(MAX_HEADLESS_TEXT - 1);
    const { ports } = fake({
      answer: () => json(200, { a: atBound, b: pastBound }),
    });
    const run = await advanceRun(
      start(
        oneStep({
          assert: [
            { kind: "field", pointer: "/a", equals: "z" },
            { kind: "field", pointer: "/b", equals: "z" },
          ],
        }),
      ),
      ports,
    );
    const result = headlessResult(run, "");
    const [a, b] = result.steps[0]?.assertions ?? [];
    expect(a?.observed).toBe(JSON.stringify(atBound));
    expect(b?.observed).toBe(
      `${JSON.stringify(pastBound).slice(0, MAX_HEADLESS_TEXT)}… [truncated]`,
    );
    expect(result.firstFailure?.observed).toBe(JSON.stringify(atBound));
  });

  it("never reports a paused run as passed", async () => {
    const { ports } = fake();
    const run = await advanceRun(start(), ports);
    expect(run.status).toBe("paused");
    expect(headlessResult(run, "").status).toBe("failed");
  });

  const listStep: WorkflowStep = {
    kind: "request",
    name: "List products",
    method: "GET",
    path: "/v1/catalogs/products",
    headers: {},
    extract: [],
    assert: [],
    continueOnFailure: false,
  };

  /** What advanceAndSave (app/actions/workflow.ts) records when the runner throws. */
  function stoppedByPayPalEmulator(run: WorkflowRun, index: number): void {
    run.status = "failed";
    run.firstFailure = {
      index,
      stepName: run.steps[index]?.name ?? `Step ${index + 1}`,
      check: "PayPal Emulator",
      observed: "PayPal Emulator could not save the run.",
    };
  }

  it("reports the step a run PayPal Emulator stopped was on as failed, with the check and what was observed", async () => {
    const { ports } = fake({
      answer: (request) => {
        if (request.path !== "/v2/checkout/orders") {
          throw new Error("the store went away");
        }
        return json(201, { id: "ORD-1" });
      },
    });
    const run = start(oneStep({}, [listStep]));
    await expect(advanceRun(run, ports)).rejects.toThrow("the store went away");
    stoppedByPayPalEmulator(run, run.nextStep);
    // The stored record of the step in flight is still not run.
    expect(run.steps[1]?.status).toBe("not-run");

    const result = headlessResult(run, "");
    expect(result.status).toBe("failed");
    expect(result.steps.map((step) => step.status)).toEqual([
      "passed",
      "failed",
    ]);
    expect(result.steps[1]?.error).toBe(
      "PayPal Emulator: PayPal Emulator could not save the run.",
    );
  });

  it("marks nothing for a failure past the last step, or when a step already failed", async () => {
    const passed = await advanceRun(start(oneStep({})), fake().ports);
    expect(passed.status).toBe("passed");
    stoppedByPayPalEmulator(passed, 1);
    expect(headlessResult(passed, "").steps.map((step) => step.status)).toEqual(
      ["passed"],
    );

    const { ports } = fake({ answer: () => json(422, {}) });
    const failed = await advanceRun(
      start(oneStep({ assert: [{ kind: "status", equals: 201 }] }, [listStep])),
      ports,
    );
    const result = headlessResult(failed, "");
    expect(result.steps.map((step) => step.status)).toEqual([
      "failed",
      "not-run",
    ]);
    expect(result.steps[0]?.error).toBeUndefined();
  });
});
