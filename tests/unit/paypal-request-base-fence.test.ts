/**
 * The PayPal transport cannot be talked off its configured base
 * (lib/paypal-http.ts, `paypalRequest`).
 *
 * The base used to be joined to the path by plain string concatenation, and
 * one caller passes a path derived from PayPal's own response body:
 * `nextWebhookEventsPage` (lib/paypal-api.ts) hands on the pathname of a
 * `links[rel="next"]` href. For a NON-SPECIAL scheme the WHATWG parser leaves
 * the pathname with no leading slash — `mailto:evil.example/v1/x` parses to
 * pathname `evil.example/v1/x` — so the concatenation produced
 * `https://api-m.sandbox.paypal.com` + `evil.example/v1/x`: a request to a
 * subdomain of `comevil.example`, a domain anyone can register and get a
 * certificate for, carrying the sandbox `Authorization: Bearer` header, once
 * per page for up to 20 pagination pages (#274 security review, finding 1).
 *
 * The guard belongs to the transport rather than to that one caller, so it is
 * asserted here: every path, wherever it came from, must resolve inside the
 * base. And the assertion that matters most is the negative one — `fetch` was
 * never called — because a refusal that still made the request would leak the
 * bearer token whatever it did with the answer afterwards.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  json,
  recordFetch,
  type RecordedCall,
} from "../support/fetch-recorder";

const env = vi.hoisted(() => ({
  API_BASE: "https://api-m.sandbox.paypal.com",
}));

/**
 * lib/env is stubbed rather than driven through a data directory: the subject
 * is the join, and the base is its input — a test that had to persist a mode
 * to choose one would be testing mode resolution instead. The offline base
 * carries a path prefix, which is a case of its own below, so the stub is
 * writable.
 */
vi.mock("@/lib/env", () => ({
  getApiBase: async () => env.API_BASE,
  isOffline: async () => false,
  getApprovalReturnUrls: () => ({
    returnUrl: "http://localhost:2999/approve",
    cancelUrl: "http://localhost:2999/approve?cancelled=1",
  }),
}));

import { paypalRequest, PayPalApiError } from "@/lib/paypal-http";
import { tempDataDir } from "../support/temp-data-dir";

// PayPal Emulator's PayPal client asks state.json whether the sandbox snapshot
// is on (#292) before every request, so it needs a data dir to ask.
tempDataDir("paypal-request-base-fence");

const SANDBOX_BASE = "https://api-m.sandbox.paypal.com";
/** The emulator's base — the one that carries a path of its own. */
const EMULATOR_BASE = "http://127.0.0.1:2999/api/mock";

afterEach(() => {
  vi.unstubAllGlobals();
  env.API_BASE = SANDBOX_BASE;
});

/** Records every request and answers each with an empty 200. */
function recordAll(): RecordedCall[] {
  return recordFetch(() => json(200, {}));
}

describe("a path that would leave the API base", () => {
  it.each([
    // What `mailto:evil.example/v1/x` and `urn:evil.example/v1/x` reduce to
    // once the pathname is taken: the host the concatenation used to absorb.
    "evil.example/v1/x",
    // A leading dot and a userinfo `@` are the same escape wearing different
    // clothes: `…paypal.com.evil.example` and `…paypal.com@evil.example`.
    ".evil.example/v1/x",
    "@evil.example/v1/x",
  ])("is refused without a request being made: %s", async (path) => {
    const calls = recordAll();

    await expect(paypalRequest(path, { token: "TOKEN" })).rejects.toThrow(
      `Refusing a PayPal request to "${path}": it does not resolve inside ` +
        `the configured PayPal API base (${SANDBOX_BASE}).`,
    );
    // The whole point: no bearer token left the process.
    expect(calls).toEqual([]);
  });

  it("is refused when the join does not parse as a URL at all", async () => {
    const calls = recordAll();

    // An authority the parser rejects is no more dialable than one naming
    // somebody else, so it takes the same refusal rather than an unhandled
    // TypeError from `new URL`.
    await expect(
      paypalRequest("[not-an-authority]/v1/x", { token: "TOKEN" }),
    ).rejects.toThrow("does not resolve inside the configured PayPal API base");
    expect(calls).toEqual([]);
  });

  it("cannot climb out of the emulator's path prefix", async () => {
    env.API_BASE = EMULATOR_BASE;
    const calls = recordAll();

    // Offline, the base carries `/api/mock`. `../` is normalised away by the
    // parser, leaving PayPal Emulator's own routes on the same loopback origin — the
    // emulator bypassed, an origin check alone would have allowed it.
    await expect(
      paypalRequest("/../api/paypal-emulator/reset", { token: "TOKEN" }),
    ).rejects.toThrow("does not resolve inside the configured PayPal API base");
    // And the same-origin variant of the non-special-scheme case: a sibling
    // of the prefix rather than a path under it (`/api/mockevil.example/…`).
    await expect(
      paypalRequest("evil.example/v1/x", { token: "TOKEN" }),
    ).rejects.toThrow("does not resolve inside the configured PayPal API base");
    expect(calls).toEqual([]);
  });
});

describe("a path that stays on the base", () => {
  it("dials the base, and refuses to follow a redirect off it", async () => {
    const calls = recordAll();

    await paypalRequest("/v1/notifications/webhooks-events?page_size=50", {
      token: "TOKEN",
    });

    expect(calls.map((call) => call.url)).toEqual([
      `${SANDBOX_BASE}/v1/notifications/webhooks-events?page_size=50`,
    ]);
    // `fetch` follows redirects by default, and a 307 from a loopback
    // stand-in would move a credentialed call to whatever host it named.
    // Undici strips Authorization cross-origin, so this is defence in depth
    // rather than a live hole — but a redirect PayPal Emulator did not ask for should
    // fail loudly instead of being followed quietly (#274 security review,
    // residual risk).
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it("keeps the emulator's path prefix", async () => {
    env.API_BASE = EMULATOR_BASE;
    const calls = recordAll();

    await paypalRequest("/v2/checkout/orders", { token: "TOKEN" });

    expect(calls.map((call) => call.url)).toEqual([
      `${EMULATOR_BASE}/v2/checkout/orders`,
    ]);
  });

  it("reads a scheme-relative-looking path as a path, not an authority", async () => {
    const calls = recordAll();

    await paypalRequest("//evil.example/v1/x", { token: "TOKEN" });

    // The base already carries the authority, so `//…` concatenated onto it
    // is a (useless) path on PayPal's own host rather than a new host — the
    // one shape in the review's escape table that the join was always safe
    // against. Pinned because it reads like an escape, so the next reader
    // will wonder why the refusal above does not fire on it.
    expect(calls.map((call) => new URL(call.url).host)).toEqual([
      new URL(SANDBOX_BASE).host,
    ]);
  });
});

describe("a base that answers with a redirect", () => {
  it("reports it as a redirect, once, instead of as a network blip", async () => {
    const calls = recordFetch(() => {
      // What Node throws out of `fetch(…, { redirect: "error" })` on a 3xx:
      // undici answers the redirect with `makeNetworkError('unexpected
      // redirect')`, and every network error surfaces as a bare `TypeError:
      // fetch failed`, so the reason lives on `cause` and nowhere else.
      // Built exactly as Node builds it — checked by driving a real loopback
      // 307 through Node 22's global fetch — because the whole finding is
      // that the two are indistinguishable unless `cause` is read.
      throw new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      });
    });

    await expect(
      paypalRequest("/v2/checkout/orders", { token: "TOKEN" }),
    ).rejects.toThrow(
      `refused to follow a redirect away from the configured PayPal API ` +
        `base (${SANDBOX_BASE})`,
    );

    // Both halves of the finding. Reported as "fetch failed" the refusal is
    // the same sentence a DNS outage gets, so the developer whose stand-in
    // answers 307 has nothing to go on; and dialling it the full retry
    // budget spends ~1s of backoff on a misconfiguration that answers the
    // same 3xx every time (#274 fix verification).
    expect(calls).toHaveLength(1);
  });

  it("still retries a genuine network failure", async () => {
    // The narrowing must not swallow the transient case it sits next to: a
    // plain `fetch failed` with no cause is still dialled the full budget.
    const calls = recordFetch(() => {
      throw new TypeError("fetch failed");
    });

    await expect(
      paypalRequest("/v2/checkout/orders", { token: "TOKEN", retries: 1 }),
    ).rejects.toThrow("fetch failed");
    expect(calls).toHaveLength(2);
  });
});

/**
 * A null-status failure carries a typed `reason` so a caller can tell an
 * unreachable origin (network, timeout) from the redirect fence without
 * matching the message (#414 review). The three arms are set where the catch
 * already tells them apart; the copy that reads them lives in
 * app/actions/result.ts (failMint), pinned by the action tests.
 */
describe("the reason a null-status failure carries", () => {
  /** Reject once, run the request with no retries, and hand back the error. */
  async function reasonOf(throwValue: unknown): Promise<PayPalApiError> {
    recordFetch(() => {
      throw throwValue;
    });
    try {
      await paypalRequest("/v2/checkout/orders", {
        token: "TOKEN",
        retries: 0,
      });
    } catch (err) {
      if (err instanceof PayPalApiError) return err;
      throw err;
    }
    throw new Error("paypalRequest resolved instead of throwing");
  }

  it("is network for a plain fetch failure", async () => {
    const err = await reasonOf(new TypeError("fetch failed"));
    expect(err.status).toBeNull();
    expect(err.reason).toBe("network");
  });

  it("is network for a non-Error throw, quoting it as its detail", async () => {
    // A throw that is not an Error is neither a redirect nor a timeout (both
    // read `err.name`), so it is the network arm, and its detail is the
    // stringified value rather than a message.
    const err = await reasonOf("connection reset by peer");
    expect(err.reason).toBe("network");
    expect(err.message).toContain("connection reset by peer");
  });

  it("is timeout when the per-attempt deadline aborts the request", async () => {
    const abort = new Error("the operation was aborted");
    abort.name = "AbortError";
    const err = await reasonOf(abort);
    expect(err.reason).toBe("timeout");
    expect(err.message).toContain("no response within");
  });

  it("is redirect when the fence refuses a 3xx off the base", async () => {
    const err = await reasonOf(
      new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      }),
    );
    expect(err.reason).toBe("redirect");
    expect(err.message).toContain("something other than PayPal is answering");
  });

  it("is null for a status-bearing failure", async () => {
    recordFetch(() => json(400, { name: "INVALID_REQUEST" }));
    try {
      await paypalRequest("/v2/checkout/orders", { token: "TOKEN" });
      throw new Error("expected a rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(PayPalApiError);
      expect((err as PayPalApiError).status).toBe(400);
      expect((err as PayPalApiError).reason).toBeNull();
    }
  });
});
