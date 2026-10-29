/**
 * verifyPayPalWebhookSignature (lib/paypal-api.ts) — the four-way verdict the
 * receive policy is built on.
 *
 * The mapping from what PayPal's verify-webhook-signature endpoint did to
 * SUCCESS / FAILURE / REJECTED / UNAVAILABLE is security-relevant in both
 * directions: a transport failure reported as FAILURE would brand a genuine
 * delivery forged; a 400 reported as UNAVAILABLE would let junk signatures
 * grow an unresolvable held queue. And the request body must carry the
 * received bytes VERBATIM — the signature covers bytes, so a re-serialised
 * `1.5`, a reordered key or a decoded `\u00e9` would draw FAILURE for a
 * genuine delivery.
 *
 * `fetch` and `@/lib/env` are stubbed; lib/paypal-api and lib/paypal-http are
 * exercised for real.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { at } from "../support/at";
import {
  fakeDelay,
  hangUntilAborted,
  json,
  recordFetch,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import { verifyPayPalWebhookSignature } from "@/lib/paypal-api";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("verify-webhook-signature");

const VERIFY_PATH = "/v1/notifications/verify-webhook-signature";
const TOKEN = "A21AAtest-token";
const WEBHOOK_ID = "8PT597110X687430LKGECATA";

const HEADERS = {
  "paypal-auth-algo": "SHA256withRSA",
  "paypal-cert-url":
    "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-1d93a270",
  "paypal-transmission-id": "69cd13f0-d67a-11e5-baa3-778b53f4ae55",
  "paypal-transmission-sig": "lmI95Jx3Y9nhR5SJWlHVIWpg4AgFk7n9NAyqjB+9d5s=",
  "paypal-transmission-time": "2016-02-18T20:01:35Z",
};

/**
 * A body whose bytes a JSON round trip would NOT preserve: a trailing-zero
 * amount, an escaped non-ASCII char, keys out of alphabetical order, and
 * whitespace.
 */
const RAW_BODY =
  '{"id":"WH-2WR32451HC0233532-67976317FL4543714","event_type":"PAYMENT.CAPTURE.COMPLETED",' +
  '"resource":{"amount":{"value":"1.50","currency_code":"USD"},"note":"caf\\u00e9 \\/ th\\u00e9"},' +
  '"summary": "Payment completed for $ 1.50 USD" }';

/** Ask once, no retries — what the receive route does. */
const ONCE = { timeoutMs: 1_000, retries: 0 };

function verify(budget: { timeoutMs?: number; retries?: number } = ONCE) {
  return verifyPayPalWebhookSignature(
    TOKEN,
    WEBHOOK_ID,
    HEADERS,
    RAW_BODY,
    budget,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the request PayPal Emulator sends", () => {
  it("POSTs to verify-webhook-signature with the bearer token and a JSON content type", async () => {
    const calls = recordFetch(() =>
      json(200, { verification_status: "SUCCESS" }),
    );
    await verify();
    expect(calls).toHaveLength(1);
    expect(at(calls, 0).url).toBe(`${env.API_BASE}${VERIFY_PATH}`);
    expect(at(calls, 0).method).toBe("POST");
    expect(at(calls, 0).headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(at(calls, 0).headers["Content-Type"]).toBe("application/json");
    expect(at(calls, 0).headers["PayPal-Request-Id"]).toMatch(/\S/);
  });

  it("copies the five signature headers and the webhook id into the request", async () => {
    const calls = recordFetch(() =>
      json(200, { verification_status: "SUCCESS" }),
    );
    await verify();
    const sent = JSON.parse(at(calls, 0).body!) as Record<string, unknown>;
    expect(sent.auth_algo).toBe(HEADERS["paypal-auth-algo"]);
    expect(sent.cert_url).toBe(HEADERS["paypal-cert-url"]);
    expect(sent.transmission_id).toBe(HEADERS["paypal-transmission-id"]);
    expect(sent.transmission_sig).toBe(HEADERS["paypal-transmission-sig"]);
    expect(sent.transmission_time).toBe(HEADERS["paypal-transmission-time"]);
    expect(sent.webhook_id).toBe(WEBHOOK_ID);
    expect(Object.keys(sent).sort()).toEqual([
      "auth_algo",
      "cert_url",
      "transmission_id",
      "transmission_sig",
      "transmission_time",
      "webhook_event",
      "webhook_id",
    ]);
  });

  it("splices the received body in byte-for-byte — `1.50`, `\\u00e9`, key order and whitespace intact", async () => {
    const calls = recordFetch(() =>
      json(200, { verification_status: "SUCCESS" }),
    );
    await verify();
    const body = at(calls, 0).body!;
    expect(body).toContain(`"webhook_event":${RAW_BODY}}`);
    expect(body.endsWith(`,"webhook_event":${RAW_BODY}}`)).toBe(true);
    // The things a JSON.stringify(JSON.parse(...)) round trip would change:
    expect(body).toContain('"value":"1.50"');
    expect(body).toContain("caf\\u00e9 \\/ th\\u00e9");
    expect(body).not.toContain("café");
    expect(body).toContain('"summary": "Payment completed for $ 1.50 USD" }');
    expect(JSON.stringify(JSON.parse(RAW_BODY))).not.toBe(RAW_BODY);
    // Still valid JSON as a whole.
    expect(() => JSON.parse(body)).not.toThrow();
  });

  it("sends an empty string for a signature header that is missing rather than dropping the field", async () => {
    const calls = recordFetch(() =>
      json(200, { verification_status: "SUCCESS" }),
    );
    await verifyPayPalWebhookSignature(
      TOKEN,
      WEBHOOK_ID,
      { "paypal-cert-url": "only-this" },
      RAW_BODY,
      ONCE,
    );
    const sent = JSON.parse(at(calls, 0).body!) as Record<string, unknown>;
    expect(sent.cert_url).toBe("only-this");
    expect(sent.auth_algo).toBe("");
    expect(sent.transmission_id).toBe("");
    expect(sent.transmission_sig).toBe("");
    expect(sent.transmission_time).toBe("");

    await verifyPayPalWebhookSignature(TOKEN, WEBHOOK_ID, {}, RAW_BODY, ONCE);
    const bare = JSON.parse(at(calls, 1).body!) as Record<string, unknown>;
    expect(bare).toEqual({
      auth_algo: "",
      cert_url: "",
      transmission_id: "",
      transmission_sig: "",
      transmission_time: "",
      webhook_id: WEBHOOK_ID,
      webhook_event: JSON.parse(RAW_BODY),
    });
  });

  it("does not ask PayPal at all when the body is not JSON — UNAVAILABLE", async () => {
    const calls = recordFetch(() =>
      json(200, { verification_status: "SUCCESS" }),
    );
    for (const raw of ["", "not json", "{", "<html>"]) {
      await expect(
        verifyPayPalWebhookSignature(TOKEN, WEBHOOK_ID, HEADERS, raw, ONCE),
      ).resolves.toBe("UNAVAILABLE");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("the API Requests row (#1239)", () => {
  async function verifyRows(): Promise<number> {
    const { getApiLogs } = await import("@/lib/api-log-store");
    return (await getApiLogs(500)).filter((log) => log.path === VERIFY_PATH)
      .length;
  }

  it("records a re-verify, which is a click, and nothing for the receive route's check", async () => {
    recordFetch(() => json(200, { verification_status: "SUCCESS" }));
    const before = await verifyRows();

    await verifyPayPalWebhookSignature(TOKEN, WEBHOOK_ID, HEADERS, RAW_BODY, {
      ...ONCE,
      record: false,
    });
    expect(await verifyRows()).toBe(before);

    // The Webhooks page's Re-verify signature button passes no options.
    await verifyPayPalWebhookSignature(TOKEN, WEBHOOK_ID, HEADERS, RAW_BODY);
    expect(await verifyRows()).toBe(before + 1);
  });
});

describe("PayPal answered — definitive verdicts", () => {
  it("SUCCESS", async () => {
    recordFetch(() => json(200, { verification_status: "SUCCESS" }));
    await expect(verify()).resolves.toBe("SUCCESS");
  });

  it("FAILURE", async () => {
    recordFetch(() => json(200, { verification_status: "FAILURE" }));
    await expect(verify()).resolves.toBe("FAILURE");
  });

  it("does not read a near-miss as a verdict", async () => {
    for (const status of ["success", "Success", "SUCCESS ", "FAILED", "OK"]) {
      recordFetch(() => json(200, { verification_status: status }));
      await expect(verify(), status).resolves.toBe("UNAVAILABLE");
    }
  });
});

describe("PayPal refused the question — REJECTED", () => {
  it("400 and 422 are REJECTED, and are not retried", async () => {
    for (const status of [400, 422]) {
      const calls = recordFetch(() =>
        json(status, { name: "VALIDATION_ERROR", message: "bad cert_url" }),
      );
      await expect(verify({ retries: 2 }), String(status)).resolves.toBe(
        "REJECTED",
      );
      expect(calls, String(status)).toHaveLength(1);
    }
  });
});

describe("PayPal did not answer usably — UNAVAILABLE", () => {
  it("401 / 403 / 404 (auth or config trouble, PayPal Emulator-side and temporary)", async () => {
    // The 401 reaches the verdict rather than a replayed request: the one
    // re-authentication lib/paypal-http.ts allows itself re-exchanges the
    // pair that issued the refused token, and this token came from no
    // exchange, so there is no pair to mint a fresh one with.
    for (const status of [401, 403, 404]) {
      recordFetch(() => json(status, { name: "NOT_AUTHORIZED" }));
      await expect(verify(), String(status)).resolves.toBe("UNAVAILABLE");
    }
  });

  it("429 and 5xx", async () => {
    for (const status of [429, 500, 502, 503, 504]) {
      recordFetch(() => json(status, { name: "INTERNAL_SERVICE_ERROR" }));
      await expect(verify(), String(status)).resolves.toBe("UNAVAILABLE");
    }
  });

  it("a network error", async () => {
    recordFetch(() => {
      throw new TypeError("fetch failed: ENOTFOUND api-m.sandbox.paypal.com");
    });
    await expect(verify()).resolves.toBe("UNAVAILABLE");
  });

  it("a timeout — the per-attempt budget aborts the request", async () => {
    vi.useFakeTimers();
    let aborted = false;
    recordFetch(({ signal }) =>
      hangUntilAborted(signal!, () => (aborted = true)),
    );
    const pending = verify({ timeoutMs: 2_000, retries: 0 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    await expect(pending).resolves.toBe("UNAVAILABLE");
  });

  it("a 200 whose body is not JSON", async () => {
    recordFetch(
      () =>
        new Response("<html>maintenance</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    );
    await expect(verify()).resolves.toBe("UNAVAILABLE");
  });

  it("a 200 whose JSON lacks verification_status", async () => {
    for (const body of [{}, { status: "SUCCESS" }, [], null, "SUCCESS"]) {
      recordFetch(() => json(200, body));
      await expect(verify(), JSON.stringify(body)).resolves.toBe("UNAVAILABLE");
    }
  });

  it("an empty 200 / 204", async () => {
    for (const status of [200, 204]) {
      recordFetch(() => new Response(null, { status }));
      await expect(verify(), String(status)).resolves.toBe("UNAVAILABLE");
    }
  });
});

describe("budget passthrough", () => {
  it("retries: 0 asks exactly once even for a retryable 503", async () => {
    const calls = recordFetch(() => json(503, {}));
    await expect(verify({ retries: 0 })).resolves.toBe("UNAVAILABLE");
    expect(calls).toHaveLength(1);
  });

  it("retries: N asks N+1 times for a retryable failure, on the backoff clock", async () => {
    vi.useFakeTimers();
    const calls = recordFetch(() => json(503, {}));
    const pending = verify({ retries: 2 });
    // backoff: 300ms after attempt 0, 600ms after attempt 1.
    await vi.advanceTimersByTimeAsync(300);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(calls).toHaveLength(3);
    await expect(pending).resolves.toBe("UNAVAILABLE");
  });

  it("a retry that then succeeds yields the verdict", async () => {
    vi.useFakeTimers();
    const calls = recordFetch(() =>
      calls.length === 1
        ? json(503, {})
        : json(200, { verification_status: "SUCCESS" }),
    );
    const pending = verify({ retries: 1 });
    await vi.advanceTimersByTimeAsync(300);
    await expect(pending).resolves.toBe("SUCCESS");
    expect(calls).toHaveLength(2);
  });

  it("timeoutMs bounds each attempt; a response inside it is not aborted", async () => {
    vi.useFakeTimers();
    let aborted = false;
    recordFetch(async ({ signal }) => {
      signal!.addEventListener("abort", () => (aborted = true));
      await fakeDelay(500);
      return json(200, { verification_status: "SUCCESS" });
    });
    const pending = verify({ timeoutMs: 1_000, retries: 0 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe("SUCCESS");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(aborted).toBe(false);
  });
});
