import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelCurrentSubscription,
  payOutstandingBalance,
  resumeBilling,
} from "../../src/app/actions";
import {
  approvalUrl,
  paypalApiBase,
  type Subscription,
} from "../../src/lib/paypal";
import { loadConfiguredPlan } from "../../src/lib/plan";
import { recordNewSubscription } from "../../src/lib/store";

let identity = 0;

function pending(approveUrl: string | null): Subscription {
  return {
    id: "I-TESTSUB0001",
    status: "APPROVAL_PENDING",
    planId: "P-OFFLINE-PRO_MONTHLY-USD",
    approveUrl,
    nextBillingTime: null,
    outstandingBalance: null,
    statusChangeNote: null,
  };
}

/** PayPal Emulator answering the token exchange, then `answer` for the call. */
function emulator(answer: Response) {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation((input) =>
      Promise.resolve(
        String(input).endsWith("/v1/oauth2/token")
          ? Response.json({ access_token: "token", expires_in: 3_600 })
          : answer,
      ),
    );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  identity += 1;
  vi.stubEnv("PAYPAL_API_BASE", "http://127.0.0.1:2999/api/paypal");
  vi.stubEnv("PAYPAL_CLIENT_ID", `client-${identity}`);
  vi.stubEnv("PAYPAL_PLAN_ID", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("approval link guard", () => {
  it.each([
    "http://localhost:2999/approve?token=I-TESTSUB0001",
    "http://127.0.0.1:2999/approve?token=I-TESTSUB0001",
    "https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1",
  ])("follows %s", (link) => {
    expect(approvalUrl(pending(link))).toEqual({ ok: true, value: link });
  });

  it.each([
    "http://localhost:3000/approve?token=I-TESTSUB0001",
    "https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-1",
    "http://attacker.example:2999/approve",
    "http://user:pass@localhost:2999/approve",
    "not a url",
  ])("refuses %s", (link) => {
    expect(approvalUrl(pending(link))).toMatchObject({
      ok: false,
      message:
        "PayPal Emulator returned an approval link outside PayPal Emulator and PayPal's sandbox, so this app did not follow it.",
    });
  });

  it("refuses a subscription with no approve link", () => {
    expect(approvalUrl(pending(null))).toMatchObject({ ok: false });
  });
});

describe("API base guard", () => {
  it.each([
    "https://api-m.sandbox.paypal.com",
    "https://127.0.0.1:2999/api/paypal",
    "http://paypal.example/api/paypal",
    "http://user:pass@127.0.0.1:2999/api/paypal",
    "127.0.0.1:2999",
  ])("refuses PAYPAL_API_BASE=%s", (value) => {
    vi.stubEnv("PAYPAL_API_BASE", value);
    expect(() => paypalApiBase()).toThrow(
      "PAYPAL_API_BASE must use HTTP and point to a loopback PayPal Emulator server",
    );
  });
});

describe("configured plan", () => {
  it("reads the catalog's pro-monthly plan by default", async () => {
    const fetchMock = emulator(
      Response.json({
        id: "P-OFFLINE-PRO_MONTHLY-USD",
        name: "Pro monthly",
        billing_cycles: [
          {
            tenure_type: "TRIAL",
            frequency: { interval_unit: "DAY", interval_count: 14 },
            pricing_scheme: {
              fixed_price: { currency_code: "USD", value: "0" },
            },
          },
          {
            tenure_type: "REGULAR",
            frequency: { interval_unit: "MONTH", interval_count: 1 },
            pricing_scheme: {
              fixed_price: { currency_code: "USD", value: "20.00" },
            },
          },
        ],
      }),
    );

    await expect(loadConfiguredPlan("request-1")).resolves.toEqual({
      ok: true,
      value: {
        id: "P-OFFLINE-PRO_MONTHLY-USD",
        name: "Pro monthly",
        price: { currencyCode: "USD", value: "20.00" },
        interval: { unit: "MONTH", count: 1 },
        trial: {
          interval: { unit: "DAY", count: 14 },
          price: { currencyCode: "USD", value: "0" },
        },
      },
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      "http://127.0.0.1:2999/api/paypal/v1/billing/plans/P-OFFLINE-PRO_MONTHLY-USD",
    );
  });

  it("directs to the Catalog page when the default plan does not exist", async () => {
    emulator(Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 }));

    await expect(loadConfiguredPlan("request-1")).resolves.toMatchObject({
      ok: false,
      status: 404,
      message:
        "PayPal Emulator has no plan P-OFFLINE-PRO_MONTHLY-USD. Open the Catalog page in PayPal Emulator and select Apply to offline emulator, which creates the plans in paypal.catalog.ts, then reload this page.",
    });
  });

  it("directs to PAYPAL_PLAN_ID when a configured plan does not exist", async () => {
    vi.stubEnv("PAYPAL_PLAN_ID", "P-UNKNOWN");
    emulator(Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 }));

    await expect(loadConfiguredPlan("request-1")).resolves.toMatchObject({
      ok: false,
      message:
        "PayPal Emulator has no plan P-UNKNOWN. Set PAYPAL_PLAN_ID in .env.local to a plan PayPal Emulator holds, or remove it to use the catalog's pro-monthly plan, then restart this app.",
    });
  });

  it("refuses a PAYPAL_PLAN_ID that is not a plan id without calling PayPal", async () => {
    vi.stubEnv("PAYPAL_PLAN_ID", "../v1/oauth2/token");
    const fetchMock = emulator(Response.json({}));

    await expect(loadConfiguredPlan("request-1")).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(
        /^PAYPAL_PLAN_ID is not a PayPal plan id\./,
      ),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("account actions", () => {
  let dataDir = "";

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "nextjs-subscriptions-"));
    vi.stubEnv("DEMO_DATA_DIR", dataDir);
    await recordNewSubscription({
      id: "I-TESTSUB0001",
      planId: "P-OFFLINE-PRO_MONTHLY-USD",
    });
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function form(subscriptionId: string): FormData {
    const data = new FormData();
    data.set("subscriptionId", subscriptionId);
    // A browser can add fields; the capture must ignore them.
    data.set("value", "999.00");
    return data;
  }

  const state = { error: null, requestId: "request-1" };
  const unprocessable = (issue: string) => () =>
    Response.json(
      { name: "UNPROCESSABLE_ENTITY", details: [{ issue }] },
      { status: 422 },
    );
  const subscription = (status: string, owed: string) => () =>
    Response.json({
      id: "I-TESTSUB0001",
      status,
      billing_info: {
        outstanding_balance: { currency_code: "USD", value: owed },
      },
    });

  /** PayPal Emulator answering by path suffix, the token exchange included. */
  function emulatorRoutes(routes: Record<string, () => Response>) {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/v1/oauth2/token")) {
        return Promise.resolve(
          Response.json({ access_token: "token", expires_in: 3_600 }),
        );
      }
      const match = Object.entries(routes).find(([suffix]) =>
        url.endsWith(suffix),
      );
      if (!match) throw new Error(`unexpected request to ${url}`);
      return Promise.resolve(match[1]());
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("captures PayPal's own balance, then reactivates the suspended subscription", async () => {
    const fetchMock = emulatorRoutes({
      "/I-TESTSUB0001": subscription("SUSPENDED", "20.00"),
      "/capture": () => new Response(null, { status: 202 }),
      "/activate": () => new Response(null, { status: 204 }),
    });

    await expect(
      payOutstandingBalance(state, form("I-TESTSUB0001")),
    ).rejects.toMatchObject({
      digest: expect.stringContaining("/account?notice=paid"),
    });

    const calls = fetchMock.mock.calls.slice(1).map(([url, init]) => ({
      url: String(url).replace("http://127.0.0.1:2999/api/paypal", ""),
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : null,
    }));
    expect(calls.map((call) => call.url)).toEqual([
      "/v1/billing/subscriptions/I-TESTSUB0001",
      "/v1/billing/subscriptions/I-TESTSUB0001/capture",
      "/v1/billing/subscriptions/I-TESTSUB0001/activate",
    ]);
    expect(calls[1]?.body).toEqual({
      note: "Collecting the outstanding balance",
      capture_type: "OUTSTANDING_BALANCE",
      amount: { currency_code: "USD", value: "20.00" },
    });
    expect(calls[2]?.body).toEqual({
      reason: "Outstanding balance paid from the account page",
    });
  });

  it("does not call capture when PayPal reports nothing owed", async () => {
    const fetchMock = emulatorRoutes({
      "/I-TESTSUB0001": subscription("ACTIVE", "0.00"),
    });

    const result = await payOutstandingBalance(state, form("I-TESTSUB0001"));

    expect(result.error).toMatch(
      /^Nothing is owed on this subscription, so PayPal had no balance to collect\./,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("says in its own words that nothing is owed when PayPal answers ZERO_OUTSTANDING_BALANCE", async () => {
    emulatorRoutes({
      "/I-TESTSUB0001": subscription("SUSPENDED", "20.00"),
      "/capture": unprocessable("ZERO_OUTSTANDING_BALANCE"),
    });

    const result = await payOutstandingBalance(state, form("I-TESTSUB0001"));

    expect(result).toEqual({
      error:
        "Nothing is owed on this subscription, so PayPal had no balance to collect. It may have been paid already. Check for updates to see its current state.",
      requestId: "request-1",
    });
  });

  it("shows PayPal's refusal to cancel a subscription that has already ended", async () => {
    emulatorRoutes({ "/cancel": unprocessable("SUBSCRIPTION_STATUS_INVALID") });

    const result = await cancelCurrentSubscription(
      state,
      form("I-TESTSUB0001"),
    );

    expect(result.error).toBe(
      "PayPal refused to cancel this subscription because it has already ended: it was canceled or it expired. Check for updates to see its current state.",
    );
  });

  it("resumes billing with activate alone, and redirects to the notice", async () => {
    const fetchMock = emulatorRoutes({
      "/activate": () => new Response(null, { status: 204 }),
    });

    await expect(
      resumeBilling(state, form("I-TESTSUB0001")),
    ).rejects.toMatchObject({
      digest: expect.stringContaining("/account?notice=resumed"),
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      "http://127.0.0.1:2999/api/paypal/v1/billing/subscriptions/I-TESTSUB0001/activate",
    );
  });

  it("sends a failed activate after a capture to Check for updates, then Resume billing", async () => {
    emulatorRoutes({
      "/I-TESTSUB0001": subscription("SUSPENDED", "20.00"),
      "/capture": () => new Response(null, { status: 202 }),
      "/activate": () =>
        Response.json({ name: "INTERNAL_SERVER_ERROR" }, { status: 500 }),
    });

    const result = await payOutstandingBalance(state, form("I-TESTSUB0001"));

    // The page that shows this was rendered with the balance still owed, so
    // Resume billing is not on it until the customer checks for updates.
    expect(result.error).toBe(
      "PayPal collected the balance but did not resume billing: PayPal Emulator could not complete the request. Try again, and open API Requests in PayPal Emulator if it keeps failing. Check for updates, then select Resume billing to try again.",
    );
  });

  it("refuses to act on a subscription this app did not create", async () => {
    const fetchMock = emulatorRoutes({});

    const result = await cancelCurrentSubscription(
      state,
      form("I-SOMEONEELSE"),
    );

    expect(result.error).toBe(
      "This form does not name a subscription this app created. Reload the account page and try again.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
