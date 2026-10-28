/**
 * What a delivery IS, and what may leave PayPal Emulator because of it — the front
 * half of lib/webhook-ingest.ts: readBodyCapped, resolveVerification,
 * isPlausiblySigned, forwardStored / queueForwardStored and the refusal log.
 *
 * These decisions were only ever proven over HTTP, by the 11 webhook specs,
 * where PayPal's verify-webhook-signature answer is whatever the recording
 * proxy happened to give. The interesting cases are the ones a running server
 * cannot stage: PayPal answering FAILURE, refusing the question with a 400,
 * not answering at all, and the token exchange failing — each of which the
 * pipeline must turn into a DIFFERENT outcome (failed / unverified / held).
 *
 * Two rules are load-bearing enough to be asserted rather than described:
 *   • a tunnel delivery is judged ONLY by PayPal — never by either local
 *     scheme, whose keys are published;
 *   • a local delivery is never sent to PayPal at all.
 *
 * Real SQLite in a temp dir (the forward attempts land on a real row) and a
 * routing `fetch` stub for PayPal and the forward target; the module under
 * test is not mocked.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import {
  clearStoredProfiles,
  restoreStoredProfile,
} from "../support/credential-profiles";
import {
  deliveryRequest,
  eventBody,
  FORWARD_URL,
  paypalHeaders,
  routeFetch,
  TOKEN_PATH,
  until,
  VERIFY_PATH,
  type FetchRouter,
} from "../support/webhook-ingest-harness";
import { at } from "../support/at";
import type { DeliveryOrigin, EventVerification } from "@/lib/webhook-policy";
import type { ReceivedEvent } from "@/lib/webhook-store";

tempDataDir("ingest-verify", { environment: "sandbox", credentials: true });
process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
delete process.env.PAYPAL_EMULATOR_FORWARD_UNVERIFIED;

// Every `@/lib` module below is opened through a deferred import, not a
// static one hoisted ABOVE the tempDataDir() call, so the data dir is set
// before any of them first reads it. Belt and braces since #285: lib/db,
// lib/state-store and lib/emulator/cert resolve the dir per use
// (tests/support/temp-data-dir.ts).
const openIngest = () => import("@/lib/webhook-ingest");
const openStore = () => import("@/lib/webhook-store");
const openSignature = () => import("@/lib/emulator/signature");
const openCert = () => import("@/lib/emulator/cert");
const openPayPalApi = () => import("@/lib/paypal-api");

let router: FetchRouter;

beforeEach(async () => {
  router = routeFetch();
  // getPayPalToken caches on globalThis, which outlives a test file — a
  // token cached elsewhere would let the exchange these tests stage be
  // skipped entirely.
  (await openPayPalApi()).clearPayPalToken();
  // A previous test may have emptied the profile list to prove the
  // no-credentials refusal; every other case needs it back.
  await restoreStoredProfile();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Ask what a delivery is. Defaults describe the ordinary case — a tunnel
 * delivery, plausibly signed, on the receive path's one-attempt budget — so
 * each test states only the thing it is about.
 */
async function ask(opts: {
  origin?: DeliveryOrigin;
  tunnelWebhookId?: string | null;
  transmissionId?: string;
  headers?: Record<string, string>;
  rawBody?: string;
  recoverable?: boolean;
  timeoutMs?: number;
}): Promise<EventVerification> {
  const transmissionId = opts.transmissionId ?? "tx-verify-1";
  const { resolveVerification } = await openIngest();
  return resolveVerification({
    origin: opts.origin ?? "tunnel",
    tunnelWebhookId:
      opts.tunnelWebhookId === undefined ? "WH-TUNNEL" : opts.tunnelWebhookId,
    tunnelWebhookOwner: null,
    transmissionId,
    headers: opts.headers ?? paypalHeaders({ transmissionId }),
    rawBody: opts.rawBody ?? eventBody({ id: "WH-VERIFY-1" }),
    recoverable: opts.recoverable ?? true,
    verifyBudget: { timeoutMs: opts.timeoutMs ?? 50, retries: 0 },
  });
}

describe("resolveVerification — a delivery off the tunnel", () => {
  it("is verified when PayPal confirms the signature", async () => {
    router.on(VERIFY_PATH, { json: { verification_status: "SUCCESS" } });
    expect(await ask({})).toBe("verified");
    // Asked about the endpoint PayPal delivered to, not some other webhook.
    expect(at(router.to(VERIFY_PATH), 0).body).toContain(
      '"webhook_id":"WH-TUNNEL"',
    );
  });

  it("is failed when PayPal says the signature does not check out", async () => {
    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });
    expect(await ask({})).toBe("failed");
  });

  it("settles as unverified when PayPal refuses the question (400)", async () => {
    // Junk signature values draw the same 400 every time, so holding the
    // delivery would leave it unresolvable behind a retryable status.
    router.on(VERIFY_PATH, {
      status: 400,
      json: { name: "INVALID_REQUEST" },
    });
    expect(await ask({})).toBe("unverified");
  });

  it("is held when PayPal does not answer inside the budget", async () => {
    router.on(VERIFY_PATH, { neverAnswers: true });
    expect(await ask({ timeoutMs: 20 })).toBe("verification-pending");
  });

  it("is held when PayPal answers something PayPal Emulator cannot read", async () => {
    router.on(VERIFY_PATH, { text: "<html>maintenance</html>" });
    expect(await ask({})).toBe("verification-pending");
  });

  it("is held when the token exchange itself fails", async () => {
    router.on(TOKEN_PATH, { status: 401, json: { error: "invalid_client" } });
    expect(await ask({})).toBe("verification-pending");
    // No verdict was ever asked for, so none can have been received.
    expect(router.to(VERIFY_PATH)).toHaveLength(0);
  });

  it("is terminally unverified when no answer is possible for it", async () => {
    router.on(VERIFY_PATH, { neverAnswers: true });
    // Not plausibly signed: signature-less junk gets a definitive answer and
    // a 2xx rather than a 503 it can retry at PayPal Emulator forever.
    expect(await ask({ recoverable: false, timeoutMs: 20 })).toBe("unverified");
  });

  it("is unverified without asking when no tunnel webhook is registered", async () => {
    expect(await ask({ tunnelWebhookId: null })).toBe("unverified");
    expect(router.calls).toHaveLength(0);
  });

  it("is unverified without asking when PayPal Emulator has no credentials", async () => {
    // No stored profile is the whole of "no credentials" now — the env pair
    // stopped being one in Phase 2.
    await clearStoredProfiles();
    expect(await ask({})).toBe("unverified");
    expect(router.calls).toHaveLength(0);
  });

  it("never accepts a locally-signed tunnel delivery", async () => {
    // PayPal Emulator's offline key is published and the emulator's certificate is
    // served to anyone who asks, so a tunnel delivery wearing either is
    // exactly what an attacker would send. Only PayPal's answer counts.
    const rawBody = eventBody({ id: "WH-LOCAL-SIGNED-OVER-TUNNEL" });
    const { signWebhookDelivery } = await openSignature();
    const transmissionId = "WH-MOCK-TUNNEL-1";
    const time = "2026-01-01T00:00:00Z";
    router.on(VERIFY_PATH, { json: { verification_status: "FAILURE" } });

    expect(
      await ask({
        transmissionId,
        rawBody,
        headers: paypalHeaders({
          transmissionId,
          time,
          sig: signWebhookDelivery(transmissionId, time, rawBody),
        }),
      }),
    ).toBe("failed");
    expect(router.to(VERIFY_PATH)).toHaveLength(1);
  });
});

describe("resolveVerification — a delivery that reached loopback", () => {
  /** An emulator delivery, signed the way PayPal signs. */
  async function certDelivery(opts: {
    rawBody: string;
    webhookId?: string;
    statedWebhookId?: string;
  }) {
    const { certificateUrl, EMULATOR_WEBHOOK_ID } = await openCert();
    const { signCertDelivery, PAYPAL_AUTH_ALGO } = await openSignature();
    const transmissionId = `WH-MOCK-CERT-${Date.now()}`;
    const time = "2026-01-01T00:00:00Z";
    const webhookId = opts.webhookId ?? EMULATOR_WEBHOOK_ID;
    const headers: Record<string, string> = {
      ...paypalHeaders({
        transmissionId,
        time,
        certUrl: certificateUrl(),
        authAlgo: PAYPAL_AUTH_ALGO,
        sig: signCertDelivery({
          transmissionId,
          transmissionTime: time,
          webhookId,
          rawBody: opts.rawBody,
        }),
      }),
      ...(opts.statedWebhookId
        ? { "x-paypal-emulator-webhook-id": opts.statedWebhookId }
        : {}),
    };
    return { transmissionId, headers };
  }

  it("is paypal-emulator-signed when the emulator's certificate scheme checks out", async () => {
    const rawBody = eventBody({ id: "WH-CERT-OK" });
    const { transmissionId, headers } = await certDelivery({ rawBody });
    expect(
      await ask({ origin: "local", transmissionId, headers, rawBody }),
    ).toBe("paypal-emulator-signed");
    // The whole point of the local schemes: no PayPal round trip.
    expect(router.calls).toHaveLength(0);
  });

  it("checks a delivery to a registered endpoint against the id it states", async () => {
    const rawBody = eventBody({ id: "WH-CERT-ENDPOINT" });
    const { transmissionId, headers } = await certDelivery({
      rawBody,
      webhookId: "WH-MOCK-EP-1",
      statedWebhookId: "WH-MOCK-EP-1",
    });
    expect(
      await ask({ origin: "local", transmissionId, headers, rawBody }),
    ).toBe("paypal-emulator-signed");
  });

  it("is failed when the body was altered after signing", async () => {
    const rawBody = eventBody({ id: "WH-CERT-TAMPERED" });
    const { transmissionId, headers } = await certDelivery({ rawBody });
    expect(
      await ask({
        origin: "local",
        transmissionId,
        headers,
        rawBody: rawBody.replace("COMPLETED", "DECLINED"),
      }),
    ).toBe("failed");
  });

  it("is failed when the stated webhook id was altered after signing", async () => {
    // Reading the id back out of the delivery is only safe BECAUSE it is
    // signed: an altered one cannot verify, it can only fail.
    const rawBody = eventBody({ id: "WH-CERT-ID-SWAP" });
    const { transmissionId, headers } = await certDelivery({
      rawBody,
      statedWebhookId: "WH-MOCK-EP-SOMEONE-ELSE",
    });
    expect(
      await ask({ origin: "local", transmissionId, headers, rawBody }),
    ).toBe("failed");
  });

  it("is paypal-emulator-signed when the offline HMAC checks out", async () => {
    const rawBody = eventBody({ id: "WH-HMAC-OK" });
    const { signWebhookDelivery } = await openSignature();
    const transmissionId = "PAYPAL-EMULATOR-POLL-1";
    const time = "2026-01-01T00:00:00Z";
    expect(
      await ask({
        origin: "local",
        transmissionId,
        rawBody,
        headers: paypalHeaders({
          transmissionId,
          time,
          sig: signWebhookDelivery(transmissionId, time, rawBody),
        }),
      }),
    ).toBe("paypal-emulator-signed");
  });

  it("is failed when a PayPal Emulator-signed delivery was tampered with", async () => {
    const rawBody = eventBody({ id: "WH-HMAC-TAMPERED" });
    const { signWebhookDelivery } = await openSignature();
    const transmissionId = "WH-MOCK-HMAC-2";
    const time = "2026-01-01T00:00:00Z";
    expect(
      await ask({
        origin: "local",
        transmissionId,
        rawBody: `${rawBody} `,
        headers: paypalHeaders({
          transmissionId,
          time,
          sig: signWebhookDelivery(transmissionId, time, rawBody),
        }),
      }),
    ).toBe("failed");
  });

  it("is unverified for a delivery carrying no signature PayPal Emulator can check", async () => {
    // A replayed REAL PayPal delivery, or a hand-rolled curl: its
    // transmission id is not one PayPal Emulator issued, so there is no PayPal Emulator HMAC
    // to compare and it must not be reported as tampered.
    const rawBody = eventBody({ id: "WH-REPLAYED-REAL" });
    expect(
      await ask({
        origin: "local",
        transmissionId: "8mjf2xy1-real-paypal",
        rawBody,
      }),
    ).toBe("unverified");
    expect(router.calls).toHaveLength(0);
  });
});

describe("isPlausiblySigned — what may be held", () => {
  const complete = paypalHeaders({ transmissionId: "tx-plausible" });

  it("accepts a delivery carrying all five signed headers", async () => {
    const { isPlausiblySigned } = await openIngest();
    expect(isPlausiblySigned(complete, true)).toBe(true);
  });

  it("refuses a body that did not parse", async () => {
    const { isPlausiblySigned } = await openIngest();
    expect(isPlausiblySigned(complete, false)).toBe(false);
  });

  it("refuses a delivery missing or blanking any signed header", async () => {
    const { isPlausiblySigned } = await openIngest();
    for (const header of Object.keys(complete)) {
      const missing = { ...complete };
      delete missing[header];
      expect(isPlausiblySigned(missing, true)).toBe(false);
      expect(isPlausiblySigned({ ...complete, [header]: "  " }, true)).toBe(
        false,
      );
    }
  });
});

describe("readBodyCapped", () => {
  it("returns the body when it fits", async () => {
    const { readBodyCapped } = await openIngest();
    const rawBody = eventBody({ id: "WH-SMALL" });
    expect(await readBodyCapped(deliveryRequest(rawBody, {}), 1_000_000)).toBe(
      rawBody,
    );
  });

  it("refuses a declared length over the cap without reading the body", async () => {
    const { readBodyCapped } = await openIngest();
    const req = deliveryRequest(eventBody({ id: "WH-DECLARED-BIG" }), {
      "content-length": "2000000",
    });
    expect(await readBodyCapped(req, 1_000_000)).toBe(null);
    // Nothing was consumed: the refusal happened before any buffering.
    expect(req.bodyUsed).toBe(false);
  });

  it("aborts a body that exceeds the cap mid-stream", async () => {
    const { readBodyCapped } = await openIngest();
    // A content-length that lies: the cap has to be enforced against what
    // actually arrives, not against what the sender claimed.
    const req = deliveryRequest(eventBody({ id: "WH-STREAMED-BIG" }), {
      "content-length": "8",
    });
    expect(await readBodyCapped(req, 16)).toBe(null);
  });
});

describe("forwarding a stored delivery", () => {
  /** A stored row to hang forward attempts off. */
  async function storedRow(
    verification: EventVerification,
    origin: DeliveryOrigin = "tunnel",
  ): Promise<ReceivedEvent> {
    const { addEvent } = await openStore();
    const transmissionId = `tx-forward-${verification}-${Date.now()}`;
    const row: ReceivedEvent = {
      id: transmissionId,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: new Date().toISOString(),
      headers: paypalHeaders({ transmissionId }),
      rawBody: eventBody({ id: `WH-FWD-${transmissionId}` }),
      forwarded: false,
      attempts: [],
      verification,
      origin,
      processed: false,
    };
    await addEvent(row);
    return row;
  }

  it("relays a permitted delivery and records the attempt", async () => {
    router.on(FORWARD_URL, { status: 202, json: { ok: true } });
    const row = await storedRow("verified");
    const { forwardStored } = await openIngest();
    const { getEvent } = await openStore();

    expect(
      await forwardStored({
        rowId: row.id,
        headers: row.headers,
        rawBody: row.rawBody,
        verification: "verified",
        decision: { forward: true, blockReason: null, overridden: false },
        verificationWebhookId: null,
      }),
    ).toBe(true);

    const sent = at(router.to(FORWARD_URL), 0);
    expect(sent.body).toBe(row.rawBody);
    expect(sent.headers["x-paypal-emulator-signature-verification"]).toBe(
      "verified",
    );
    expect(sent.headers["x-paypal-emulator-forward-override"]).toBe(undefined);
    expect(at((await getEvent(row.id))?.attempts ?? [], 0).status).toBe(202);
  });

  it("records a refusal by the developer's app as a failed attempt", async () => {
    router.on(FORWARD_URL, { status: 500, json: { error: "boom" } });
    const row = await storedRow("verified");
    const { forwardStored } = await openIngest();
    const { getEvent } = await openStore();

    expect(
      await forwardStored({
        rowId: row.id,
        headers: row.headers,
        rawBody: row.rawBody,
        verification: "verified",
        decision: { forward: true, blockReason: null, overridden: false },
        verificationWebhookId: null,
      }),
    ).toBe(false);
    expect(at((await getEvent(row.id))?.attempts ?? [], 0).status).toBe(500);
  });

  it("says on the wire when a rejected delivery was relayed anyway", async () => {
    router.on(FORWARD_URL, { status: 200, json: { ok: true } });
    const row = await storedRow("failed");
    const { forwardStored } = await openIngest();

    await forwardStored({
      rowId: row.id,
      headers: row.headers,
      rawBody: row.rawBody,
      verification: "failed",
      decision: {
        forward: true,
        blockReason: "signature-failed",
        overridden: true,
      },
      verificationWebhookId: null,
    });

    // A handler must be able to refuse it even if the developer forgot the
    // bypass was on.
    expect(
      at(router.to(FORWARD_URL), 0).headers[
        "x-paypal-emulator-forward-override"
      ],
    ).toBe("signature-failed");
  });

  it("relays nothing the policy refused", async () => {
    const row = await storedRow("failed");
    const { forwardStored, queueForwardStored } = await openIngest();
    const blocked = {
      rowId: row.id,
      headers: row.headers,
      rawBody: row.rawBody,
      verification: "failed" as const,
      decision: {
        forward: false,
        blockReason: "signature-failed" as const,
        overridden: false,
      },
      verificationWebhookId: null,
    };

    expect(await forwardStored(blocked)).toBe(false);
    expect(queueForwardStored(blocked)).toBe(false);
    expect(router.to(FORWARD_URL)).toHaveLength(0);
  });

  it("relays nothing when no forward target is configured", async () => {
    delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
    try {
      const row = await storedRow("verified");
      const { forwardStored, queueForwardStored } = await openIngest();
      const allowed = {
        rowId: row.id,
        headers: row.headers,
        rawBody: row.rawBody,
        verification: "verified" as const,
        decision: { forward: true, blockReason: null, overridden: false },
        verificationWebhookId: null,
      };

      expect(await forwardStored(allowed)).toBe(false);
      expect(queueForwardStored(allowed)).toBe(false);
      expect(router.calls).toHaveLength(0);
    } finally {
      process.env.PAYPAL_EMULATOR_FORWARD_URL = FORWARD_URL;
    }
  });

  it("queues the forward without waiting for the developer's handler", async () => {
    router.on(FORWARD_URL, { status: 204, text: "" });
    const row = await storedRow("verified");
    const { queueForwardStored } = await openIngest();
    const { getEvent } = await openStore();

    expect(
      queueForwardStored({
        rowId: row.id,
        headers: row.headers,
        rawBody: row.rawBody,
        verification: "verified",
        decision: { forward: true, blockReason: null, overridden: false },
        verificationWebhookId: null,
      }),
    ).toBe(true);

    // The attempt lands on the row afterwards — that is what "queued" means.
    const attempt = await until("the queued forward attempt", async () => {
      const stored = await getEvent(row.id);
      return stored?.attempts.length ? at(stored.attempts, 0) : undefined;
    });
    expect(attempt.status).toBe(204);
  });

  it("swallows a forward that throws, so nothing is left unhandled", async () => {
    router.on(FORWARD_URL, { networkError: "ECONNREFUSED" });
    const row = await storedRow("verified");
    const { queueForwardStored } = await openIngest();
    const { getEvent } = await openStore();

    expect(
      queueForwardStored({
        rowId: row.id,
        headers: row.headers,
        rawBody: row.rawBody,
        verification: "verified",
        decision: { forward: true, blockReason: null, overridden: false },
        verificationWebhookId: null,
      }),
    ).toBe(true);

    const attempt = await until("the failed forward attempt", async () => {
      const stored = await getEvent(row.id);
      return stored?.attempts.length ? at(stored.attempts, 0) : undefined;
    });
    expect(attempt.status).toBe(null);
    expect(attempt.error).toContain("ECONNREFUSED");
  });

  it("states the stored endpoint id on a forward, so a receiver can verify", async () => {
    router.on(FORWARD_URL, { status: 204, text: "" });
    const row = await storedRow("verified");
    const { forwardStored } = await openIngest();

    await forwardStored({
      rowId: row.id,
      headers: row.headers,
      rawBody: row.rawBody,
      verification: "verified",
      decision: { forward: true, blockReason: null, overridden: false },
      verificationWebhookId: "WH-TUNNEL-STORED",
    });

    expect(
      at(router.to(FORWARD_URL), 0).headers["x-paypal-emulator-webhook-id"],
    ).toBe("WH-TUNNEL-STORED");
  });
});

describe("logForwardDecision", () => {
  it("names the refusal and where to inspect it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { logForwardDecision } = await openIngest();
    logForwardDecision(
      "tx-log-1",
      "PAYMENT.CAPTURE.COMPLETED",
      "unverified-tunnel",
      false,
    );
    expect(at(warn.mock.calls, 0).join(" ")).toContain(
      "Not forwarding PAYMENT.CAPTURE.COMPLETED (tx-log-1)",
    );
    expect(at(warn.mock.calls, 0).join(" ")).toContain("/dashboard/webhooks");
  });

  it("shouts when the bypass relayed a rejected delivery", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { logForwardDecision } = await openIngest();
    logForwardDecision(
      "tx-log-2",
      "PAYMENT.CAPTURE.DENIED",
      "signature-failed",
      true,
    );
    const line = at(warn.mock.calls, 0).join(" ");
    expect(line).toContain("FORWARDING REJECTED WEBHOOK");
    expect(line).toContain("PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true");
  });
});
