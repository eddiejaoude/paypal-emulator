/**
 * PayPal Emulator's v6 SDK shim when PayPal Emulator's API target is PayPal's sandbox (#620).
 *
 * The app's orders are PayPal's then, and PayPal Emulator's approve page cannot
 * approve them, so a shim that went on offering a button would send the
 * buyer to a page that refuses. The script still loads, so the page gets an
 * answer instead of a dead `<script>`, and `createInstance` rejects with the
 * reason and the SDK to load instead. Its own file because the mode is the
 * data dir's, and that is one per file.
 *
 * @route /api/sdk-shim/v6/[revision]/core
 * @route /api/sdk-shim/v6/[revision]/approval
 */
import { beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as CoreRoute from "@/app/api/sdk-shim/v6/[revision]/core/route";
import type * as ApprovalRoute from "@/app/api/sdk-shim/v6/[revision]/approval/route";

tempDataDir("sdk-shim-sandbox", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

let core: typeof CoreRoute;
let approval: typeof ApprovalRoute;

// Imported after tempDataDir has pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory, the pattern every store-touching unit file here follows.
beforeAll(async () => {
  core = await import("@/app/api/sdk-shim/v6/[revision]/core/route");
  approval = await import("@/app/api/sdk-shim/v6/[revision]/approval/route");
});

const ctx = { params: Promise.resolve({ revision: "1" }) };

describe("with PayPal Emulator pointed at PayPal's sandbox", () => {
  it("still serves the script, carrying the reason createInstance will reject with", async () => {
    const res = await core.GET(loopbackRequest("/api/sdk-shim/v6/1/core"), ctx);
    expect(res.status).toBe(200);
    const script = await res.text();
    expect(script).not.toContain('"unavailable":null');
    expect(script).toContain("https://www.sandbox.paypal.com/web-sdk/v6/core");
  });

  it("refuses to say anything was approved", async () => {
    const res = await approval.GET(
      loopbackRequest("/api/sdk-shim/v6/1/approval?token=ORD-ANY", "GET", {
        headers: { origin: "http://localhost:8080" },
      }),
      ctx,
    );
    expect(res.status).toBe(409);
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:8080",
    );
  });
});
