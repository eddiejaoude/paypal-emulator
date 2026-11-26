/**
 * The object pages' Resource JSON pointed at PayPal's sandbox (#1223): the
 * page must never call PayPal to draw itself, so each read shows the newest
 * answer your app received for the same GET, recorded by the proxy, or an
 * empty state when none was recorded.
 *
 * `fetch` throws for the whole file, so any network call fails the test that
 * made it. Real SQLite in a temp dir with one stored credential profile,
 * which is what puts PayPal Emulator on the sandbox target.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as ApiLogStoreModule from "@/lib/api-log-store";
import type * as EnvModule from "@/lib/env";
import type * as ResourceJsonModule from "@/lib/resource-json";

tempDataDir("resource-json-sandbox", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});
delete process.env.PAYPAL_EMULATOR_PAYPAL_API_BASE;

let logs: typeof ApiLogStoreModule;
let env: typeof EnvModule;
let reads: typeof ResourceJsonModule;
const network = vi.fn(() => {
  throw new Error("an object page must not call the network");
});

beforeAll(async () => {
  // Deferred so PAYPAL_EMULATOR_DATA_DIR is set before any of these first
  // reads it, the pattern tests/support/temp-data-dir.ts documents.
  logs = await import("@/lib/api-log-store");
  env = await import("@/lib/env");
  reads = await import("@/lib/resource-json");
  vi.stubGlobal("fetch", network);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** One recorded GET, as the proxy stores it. */
function record(
  id: string,
  path: string,
  status: number,
  body: unknown,
  createdAt: string,
  origin?: "explorer",
) {
  return logs.addApiLog({
    id,
    method: "GET",
    path,
    status,
    durationMs: 10,
    target: "sandbox",
    requestHeaders: {},
    requestBody: "",
    responseBody: JSON.stringify(body),
    createdAt,
    ...(origin ? { origin } : {}),
  });
}

describe("on the sandbox target", () => {
  it("is not offline, so nothing below is the emulator's answer", async () => {
    expect(await env.isOffline()).toBe(false);
  });

  it("shows the empty state for every read with nothing recorded, and calls nothing", async () => {
    for (const read of Object.values(reads.RESOURCE_READS)) {
      expect(await reads.getResourceJson(read, "NOTHING-RECORDED")).toEqual({
        source: { kind: "none" },
        text: null,
      });
    }
    expect(network).not.toHaveBeenCalled();
  });

  it("shows the newest successful read your app made, never the Explorer's or a 404", async () => {
    const id = "ORD-SANDBOX-READ";
    const path = reads.RESOURCE_READS.order.path(id);
    await record(
      "req-order-old",
      path,
      200,
      { id, status: "CREATED" },
      "2026-05-01T10:00:00.000Z",
    );
    await record(
      "req-order-new",
      path,
      200,
      { id, status: "COMPLETED" },
      "2026-05-02T10:00:00.000Z",
    );
    await record(
      "req-order-explorer",
      path,
      200,
      { id, status: "VOIDED" },
      "2026-05-03T10:00:00.000Z",
      "explorer",
    );
    await record(
      "req-order-404",
      path,
      404,
      { name: "RESOURCE_NOT_FOUND" },
      "2026-05-04T10:00:00.000Z",
    );

    const json = await reads.getResourceJson(reads.RESOURCE_READS.order, id);
    expect(json.source).toEqual({
      kind: "recorded",
      logId: "req-order-new",
      recordedAt: "2026-05-02T10:00:00.000Z",
    });
    expect(JSON.parse(json.text ?? "null")).toEqual({
      id,
      status: "COMPLETED",
    });
    expect(network).not.toHaveBeenCalled();
  });

  it("reads a capture by its own GET, not by its order's", async () => {
    const id = "CAP-SANDBOX-READ";
    await record(
      "req-capture",
      reads.RESOURCE_READS.capture.path(id),
      200,
      { id, status: "COMPLETED" },
      "2026-05-05T10:00:00.000Z",
    );
    const capture = await reads.getResourceJson(
      reads.RESOURCE_READS.capture,
      id,
    );
    expect(capture.source).toMatchObject({ logId: "req-capture" });
    // The same id is no refund: an id is only unique within a kind.
    expect(
      await reads.getResourceJson(reads.RESOURCE_READS.refund, id),
    ).toEqual({ source: { kind: "none" }, text: null });
    expect(network).not.toHaveBeenCalled();
  });
});
