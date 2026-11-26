/**
 * The sync menu's "Mint a new token" action (#1024), end to end through the
 * Server Action: what it sends PayPal, what it records on API Requests, and
 * what it tells the developer.
 *
 * Two promises the issue makes are pinned here because only the action can
 * break them: the terminate call is recorded with the bearer token MASKED
 * (it travels in the request body, where the header masking never looks),
 * and it never runs while PayPal Emulator is on the local emulator.
 *
 * `fetch` is the seam, as in credential-test-verification.test.ts; the
 * token cache and the terminate logic are the real ones
 * (tests/unit/reporting-scope-refusal.test.ts owns their edges).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

tempDataDir("mint-new-token-action", {
  environment: "sandbox",
  credentials: true,
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The action refuses a non-local caller, which needs a request context.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred so the tempDataDir() call above runs first: a static import is
// hoisted above it (the same pattern as credential-test-verification).
const { mintNewToken } = await import("@/app/actions/credentials");
const { clearPayPalToken, getPayPalToken } = await import("@/lib/paypal-api");
const { getApiLogs } = await import("@/lib/api-log-store");
const { setDataSource } = await import("@/lib/state-store");
const { getApiBase } = await import("@/lib/env");
const { REPORTING_SCOPE } = await import("@/lib/token-exchange");
const { MINT_TOKEN_ACTION } = await import("@/lib/mode-copy");
const { getDb } = await import("@/lib/db");

const OLD_TOKEN = "A21AAJ-old-bearer-0001";
const NEW_TOKEN = "A21AAJ-new-bearer-0002";
const PAYMENTS_SCOPE = "https://uri.paypal.com/services/payments/payment";

/**
 * PayPal handing out OLD_TOKEN until it is ended, then NEW_TOKEN, carrying
 * the reporting scope when `scopedAfter` says the feature is on by then.
 */
async function stubPayPal(opts: {
  scopedAfter: boolean;
  terminate?: () => Response;
}): Promise<RecordedCall[]> {
  let ended = false;
  return recordFetch(
    (call) => {
      if (call.path === "/v1/oauth2/token") {
        return json(200, {
          access_token: ended ? NEW_TOKEN : OLD_TOKEN,
          expires_in: 32_400,
          scope:
            ended && opts.scopedAfter
              ? `${REPORTING_SCOPE} ${PAYMENTS_SCOPE}`
              : PAYMENTS_SCOPE,
        });
      }
      if (call.path === "/v1/oauth2/token/terminate") {
        const answer =
          opts.terminate?.() ?? new Response(null, { status: 200 });
        if (answer.ok) ended = true;
        return answer;
      }
      return json(404, {});
    },
    { base: await getApiBase() },
  );
}

beforeEach(async () => {
  await setDataSource("real");
  clearPayPalToken();
  // Each case counts the terminate rows it made, so none may carry over.
  const db = await getDb();
  await db.batch(
    ["DELETE FROM api_logs", "DELETE FROM api_log_resources"],
    "write",
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearPayPalToken();
});

describe("mintNewToken", () => {
  it("ends the old token, says the new one carries the scope, and serves it", async () => {
    const calls = await stubPayPal({ scopedAfter: true });
    expect(await getPayPalToken()).toBe(OLD_TOKEN);

    const result = await mintNewToken();

    expect(result).toMatchObject({ success: true, scopeGranted: true });
    expect(result.message).toContain("the new one carries the reporting scope");
    expect(result.message).not.toContain(OLD_TOKEN);
    const terminate = calls.find(
      (call) => call.path === "/v1/oauth2/token/terminate",
    );
    expect(terminate?.body).toBe(`token=${OLD_TOKEN}`);
    expect(await getPayPalToken()).toBe(NEW_TOKEN);
  });

  it("records the terminate call on API Requests with the bearer token masked", async () => {
    await stubPayPal({ scopedAfter: true });
    await getPayPalToken();

    await mintNewToken();

    const logs = await getApiLogs(50);
    // One click, one row: paypalRequest records it, as a dashboard action's
    // call, and the action writes no second row of its own (#1239).
    const terminates = logs.filter(
      (log) => log.path === "/v1/oauth2/token/terminate",
    );
    expect(terminates).toHaveLength(1);
    const recorded = terminates[0];
    expect(recorded?.method).toBe("POST");
    expect(recorded?.status).toBe(200);
    expect(recorded?.target).toBe("sandbox");
    expect(recorded?.origin).toBe("dashboard");
    expect(recorded?.requestBody).toBe("token=••••••••");
    expect(recorded?.requestHeaders.authorization).toBe("Basic ••••••••");
    for (const log of logs) {
      expect(JSON.stringify(log)).not.toContain(OLD_TOKEN);
      expect(JSON.stringify(log)).not.toContain(NEW_TOKEN);
    }
  });

  it("warns when the new token still lacks the scope: the feature is off", async () => {
    await stubPayPal({ scopedAfter: false });

    const result = await mintNewToken();

    expect(result).toMatchObject({ success: true, scopeGranted: false });
    expect(result.message).toContain(
      "still does not carry the reporting scope",
    );
    expect(result.message).toContain(`press "${MINT_TOKEN_ACTION}" again`);
  });

  it("names PayPal's refusal, keeps its answer for the terminal, and mints nothing", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = await stubPayPal({
      scopedAfter: true,
      terminate: () =>
        json(400, { error: "invalid_request", error_description: "nope" }),
    });

    const result = await mintNewToken();

    expect(result.success).toBe(false);
    expect(result.error).toMatch(
      /^PayPal refused to end the token for "[^"]+" \(400\), so it keeps handing out the old token/,
    );
    expect(result.error).not.toContain("invalid_request");
    expect(result.error).toMatch(/under reference [0-9a-f]{8}\.$/);
    expect(reported).toHaveBeenCalledTimes(1);
    expect(
      calls.filter((call) => call.path === "/v1/oauth2/token"),
    ).toHaveLength(1);
  });

  it("still records the terminate, and says the old token is gone, when minting the new one fails", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    let ended = false;
    recordFetch(
      (call) => {
        if (call.path === "/v1/oauth2/token/terminate") {
          ended = true;
          return new Response(null, { status: 200 });
        }
        if (call.path === "/v1/oauth2/token" && ended) {
          return json(500, { name: "INTERNAL_SERVER_ERROR" });
        }
        return json(200, {
          access_token: OLD_TOKEN,
          expires_in: 32_400,
          scope: PAYMENTS_SCOPE,
        });
      },
      { base: await getApiBase() },
    );

    const result = await mintNewToken();

    expect(result.success).toBe(false);
    expect(result.error).toMatch(
      /^PayPal ended the old token for "[^"]+", but PayPal Emulator could not mint a new one\. The next sync asks PayPal for one again/,
    );
    expect(result.error).not.toContain("INTERNAL_SERVER_ERROR");
    expect(result.error).toMatch(/under reference [0-9a-f]{8}\.$/);
    expect(reported).toHaveBeenCalledTimes(1);
    const logs = await getApiLogs(50);
    expect(
      logs.filter((log) => log.path === "/v1/oauth2/token/terminate"),
    ).toHaveLength(1);
  });

  it("refuses on the local emulator before anything is sent", async () => {
    const calls = await stubPayPal({ scopedAfter: true });
    await setDataSource("mock");

    const result = await mintNewToken();

    expect(result.success).toBe(false);
    expect(result.error).toContain("local emulator");
    expect(calls).toHaveLength(0);
  });
});
