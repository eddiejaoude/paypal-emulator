/**
 * The recurring-error inbox (#355): which failed calls are one group, what a
 * group may say about itself, and that the Requests table filtered to a group
 * lists exactly the calls the group counted.
 *
 * The failures these cases are shaped against:
 *
 *   • the same failure on many orders read as many groups, because the order
 *     id sits in the path;
 *   • two different failures merged because they share an HTTP status, or
 *     because one came from the emulator and one from the sandbox;
 *   • an unrecognized body handed the status fallback's advice as though it
 *     were a diagnosis;
 *   • a credential carried from the stored row into what the inbox renders.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { ApiLogEntry } from "@/lib/api-log-store";
import {
  errorGroupHref,
  groupFailures,
  isErrorGroupId,
  REQUEST_SOURCE_LABELS,
  trendSummary,
  TREND_BUCKETS,
  type InboxCall,
} from "@/lib/error-groups";
import { PAYPAL_EMULATOR_ORIGINS } from "@/lib/proxy-headers";
import { MOCK_REQUEST_ID_PREFIX } from "@/lib/sample-ids";

tempDataDir("error-groups", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

const NOT_APPROVED = JSON.stringify({
  name: "UNPROCESSABLE_ENTITY",
  details: [
    {
      issue: "ORDER_NOT_APPROVED",
      description: "Payer has not yet approved the Order for payment.",
    },
  ],
  debug_id: "mock-debug",
});

const ALREADY_CAPTURED = JSON.stringify({
  name: "UNPROCESSABLE_ENTITY",
  details: [{ issue: "ORDER_ALREADY_CAPTURED" }],
});

let clock = 0;
function call(over: Partial<InboxCall> & { id: string }): InboxCall {
  clock += 1;
  return {
    method: "POST",
    path: "/v2/checkout/orders/ORDER-A/capture",
    status: 422,
    target: "emulator",
    createdAt: new Date(Date.UTC(2026, 8, 30, 10, 0, clock)).toISOString(),
    responseBody: NOT_APPROVED,
    resourceRefs: [],
    ...over,
  };
}

describe("grouping failed calls", () => {
  it("folds the same issue on the same endpoint into one group, across order ids and query strings", () => {
    const inbox = groupFailures([
      call({ id: "req-1", path: "/v2/checkout/orders/ORDER-A/capture" }),
      call({ id: "req-2", path: "/v2/checkout/orders/ORDER-B/capture" }),
      call({ id: "req-3", path: "/v2/checkout/orders/ORDER-C/capture?x=1" }),
    ]);

    expect(inbox.groups).toHaveLength(1);
    const [group] = inbox.groups;
    expect(group?.count).toBe(3);
    expect(group?.endpoint).toBe("/v2/checkout/orders/{id}/capture");
    expect(group?.identifiers).toEqual([
      "ORDER_NOT_APPROVED",
      "UNPROCESSABLE_ENTITY",
    ]);
    expect(group?.failureClass).toBe("validation");
    expect(group?.members.map((m) => m.id)).toEqual([
      "req-3",
      "req-2",
      "req-1",
    ]);
    expect(group?.explanations.map((e) => e.code)).toEqual([
      "ORDER_NOT_APPROVED",
    ]);
    expect(group?.message).toBe(
      "Payer has not yet approved the Order for payment.",
    );
  });

  it("keeps apart failures that share a status but not an issue, a target, a method, or a source", () => {
    const inbox = groupFailures([
      call({ id: "req-issue-a" }),
      call({ id: "req-issue-b", responseBody: ALREADY_CAPTURED }),
      call({ id: "req-sandbox", target: "sandbox" }),
      call({ id: "req-patch", method: "PATCH" }),
      call({ id: `${MOCK_REQUEST_ID_PREFIX}900` }),
    ]);

    expect(inbox.groups).toHaveLength(5);
    expect(inbox.groups.every((group) => group.count === 1)).toBe(true);
    expect(
      inbox.groups.find((g) => g.members[0]?.id === "req-sandbox")?.target,
    ).toBe("sandbox");
    expect(
      inbox.groups.find(
        (g) => g.members[0]?.id === `${MOCK_REQUEST_ID_PREFIX}900`,
      )?.source,
    ).toBe("sample");
  });

  it("never merges a failure PayPal Emulator sent itself with the same failure from the app", () => {
    // #1052: an Explorer send and the app's own call to the same endpoint
    // can fail identically, and "your traffic" would be false for one.
    const inbox = groupFailures([
      call({ id: "req-app" }),
      call({ id: "req-explorer", origin: "explorer" }),
      call({ id: "req-example", origin: "example-store" }),
      // A later build's sender read back by this one: still not the app.
      call({ id: "req-unlisted", origin: "unlisted" }),
    ]);

    expect(inbox.groups).toHaveLength(4);
    const sourceOf = (id: string) =>
      inbox.groups.find((g) => g.members[0]?.id === id)?.source;
    expect(sourceOf("req-app")).toBe("proxy");
    expect(sourceOf("req-explorer")).toBe("explorer");
    expect(sourceOf("req-example")).toBe("example-store");
    expect(sourceOf("req-unlisted")).toBe("unlisted");
    // The inbox renders REQUEST_SOURCE_LABELS[group.source], so every
    // sender it can be handed has to have a name there.
    for (const origin of [...PAYPAL_EMULATOR_ORIGINS, "unlisted"] as const) {
      expect(REQUEST_SOURCE_LABELS[origin], origin).toBeTruthy();
    }
  });

  it("gives an unrecognized error shape no advice, and names no identifier", () => {
    const inbox = groupFailures([
      call({
        id: "req-html",
        status: 400,
        responseBody: "<html>Bad gateway</html>",
      }),
      call({ id: "req-empty-json", status: 400, responseBody: "{}" }),
    ]);

    // Both are "no identifier, status 400": one unknown group, not two.
    expect(inbox.groups).toHaveLength(1);
    expect(inbox.groups[0]?.identifiers).toEqual([]);
    expect(inbox.groups[0]?.explanations).toEqual([]);
    expect(inbox.groups[0]?.failureClass).toBe("validation");
  });

  it("names an uncatalogued identifier without borrowing another's advice", () => {
    const inbox = groupFailures([
      call({
        id: "req-new-issue",
        responseBody: JSON.stringify({ details: [{ issue: "SOMETHING_NEW" }] }),
      }),
    ]);
    expect(inbox.groups[0]?.identifiers).toEqual(["SOMETHING_NEW"]);
    expect(inbox.groups[0]?.explanations).toEqual([]);
  });

  it.each([
    ["no response", 0, "", "network"],
    [
      "a PayPal Emulator refusal",
      413,
      JSON.stringify({
        name: "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
        message: "Too big",
      }),
      "paypal-emulator-refusal",
    ],
    [
      "a strict cassette miss",
      409,
      JSON.stringify({
        name: "PAYPAL_EMULATOR_CASSETTE_MISS",
        details: [{ issue: "CASSETTE_MISS" }],
      }),
      "paypal-emulator-refusal",
    ],
    ["a 401 with an empty body", 401, "", "authentication"],
    [
      "an OAuth invalid_client",
      400,
      JSON.stringify({ error: "invalid_client" }),
      "authentication",
    ],
    [
      "a 403 NOT_AUTHORIZED",
      403,
      JSON.stringify({ name: "NOT_AUTHORIZED" }),
      "authentication",
    ],
    [
      "a 429",
      429,
      JSON.stringify({ name: "RATE_LIMIT_REACHED" }),
      "rate-limit",
    ],
    [
      "a 503",
      503,
      JSON.stringify({ name: "INTERNAL_SERVICE_ERROR" }),
      "server",
    ],
    ["a 404", 404, JSON.stringify({ name: "RESOURCE_NOT_FOUND" }), "not-found"],
    ["a 409 with no identifier", 409, "", "other"],
  ])("classifies %s", (_label, status, responseBody, expected) => {
    const inbox = groupFailures([call({ id: "req-x", status, responseBody })]);
    expect(inbox.groups[0]?.failureClass).toBe(expected);
  });

  it("explains a call that got no response, and reads no identifier off its message", () => {
    const inbox = groupFailures([
      call({ id: "req-net", status: 0, responseBody: "fetch failed" }),
    ]);
    expect(inbox.groups[0]?.identifiers).toEqual([]);
    expect(inbox.groups[0]?.explanations.map((e) => e.code)).toEqual([
      "NO_RESPONSE",
    ]);
  });

  it("explains a 404 on a Payments v1 path as that API, in its own group, with its identifiers kept", () => {
    const unserved = JSON.stringify({
      name: "RESOURCE_NOT_FOUND",
      details: [{ issue: "INVALID_RESOURCE_ID" }],
    });
    const inbox = groupFailures([
      call({
        id: "req-v1-1",
        path: "/v1/payments/payment",
        status: 404,
        responseBody: unserved,
      }),
      call({
        id: "req-v1-2",
        path: "/v1/payments/payment",
        status: 404,
        responseBody: unserved,
      }),
      call({
        id: "req-stale",
        path: "/v2/checkout/orders/ORDER-GONE",
        method: "GET",
        status: 404,
        responseBody: unserved,
      }),
    ]);
    const v1 = inbox.groups.find((g) => g.endpoint === "/v1/payments/payment");
    expect(v1?.count).toBe(2);
    expect(v1?.failureClass).toBe("not-found");
    expect(v1?.identifiers).toEqual([
      "INVALID_RESOURCE_ID",
      "RESOURCE_NOT_FOUND",
    ]);
    expect(v1?.explanations.map((e) => e.code)).toEqual(["Payments v1"]);

    // Boundary: a stale Orders v2 id with the same body keeps the id's
    // explanation, and never shares the v1 group.
    const stale = inbox.groups.find((g) => g.endpoint !== v1?.endpoint);
    expect(stale?.explanations.map((e) => e.code)).toEqual([
      "INVALID_RESOURCE_ID",
      "RESOURCE_NOT_FOUND",
    ]);
  });

  it("boundary: a non-404 on a Payments v1 path is explained by its identifiers", () => {
    const inbox = groupFailures([
      call({ id: "req-v1-422", path: "/v1/payments/payment" }),
    ]);
    expect(inbox.groups[0]?.explanations.map((e) => e.code)).toEqual([
      "ORDER_NOT_APPROVED",
    ]);
  });

  it("explains a sale 404 as Payments v1 only where the emulator answered it", () => {
    const unserved = JSON.stringify({
      name: "RESOURCE_NOT_FOUND",
      details: [{ issue: "INVALID_RESOURCE_ID" }],
    });
    const sale = "/v1/payments/sale/8AB12345CD678901E";
    const inbox = groupFailures([
      call({
        id: "req-sale-emulator",
        method: "GET",
        path: sale,
        status: 404,
        responseBody: unserved,
        target: "emulator",
      }),
      call({
        id: "req-sale-sandbox",
        method: "GET",
        path: sale,
        status: 404,
        responseBody: unserved,
        target: "sandbox",
      }),
    ]);
    const explained = (target: string) =>
      inbox.groups
        .find((g) => g.target === target)
        ?.explanations.map((e) => e.code);
    expect(explained("emulator")).toEqual(["Payments v1"]);
    // Boundary: on the sandbox a sale 404 is a wrong id, which current
    // subscription code can hit, so the id's own explanation stands.
    expect(explained("sandbox")).toEqual([
      "INVALID_RESOURCE_ID",
      "RESOURCE_NOT_FOUND",
    ]);
  });

  it("counts successes into the endpoint's calls but never into a group", () => {
    const inbox = groupFailures([
      call({ id: "req-ok-1", status: 201, responseBody: "" }),
      call({
        id: "req-ok-2",
        path: "/v2/checkout/orders/ORDER-Z/capture",
        status: 201,
        responseBody: "",
      }),
      call({ id: "req-fail" }),
      // Another endpoint entirely: not in this group's denominator.
      call({
        id: "req-other",
        path: "/v2/checkout/orders",
        status: 201,
        responseBody: "",
      }),
    ]);

    expect(inbox.totalCalls).toBe(4);
    expect(inbox.failedCalls).toBe(1);
    expect(inbox.groups).toHaveLength(1);
    expect(inbox.groups[0]?.endpointCalls).toBe(3);
  });

  it("answers an empty window with no groups", () => {
    expect(groupFailures([])).toEqual({
      groups: [],
      failedCalls: 0,
      totalCalls: 0,
    });
  });

  it("ranks by count, and gives a group the same id whatever order its calls arrive in", () => {
    const calls = [
      call({ id: "req-once", responseBody: ALREADY_CAPTURED }),
      call({ id: "req-twice-1" }),
      call({ id: "req-twice-2" }),
    ];
    const forward = groupFailures(calls);
    const backward = groupFailures([...calls].reverse());

    expect(forward.groups.map((g) => g.count)).toEqual([2, 1]);
    expect(forward.groups.map((g) => g.id)).toEqual(
      backward.groups.map((g) => g.id),
    );
    const id = forward.groups[0]?.id ?? "";
    expect(isErrorGroupId(id)).toBe(true);
    expect(errorGroupHref(id)).toBe(`/dashboard/requests?errorGroup=${id}`);
  });

  it("puts each occurrence in its slice of the window, and reads the trend off the halves", () => {
    const start = Date.UTC(2026, 8, 30, 0, 0, 0);
    const at = (minutes: number) =>
      new Date(start + minutes * 60_000).toISOString();
    const inbox = groupFailures([
      // The window's two edges, both successes, so they bound it and count
      // for nothing in the group.
      call({
        id: "req-first",
        status: 200,
        responseBody: "",
        createdAt: at(0),
      }),
      call({
        id: "req-last",
        status: 200,
        responseBody: "",
        createdAt: at(120),
      }),
      call({ id: "req-early", createdAt: at(1) }),
      call({ id: "req-late-1", createdAt: at(118) }),
      call({ id: "req-late-2", createdAt: at(120) }),
    ]);
    const trend = inbox.groups[0]?.trend ?? [];

    expect(trend).toHaveLength(TREND_BUCKETS);
    expect(trend[0]).toBe(1);
    expect(trend[TREND_BUCKETS - 1]).toBe(2);
    expect(trendSummary(trend)).toEqual({
      older: 1,
      newer: 2,
      direction: "rising",
    });
  });

  it("calls a group with nothing in the older half new, not rising", () => {
    const oneOff = Array.from({ length: TREND_BUCKETS }, (_, index) =>
      index === TREND_BUCKETS - 1 ? 1 : 0,
    );
    expect(trendSummary(oneOff)).toEqual({
      older: 0,
      newer: 1,
      direction: "new",
    });
  });
});

// The store is reached through `await import`, as every database test here
// does: the throwaway data dir has to be in place before the module graph
// gets anywhere near lib/db (tests/support/temp-data-dir.ts).
describe("the inbox and the Requests table filtered to a group", () => {
  beforeEach(async () => {
    const { getDb } = await import("@/lib/db");
    const db = await getDb();
    await db.batch(
      [`DELETE FROM api_log_resources`, `DELETE FROM api_logs`],
      "write",
    );
  });

  function recorded(over: Partial<ApiLogEntry> & { id: string }): ApiLogEntry {
    clock += 1;
    return {
      method: "POST",
      path: "/v2/checkout/orders/ORDER-A/capture",
      status: 422,
      durationMs: 3,
      target: "emulator",
      requestHeaders: { authorization: "Bearer ••••••••" },
      requestBody: "{}",
      responseBody: NOT_APPROVED,
      createdAt: new Date(Date.UTC(2026, 8, 30, 11, 0, clock)).toISOString(),
      ...over,
    };
  }

  it("pages exactly the calls a group counted, newest first, and nothing for a handle that names no group", async () => {
    const { addApiLog, getApiLogPage, getErrorInbox } =
      await import("@/lib/api-log-store");
    for (const order of ["ORDER-A", "ORDER-B", "ORDER-C"]) {
      await addApiLog(
        recorded({
          id: `req-${order}`,
          path: `/v2/checkout/orders/${order}/capture`,
          // The newest call also names ORDER-A, as a capture this time. An id
          // string is only unique within a kind, so the group must keep both
          // links rather than the first kind it saw (#384).
          ...(order === "ORDER-C"
            ? {
                responseBody: JSON.stringify({
                  ...JSON.parse(NOT_APPROVED),
                  supplementary_data: {
                    related_ids: { capture_id: "ORDER-A" },
                  },
                }),
              }
            : {}),
        }),
      );
    }
    await addApiLog(
      recorded({ id: "req-ok", status: 201, responseBody: "{}" }),
    );
    await addApiLog(
      recorded({ id: "req-other", responseBody: ALREADY_CAPTURED }),
    );

    const inbox = await getErrorInbox();
    const group = inbox.groups.find((g) => g.count === 3);
    expect(group).toBeDefined();
    expect(group?.resources.map((ref) => `${ref.kind} ${ref.id}`)).toEqual([
      "order ORDER-C",
      "capture ORDER-A",
      "order ORDER-B",
      "order ORDER-A",
    ]);

    const filter = { errorGroup: group?.id ?? "" };
    const first = await getApiLogPage(filter, { limit: 2, offset: 0 });
    const second = await getApiLogPage(filter, { limit: 2, offset: 2 });
    expect(first.total).toBe(3);
    expect(first.logs.map((log) => log.id)).toEqual([
      "req-ORDER-C",
      "req-ORDER-B",
    ]);
    expect(second.logs.map((log) => log.id)).toEqual(["req-ORDER-A"]);

    // The group composes with every other filter (#354), ANDed like any key.
    const narrowed = await getApiLogPage(
      { ...filter, q: "ORDER-B" },
      { limit: 20, offset: 0 },
    );
    expect(narrowed.total).toBe(1);
    expect(narrowed.logs.map((log) => log.id)).toEqual(["req-ORDER-B"]);

    const gone = await getApiLogPage(
      { errorGroup: "0000000000000000" },
      { limit: 20, offset: 0 },
    );
    expect(gone).toEqual({ logs: [], total: 0 });
  });

  it("carries no request header or request body into the inbox", async () => {
    const { addApiLog, getErrorInbox } = await import("@/lib/api-log-store");
    await addApiLog(
      recorded({
        id: "req-secret",
        requestHeaders: { "x-canary": "HEADER-CANARY-7731" },
        requestBody: JSON.stringify({ note: "BODY-CANARY-7731" }),
      }),
    );

    const rendered = JSON.stringify(await getErrorInbox());
    expect(rendered).toContain("ORDER_NOT_APPROVED");
    expect(rendered).not.toContain("HEADER-CANARY-7731");
    expect(rendered).not.toContain("BODY-CANARY-7731");
  });
});
