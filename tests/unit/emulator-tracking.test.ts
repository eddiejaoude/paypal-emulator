/**
 * Orders v2 shipment tracking, and what it does to seller protection.
 *
 * PayPal's Seller Protection covers an Item Not Received claim only when the
 * merchant can show proof of shipment or delivery, so adding a tracker is
 * not decoration: it is what moves the capture's `seller_protection` from
 * PARTIALLY_ELIGIBLE to ELIGIBLE. That, the tracker's documented shape and
 * links, PayPal's capture_id + tracking_number idempotency, and the PATCH
 * that cancels a tracker are pinned here.
 *
 * Real SQLite in a temp dir, driven through handleEmulatorRequest.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as SyncStoreModule from "@/lib/sync-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import type { Order } from "@/types";
import { at } from "../support/at";

tempDataDir("tracking", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});
let handlers: typeof HandlersModule;
let store: typeof SyncStoreModule;
let token: string;

beforeAll(async () => {
  handlers = await import("@/lib/emulator/handlers");
  store = await import("@/lib/sync-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  token = issueToken().accessToken;
});

function call(
  method: string,
  segments: string[],
  payload: Record<string, unknown> | unknown[] = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    method,
    segments,
    payload as Record<string, unknown>,
    new URLSearchParams(),
    { headers: new Headers({ authorization: `Bearer ${token}` }) },
  );
}

function body(res: EmulatorResponse): Record<string, unknown> {
  return (res.body ?? {}) as Record<string, unknown>;
}

/** The purchase unit of an order-shaped response. */
function unit(res: EmulatorResponse): Record<string, unknown> {
  const units = body(res).purchase_units;
  return Array.isArray(units) && units[0] && typeof units[0] === "object"
    ? (units[0] as Record<string, unknown>)
    : {};
}

function trackers(res: EmulatorResponse): Array<Record<string, unknown>> {
  const shipping = unit(res).shipping;
  if (!shipping || typeof shipping !== "object") return [];
  const list = (shipping as Record<string, unknown>).trackers;
  return Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [];
}

function capture(res: EmulatorResponse): Record<string, unknown> {
  const payments = unit(res).payments;
  if (!payments || typeof payments !== "object") return {};
  const captures = (payments as Record<string, unknown>).captures;
  return Array.isArray(captures) &&
    captures[0] &&
    typeof captures[0] === "object"
    ? (captures[0] as Record<string, unknown>)
    : {};
}

async function capturedOrder(id: string): Promise<Order> {
  const order: Order = {
    kind: "order",
    id,
    status: "COMPLETED",
    amount: 100,
    currency: "USD",
    customer: "buyer@example.com",
    createdAt: "2026-05-01T09:00:00.000Z",
    intent: "CAPTURE",
  };
  await store.insertPayment(order, "emulator");
  return order;
}

describe("POST /v2/checkout/orders/{id}/track", () => {
  it("adds a tracker, earns Item Not Received protection, and is idempotent", async () => {
    const order = await capturedOrder("ORD-TRK001");

    // Before shipping: partial protection only — nothing proves delivery.
    const before = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(capture(before).seller_protection).toEqual({
      status: "PARTIALLY_ELIGIBLE",
      dispute_categories: ["UNAUTHORIZED_TRANSACTION"],
    });

    const res = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK001",
        tracking_number: "443844607820",
        carrier: "FEDEX",
        notify_payer: false,
        items: [{ name: "T-Shirt", sku: "sku02", quantity: "1" }],
      },
    );
    expect(res.status).toBe(201);

    // PayPal answers with the order, trackers under the unit's shipping.
    const tracker = at(trackers(res), 0);
    expect(tracker.id).toBe("CAP-TRK001-443844607820");
    expect(tracker.status).toBe("SHIPPED");
    expect(tracker.items).toEqual([
      { name: "T-Shirt", sku: "sku02", quantity: "1" },
    ]);
    expect(tracker.links).toEqual([
      {
        href: `http://localhost:2999/api/mock/v2/checkout/orders/${order.id}`,
        rel: "up",
        method: "GET",
      },
      {
        href: `http://localhost:2999/api/mock/v2/checkout/orders/${order.id}/trackers/CAP-TRK001-443844607820`,
        rel: "edit",
        method: "PATCH",
      },
    ]);
    // The shipment is proven, so the capture is fully protected now.
    expect(capture(res).seller_protection).toEqual({
      status: "ELIGIBLE",
      dispute_categories: ["ITEM_NOT_RECEIVED", "UNAUTHORIZED_TRANSACTION"],
    });

    // A re-post of the same capture + tracking number is the same tracker,
    // and answers 200 rather than 201 — PayPal's own idempotency rule.
    const again = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK001",
        tracking_number: "443844607820",
        carrier: "FEDEX",
      },
    );
    expect(again.status).toBe(200);
    expect(trackers(again)).toHaveLength(1);

    // A different tracking number is a second shipment.
    const second = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK001",
        tracking_number: "999000111",
        carrier: "OTHER",
        carrier_name_other: "Village Post",
      },
    );
    expect(second.status).toBe(201);
    expect(trackers(second)).toHaveLength(2);

    // And a later order read reports both, plus the upgraded protection.
    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(trackers(after)).toHaveLength(2);
    expect(capture(after).seller_protection).toMatchObject({
      status: "ELIGIBLE",
    });
    // The capture read on its own agrees — one derivation, three responses.
    const captureRead = await call("GET", [
      "v2",
      "payments",
      "captures",
      "CAP-TRK001",
    ]);
    expect(body(captureRead).seller_protection).toMatchObject({
      status: "ELIGIBLE",
    });
  });

  it("refuses a request missing what PayPal requires", async () => {
    const order = await capturedOrder("ORD-TRK002");
    const res = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {},
    );
    expect(res.status).toBe(400);
    expect(body(res).name).toBe("INVALID_REQUEST");
    // The vendored `order_tracker_request` answers all three (#227), in the
    // order the document composes them: `shipment_tracker` first, then the
    // request's own `capture_id`.
    expect(body(res).details).toMatchObject([
      { field: "/tracking_number", issue: "MISSING_REQUIRED_PARAMETER" },
      { field: "/carrier", issue: "MISSING_REQUIRED_PARAMETER" },
      { field: "/capture_id", issue: "MISSING_REQUIRED_PARAMETER" },
    ]);

    // OTHER without a name is the documented pair rule.
    const other = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK002",
        tracking_number: "1",
        carrier: "OTHER",
      },
    );
    expect(other.status).toBe(400);
    expect(body(other).details).toMatchObject([
      { field: "/carrier_name_other" },
    ]);

    // A carrier PayPal does not publish, which the vendored 1,413-value enum
    // is what refuses — this handler deliberately did not check the list
    // before #227.
    const unknownCarrier = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-TRK002",
        tracking_number: "1",
        carrier: "PAYPAL_EMULATOR_INVENTED_CARRIER",
      },
    );
    expect(unknownCarrier.status).toBe(400);
    expect(body(unknownCarrier).details).toMatchObject([
      { field: "/carrier", issue: "INVALID_PARAMETER_VALUE" },
    ]);
  });

  it("refuses a blank capture id and a blank tracking number", async () => {
    // One field at a time, because the two are refused by different layers
    // and a request that blanks both only ever shows the first.
    //
    // `capture_id` loses its `minLength: 1` along with the
    // `^[a-zA-Z0-9]*$` that would refuse `CAP-8F3K2P`, so nothing in the
    // slice sees a blank one. `tracking_number` keeps `minLength: 1` and its
    // pattern is the catch-all `^[\S\s]*$`, so `""` is the gate's and
    // `"   "` is not — PR #224's trap, in the one place a deleted
    // `required()` would have opened it.
    const order = await capturedOrder("ORD-TRK007");
    const track = (payload: Record<string, unknown>) =>
      call("POST", ["v2", "checkout", "orders", order.id, "track"], payload);
    const detailsOf = (res: EmulatorResponse) =>
      (body(res).details as Array<{ field: string; issue: string }>).map(
        (d) => [d.field, d.issue],
      );

    for (const blank of ["", "   "]) {
      const captureId = await track({
        capture_id: blank,
        tracking_number: "1Z999",
        carrier: "FEDEX",
      });
      expect(captureId.status, JSON.stringify(blank)).toBe(400);
      expect(detailsOf(captureId), JSON.stringify(blank)).toEqual([
        ["/capture_id", "MISSING_REQUIRED_PARAMETER"],
      ]);
    }

    const emptyNumber = await track({
      capture_id: "CAP-TRK007",
      tracking_number: "",
      carrier: "FEDEX",
    });
    expect(emptyNumber.status).toBe(400);
    expect(detailsOf(emptyNumber)).toEqual([
      ["/tracking_number", "INVALID_STRING_LENGTH"],
    ]);

    const spacesNumber = await track({
      capture_id: "CAP-TRK007",
      tracking_number: "   ",
      carrier: "FEDEX",
    });
    expect(spacesNumber.status).toBe(400);
    expect(detailsOf(spacesNumber)).toEqual([
      ["/tracking_number", "MISSING_REQUIRED_PARAMETER"],
    ]);

    // The control: the capture id the emulator itself mints is accepted,
    // dash and all, which is why the document's pattern is relaxed.
    const ok = await track({
      capture_id: "CAP-TRK007",
      tracking_number: "1Z999",
      carrier: "UPS",
    });
    expect(ok.status).toBe(201);
  });

  it("refuses a capture that is not this order's, and an uncaptured order", async () => {
    const order = await capturedOrder("ORD-TRK003");
    const wrongCapture = await call(
      "POST",
      ["v2", "checkout", "orders", order.id, "track"],
      {
        capture_id: "CAP-SOMEONE-ELSE",
        tracking_number: "1",
        carrier: "FEDEX",
      },
    );
    expect(wrongCapture.status).toBe(422);
    expect(body(wrongCapture).details).toMatchObject([
      { issue: "CAPTURE_NOT_FOUND" },
    ]);

    await store.insertPayment(
      {
        kind: "order",
        id: "ORD-TRK004",
        status: "APPROVED",
        amount: 5,
        currency: "USD",
        customer: "buyer@example.com",
        createdAt: "2026-05-01T09:00:00.000Z",
        intent: "CAPTURE",
      },
      "emulator",
    );
    const uncaptured = await call(
      "POST",
      ["v2", "checkout", "orders", "ORD-TRK004", "track"],
      { capture_id: "CAP-TRK004", tracking_number: "1", carrier: "FEDEX" },
    );
    expect(uncaptured.status).toBe(422);

    const missing = await call(
      "POST",
      ["v2", "checkout", "orders", "ORD-NOPE", "track"],
      { capture_id: "CAP-NOPE", tracking_number: "1", carrier: "FEDEX" },
    );
    expect(missing.status).toBe(404);
  });
});

describe("PATCH /v2/checkout/orders/{id}/trackers/{tracker_id}", () => {
  it("cancels a tracker, which takes the protection back with it", async () => {
    const order = await capturedOrder("ORD-TRK005");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK005",
      tracking_number: "555",
      carrier: "UPS",
    });

    const patch = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-TRK005-555"],
      [{ op: "replace", path: "/status", value: "CANCELLED" }],
    );
    // 204 No Content, as PayPal documents.
    expect(patch.status).toBe(204);
    expect(patch.body).toBeNull();

    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(after), 0).status).toBe("CANCELLED");
    // A cancelled shipment proves nothing, so Item Not Received cover goes.
    expect(capture(after).seller_protection).toMatchObject({
      status: "PARTIALLY_ELIGIBLE",
    });

    // And a cancelled tracker cannot be patched again.
    const again = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-TRK005-555"],
      [{ op: "replace", path: "/status", value: "CANCELLED" }],
    );
    expect(again.status).toBe(422);
    expect(body(again).details).toMatchObject([
      { issue: "CANNOT_PATCH_CANCELLED_TRACKER" },
    ]);

    // The cancelled tracker's 422 comes before the empty-array 400: sandbox
    // answered `[]` on a cancelled tracker CANNOT_PATCH_CANCELLED_TRACKER
    // on 2026-10-01 (#433), so a reorder of the two checks is a regression.
    const emptyAgain = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-TRK005-555"],
      [],
    );
    expect(emptyAgain.status).toBe(422);
    expect(body(emptyAgain).details).toMatchObject([
      { issue: "CANNOT_PATCH_CANCELLED_TRACKER" },
    ]);
  });

  it("drops a field tracker_item does not declare from patched items", async () => {
    // A patch `value` is free-form, so the handler narrows the items where
    // the create declares them, `order_tracker_request.items` (#378).
    const order = await capturedOrder("ORD-TRK020");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK020",
      tracking_number: "2020",
      carrier: "USPS",
    });
    const res = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-TRK020-2020"],
      [
        {
          op: "replace",
          path: "/items",
          value: [{ name: "Mug", quantity: "1", junk: "kept?" }],
        },
      ],
    );
    expect(res.status).toBe(204);
    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(after), 0).items).toEqual([
      { name: "Mug", quantity: "1" },
    ]);
  });

  it("replaces items and notify_payer, and refuses anything else", async () => {
    const order = await capturedOrder("ORD-TRK006");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK006",
      tracking_number: "777",
      carrier: "USPS",
    });
    const trackerPath = [
      "v2",
      "checkout",
      "orders",
      order.id,
      "trackers",
      "CAP-TRK006-777",
    ];

    const ok = await call("PATCH", trackerPath, [
      { op: "add", path: "/notify_payer", value: true },
      { op: "replace", path: "/items", value: [{ name: "Mug" }] },
    ]);
    expect(ok.status).toBe(204);
    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(after), 0).items).toEqual([{ name: "Mug" }]);

    // The three refusals measured credentialed on 2026-10-01 (#623), on a
    // captured card order carrying one tracker, each sent alone:
    //   /status to SHIPPED  sandbox 400 INVALID_REQUEST `/status`
    //                       INVALID_PARAMETER_VALUE, the emulator the same
    //   /carrier            sandbox 422 UNPROCESSABLE_ENTITY `path`
    //                       NOT_PATCHABLE, the emulator the same
    //   [{}]                sandbox 500 INTERNAL_SERVICE_ERROR, no details;
    //                       emulator 400 `/0/op` MISSING_REQUIRED_PARAMETER
    //                       from the vendored gate, a recorded difference
    const badStatus = await call("PATCH", trackerPath, [
      { op: "replace", path: "/status", value: "SHIPPED" },
    ]);
    expect(badStatus.status).toBe(400);
    expect(body(badStatus).name).toBe("INVALID_REQUEST");
    expect(body(badStatus).details).toMatchObject([
      {
        field: "/status",
        issue: "INVALID_PARAMETER_VALUE",
        location: "body",
      },
    ]);

    const badPath = await call("PATCH", trackerPath, [
      { op: "replace", path: "/carrier", value: "DHL" },
    ]);
    expect(badPath.status).toBe(422);
    expect(body(badPath).name).toBe("UNPROCESSABLE_ENTITY");
    expect(body(badPath).details).toMatchObject([
      { field: "path", issue: "NOT_PATCHABLE", location: "body" },
    ]);

    const noOp = await call("PATCH", trackerPath, [{}]);
    expect(noOp.status).toBe(400);
    expect(body(noOp).name).toBe("INVALID_REQUEST");
    expect(body(noOp).details).toMatchObject([
      { field: "/0/op", issue: "MISSING_REQUIRED_PARAMETER" },
    ]);

    // None of the refusals touched the tracker.
    const unchanged = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(unchanged), 0)).toMatchObject({
      status: "SHIPPED",
      items: [{ name: "Mug" }],
    });

    // An empty array is refused on this route, at `/op`: the answer sandbox
    // gave on 2026-10-01 (#433), where the order patch takes the same `[]`
    // with a 204 (#418).
    const empty = await call("PATCH", trackerPath, []);
    expect(empty.status).toBe(400);
    expect(body(empty).name).toBe("INVALID_REQUEST");
    expect(body(empty).details).toMatchObject([
      { field: "/op", issue: "MISSING_REQUIRED_PARAMETER", location: "body" },
    ]);

    const unknown = await call(
      "PATCH",
      ["v2", "checkout", "orders", order.id, "trackers", "CAP-NOPE-1"],
      [{ op: "replace", path: "/status", value: "CANCELLED" }],
    );
    expect(unknown.status).toBe(404);
  });

  it("refuses a member with no path instead of answering 204 and changing nothing", async () => {
    // Measured credentialed on 2026-10-02 (#717), on captured card orders
    // each carrying one tracker. Sandbox answers a missing, empty, null and
    // blank `path` alike: 422 UNPROCESSABLE_ENTITY `path`
    // PATCH_PATH_REQUIRED, location body, and applies nothing, not even a
    // valid member sent beside it. Before the fix the emulator answered 204.
    const order = await capturedOrder("ORD-TRK021");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK021",
      tracking_number: "2121",
      carrier: "USPS",
      items: [{ name: "Mug" }],
    });
    const trackerPath = [
      "v2",
      "checkout",
      "orders",
      order.id,
      "trackers",
      "CAP-TRK021-2121",
    ];
    const pathRequired = {
      field: "path",
      issue: "PATCH_PATH_REQUIRED",
      location: "body",
    };

    for (const member of [
      { op: "replace", value: "CANCELLED" },
      { op: "replace", path: "", value: "CANCELLED" },
      { op: "replace", path: null, value: "CANCELLED" },
      { op: "replace", path: "   ", value: "CANCELLED" },
    ]) {
      const res = await call("PATCH", trackerPath, [member]);
      expect(res.status, JSON.stringify(member)).toBe(422);
      expect(body(res).name).toBe("UNPROCESSABLE_ENTITY");
      expect(body(res).details).toEqual([
        expect.objectContaining(pathRequired),
      ]);
    }

    // One refusal per member, in the order sent: a valid member beside the
    // pathless one is not applied, and an unpatchable path is reported
    // next to the missing one.
    const withValid = await call("PATCH", trackerPath, [
      { op: "replace", value: true },
      { op: "replace", path: "/items", value: [{ name: "Plate" }] },
    ]);
    expect(withValid.status).toBe(422);
    expect(body(withValid).details).toEqual([
      expect.objectContaining(pathRequired),
    ]);
    const both = await call("PATCH", trackerPath, [
      { op: "replace", path: "/carrier", value: "DHL" },
      { op: "replace", value: true },
    ]);
    expect(body(both).details).toEqual([
      expect.objectContaining({ field: "path", issue: "NOT_PATCHABLE" }),
      expect.objectContaining(pathRequired),
    ]);

    // Precedence, as sandbox orders it: the missing path is refused ahead
    // of a status other than CANCELLED in another member, and an
    // unsupported operation is refused ahead of the missing path.
    const withBadStatus = await call("PATCH", trackerPath, [
      { op: "replace", path: "/status", value: "SHIPPED" },
      { op: "replace", value: true },
    ]);
    expect(withBadStatus.status).toBe(422);
    expect(body(withBadStatus).details).toEqual([
      expect.objectContaining(pathRequired),
    ]);
    const badOp = await call("PATCH", trackerPath, [
      { op: "copy", value: true },
    ]);
    expect(badOp.status).toBe(400);
    expect(body(badOp).details).toMatchObject([{ field: "/0/op" }]);

    // Nothing was applied: still shipped, still the original items.
    const unchanged = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(unchanged), 0)).toMatchObject({
      status: "SHIPPED",
      items: [{ name: "Mug" }],
    });
  });

  it("echoes the refused path as value on NOT_PATCHABLE and on a blank path", async () => {
    // Measured at sandbox: `/carrier` answers NOT_PATCHABLE with
    // `value: "/carrier"` (credentialed contract run on 2026-10-02, #623),
    // and a blank path answers PATCH_PATH_REQUIRED with `value: "   "`
    // (hand probe for #717, three runs). #819 brings the emulator in line.
    const order = await capturedOrder("ORD-TRK819");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK819",
      tracking_number: "819",
      carrier: "USPS",
    });
    const trackerPath = [
      "v2",
      "checkout",
      "orders",
      order.id,
      "trackers",
      "CAP-TRK819-819",
    ];

    const res = await call("PATCH", trackerPath, [
      { op: "replace", path: "/carrier", value: "DHL" },
      { op: "replace", path: "   ", value: true },
    ]);
    expect(res.status).toBe(422);
    expect(body(res).details).toEqual([
      expect.objectContaining({
        field: "path",
        issue: "NOT_PATCHABLE",
        value: "/carrier",
      }),
      expect.objectContaining({
        field: "path",
        issue: "PATCH_PATH_REQUIRED",
        value: "   ",
      }),
    ]);
  });

  it("boundary, no value on an absent, empty, null or non-string path", async () => {
    // Sandbox carries no `value` for an absent, empty or null path (#717),
    // and answers `path: 42` with no details at all (#433), so there is no
    // measured echo for the emulator's NOT_PATCHABLE stand-in to copy.
    const order = await capturedOrder("ORD-TRK820");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK820",
      tracking_number: "820",
      carrier: "USPS",
    });
    const trackerPath = [
      "v2",
      "checkout",
      "orders",
      order.id,
      "trackers",
      "CAP-TRK820-820",
    ];

    for (const member of [
      { op: "replace", value: true },
      { op: "replace", path: "", value: true },
      { op: "replace", path: null, value: true },
      { op: "replace", path: 42, value: true },
    ]) {
      const res = await call("PATCH", trackerPath, [member]);
      expect(res.status, JSON.stringify(member)).toBe(422);
      const details = body(res).details as Array<Record<string, unknown>>;
      expect(details, JSON.stringify(member)).toHaveLength(1);
      expect(at(details, 0), JSON.stringify(member)).not.toHaveProperty(
        "value",
      );
    }
  });

  it("boundary, the three answers that moved with the Orders v2 handlerOwned entry", async () => {
    // These three moved in PR #436 as a consequence of
    // `handlerOwned: [["patch", "from"], ["patch", "path"]]` in
    // scripts/vendor-openapi.mjs, which strips keywords from the `patch`
    // COMPONENT that this route shares with the order patch, and
    // `MISMATCH_ISSUES.patch` in lib/emulator/openapi/schema.ts. Measured
    // credentialed on 2026-10-01 (#433), three runs on three captured
    // orders, against what this file pins:
    //   from: 42           sandbox 204, applied        emulator the same
    //   path: 42           sandbox 500 INTERNAL_SERVICE_ERROR, no details;
    //                      emulator 422 `path` NOT_PATCHABLE, the answer
    //                      sandbox gives an unpatchable string path (#623),
    //                      a recorded difference (a 500 tells a client to
    //                      retry a request that cannot succeed)
    //   ["not an object"]  sandbox 400 /0 MALFORMED_REQUEST_JSON, the
    //                      emulator the same
    const order = await capturedOrder("ORD-TRK009");
    await call("POST", ["v2", "checkout", "orders", order.id, "track"], {
      capture_id: "CAP-TRK009",
      tracking_number: "999",
      carrier: "USPS",
    });
    const trackerPath = [
      "v2",
      "checkout",
      "orders",
      order.id,
      "trackers",
      "CAP-TRK009-999",
    ];

    // A `from` the gate used to refuse: applied, as sandbox applies it,
    // because no handler on this route reads the field. The patch targets
    // `/items` rather than `/notify_payer` so the existing read-back
    // assertion can see the nested replacement directly.
    const wrongTypedFrom = await call("PATCH", trackerPath, [
      { op: "replace", path: "/items", value: [{ name: "Patched" }], from: 42 },
    ]);
    expect(wrongTypedFrom.status).toBe(204);
    const after = await call("GET", ["v2", "checkout", "orders", order.id]);
    expect(at(trackers(after), 0).items).toEqual([{ name: "Patched" }]);

    // A wrong-typed `path` reaches the handler, which refuses it as it
    // refuses any path outside the three. Sandbox answers 500; see above.
    const wrongTypedPath = await call("PATCH", trackerPath, [
      { op: "replace", path: 42, value: true },
    ]);
    expect(wrongTypedPath.status).toBe(422);
    expect(body(wrongTypedPath).details).toMatchObject([
      { field: "path", issue: "NOT_PATCHABLE", location: "body" },
    ]);

    // And the type-keyed name, which sandbox gives this route as well.
    const nonObject = await call("PATCH", trackerPath, ["not an object"]);
    expect(nonObject.status).toBe(400);
    expect(body(nonObject).details).toMatchObject([
      { field: "/0", issue: "MALFORMED_REQUEST_JSON" },
    ]);
  });
});
