/**
 * What both send paths answer when the MINT gets no response and the origin
 * that did not answer is PayPal's rather than PayPal Emulator's own (#414).
 *
 * The offline half of that decision is pinned beside each action
 * (tests/unit/replay-action.test.ts, tests/unit/explorer-action.test.ts).
 * This file exists because the mode is a property of the whole file:
 * `tempDataDir` pins it once, before the modules under test load, so a
 * sandbox assertion cannot live in an offline file.
 *
 * The claim is that the next step is PayPal's reachability and NOT the dev
 * server. Offline the mint dials `http://127.0.0.1:2999/api/mock`
 * (lib/env.ts:88-90), which this same dev server serves, so "start it again"
 * is the answer; against sandbox the developer's dev server is plainly
 * running and that advice would send them after the wrong thing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import type * as ExplorerActions from "@/app/actions/explorer";
import type * as RequestActions from "@/app/actions/requests";
import { clearPayPalToken } from "@/lib/paypal-api";
import { tempDataDir } from "../support/temp-data-dir";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

// The loopback host the actions read out of `headers()`, and the one
// `assertLocalRequest` accepts. It is PayPal Emulator's own origin, deliberately
// unrelated to the PayPal host the mint dials in this mode.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

/** The host `getApiBase()` resolves to in sandbox mode (lib/env.ts:146). */
const PAYPAL_HOST = "api-m.sandbox.paypal.com";

tempDataDir("mint-unreachable-sandbox", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

let requests: typeof RequestActions;
let explorer: typeof ExplorerActions;
let fetchMock: Mock;

beforeEach(async () => {
  // The token cache lives on `globalThis` for the whole worker
  // (lib/paypal-api.ts:170), so without this the second test would run on
  // the first one's token and never reach the mint at all.
  clearPayPalToken();
  fetchMock = vi.fn(async () => {
    // What undici raises when the host cannot be reached at all.
    throw new TypeError("fetch failed");
  });
  vi.stubGlobal("fetch", fetchMock);
  // Imported after the mode and the fetch stub are in place, which is the
  // convention every action test in this directory follows.
  requests = await import("@/app/actions/requests");
  explorer = await import("@/app/actions/explorer");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a mint that PayPal does not answer", () => {
  // Each network mint failure walks paypalRequest's real retry backoff, so
  // fake timers keep both tests off ~900ms of real sleep. The dropped cause
  // is silenced and asserted (the log keeps the detail).
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("tells the replay's reader to check the connection to PayPal", async () => {
    const pending = requests.replayRecordedRequest({
      method: "GET",
      path: "/v2/checkout/orders/ORD-1",
      headerLines: "",
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result).toEqual({
      success: false,
      error:
        "PayPal Emulator could not mint a token for the replay: PayPal did not " +
        `answer on ${PAYPAL_HOST}. Check this machine's connection to ` +
        "PayPal, then send again.",
    });
    expect(console.error).toHaveBeenCalled();
  });

  it("tells the Explorer's reader the same, and never to restart a dev server", async () => {
    const pending = explorer.sendExplorerRequest({
      operationId: "GET /v2/checkout/orders/{id}",
      pathParams: { id: "ORD-1" },
      queryParams: {},
      headers: {},
    });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.error).toBe(
      "PayPal Emulator could not mint a token for the request: PayPal did not " +
        `answer on ${PAYPAL_HOST}. Check this machine's connection to ` +
        "PayPal, then send again.",
    );
    expect(result.error).not.toContain("dev server");
  });
});
