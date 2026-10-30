/**
 * The developer's handler verifying a delivery (#1268): why a
 * verify-webhook-signature call answered FAILURE, the stamp a delivery gets
 * when the handler verified it, and a certificate fetch counted as
 * self-verification.
 *
 * Every delivery here is really signed: the headers come from the emulator's
 * own `buildWebhookHeaders` over the exact body, so each diagnosis case is a
 * real delivery with one field changed. Driven through `handleEmulatorRequest`
 * as an HTTP client reaches it, through the recording proxy where the proxy
 * is the subject, and against a real SQLite file in a temp dir.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import { loopbackRequest } from "../support/loopback-request";
import type * as CertModule from "@/lib/emulator/cert";
import type * as DiagnosisModule from "@/lib/emulator/verification-diagnosis";
import type * as EventsModule from "@/lib/emulator/events";
import type * as ForwardModule from "@/lib/forward";
import type * as HandlersModule from "@/lib/emulator/handlers";
import type * as ProxyRoute from "@/app/api/paypal/[...path]/route";
import type * as EmulatorRoute from "@/app/api/mock/[...path]/route";
import type * as ApiLogStore from "@/lib/api-log-store";
import type * as SyncStore from "@/lib/sync-store";
import type * as WebhookStore from "@/lib/webhook-store";
import type { EmulatorResponse } from "@/lib/emulator/wire";
import type { FaultCase } from "@/lib/webhook-policy";
import type * as EnvModule from "@/lib/env";
import {
  LOG_ID_HEADER,
  ORIGIN_HEADER,
  VERIFICATION_REASON_HEADER,
} from "@/lib/proxy-headers";

tempDataDir("handler-verification", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/**
 * Flips the recording proxy's target to the sandbox for the one case that
 * needs it (a sandbox verdict, stamped through the real store). Everything
 * else here runs against the offline emulator.
 */
const target = vi.hoisted(() => ({ sandbox: false }));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    isOffline: async () => (target.sandbox ? false : actual.isOffline()),
  };
});

let cert: typeof CertModule;
let diagnosis: typeof DiagnosisModule;
let events: typeof EventsModule;
let forward: typeof ForwardModule;
let handlers: typeof HandlersModule;
let proxy: typeof ProxyRoute;
let emulator: typeof EmulatorRoute;
let logs: typeof ApiLogStore;
let sync: typeof SyncStore;
let store: typeof WebhookStore;
let bearer: string;

const VERIFY = ["v1", "notifications", "verify-webhook-signature"];
const FORWARD_URL = "http://localhost:3000/api/webhooks/paypal";

// Deferred, not static: tempDataDir above has to point PAYPAL_EMULATOR_DATA_DIR
// at this file's throwaway copy before the stores and the signing key read
// it (tests/support/temp-data-dir.ts).
beforeAll(async () => {
  cert = await import("@/lib/emulator/cert");
  diagnosis = await import("@/lib/emulator/verification-diagnosis");
  events = await import("@/lib/emulator/events");
  forward = await import("@/lib/forward");
  handlers = await import("@/lib/emulator/handlers");
  proxy = await import("@/app/api/paypal/[...path]/route");
  emulator = await import("@/app/api/mock/[...path]/route");
  logs = await import("@/lib/api-log-store");
  sync = await import("@/lib/sync-store");
  store = await import("@/lib/webhook-store");
  const { issueToken } = await import("@/lib/emulator/auth");
  bearer = `Bearer ${issueToken().accessToken}`;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

let serial = 0;

interface Signed {
  id: string;
  rawBody: string;
  headers: Record<string, string>;
  /** The verify body a by-the-docs handler posts back for it. */
  postback: Record<string, unknown>;
}

/** A delivery the emulator signed, not yet stored anywhere. */
function signed(options: { faultCase?: FaultCase } = {}): Signed {
  serial += 1;
  const id = `WH-MOCK-HV-${serial}`;
  const envelope = {
    id,
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource_type: "capture",
    summary: "Payment completed",
    resource: {
      id: `CAP-HV-${serial}`,
      amount: { value: "25.00", currency_code: "USD" },
    },
  };
  const signedBody = JSON.stringify(envelope);
  const headers = events.buildWebhookHeaders(
    id,
    "2026-10-29T10:00:00.000Z",
    signedBody,
  );
  // A tampered-body case delivers a body other than the one it signed.
  const rawBody =
    options.faultCase === "tampered-body"
      ? JSON.stringify({ ...envelope, summary: "changed after signing" })
      : signedBody;
  return {
    id,
    rawBody,
    headers,
    postback: {
      auth_algo: headers["paypal-auth-algo"],
      cert_url: headers["paypal-cert-url"],
      transmission_id: headers["paypal-transmission-id"],
      transmission_sig: headers["paypal-transmission-sig"],
      transmission_time: headers["paypal-transmission-time"],
      webhook_id: headers["x-paypal-emulator-webhook-id"],
      webhook_event: JSON.parse(rawBody) as unknown,
    },
  };
}

/**
 * Store a signed delivery the way the emulator does, with one forward
 * attempt per status that carried its transmission id. No statuses is a
 * delivery nothing was forwarded for.
 */
async function stored(
  options: {
    faultCase?: FaultCase;
    statuses?: readonly (number | null)[];
  } = {},
): Promise<Signed> {
  const delivery = signed(options);
  await store.addEvent({
    id: delivery.id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: "2026-10-29T10:00:00.000Z",
    headers: delivery.headers,
    rawBody: delivery.rawBody,
    forwarded: false,
    attempts: [],
    verification: "paypal-emulator-signed",
    origin: "local",
    ...(options.faultCase ? { faultCase: options.faultCase } : {}),
  });
  for (const status of options.statuses ?? [200]) {
    await store.addAttempt(delivery.id, {
      timestamp: new Date().toISOString(),
      targetUrl: FORWARD_URL,
      status,
      latencyMs: 5,
      transmissionId: delivery.id,
      trigger: "delivery",
    });
  }
  return delivery;
}

/** The verify call over HTTP, as the developer's handler makes it. */
function verify(
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
): Promise<EmulatorResponse> {
  return handlers.handleEmulatorRequest(
    "POST",
    VERIFY,
    body,
    new URLSearchParams(),
    { headers: new Headers({ authorization: bearer, ...extra }) },
  );
}

async function stampOf(id: string) {
  return (await store.getEvent(id))?.handlerVerification ?? null;
}

/** The postback fields of a signed delivery, as the diagnosis reads them. */
function asPostback(delivery: Signed, changes: Record<string, unknown> = {}) {
  return {
    authAlgo: String(delivery.postback.auth_algo),
    certUrl: String(delivery.postback.cert_url),
    transmissionId: String(delivery.postback.transmission_id),
    transmissionSig: String(delivery.postback.transmission_sig),
    transmissionTime: String(delivery.postback.transmission_time),
    webhookId: String(delivery.postback.webhook_id),
    webhookEvent: delivery.postback.webhook_event,
    ...changes,
  };
}

/** The delivery as the store holds it, for the pure diagnosis. */
function asDelivery(
  delivery: Signed,
  faultCase: FaultCase | null = null,
): DiagnosisModule.DiagnosableDelivery {
  return {
    headers: delivery.headers,
    rawBody: delivery.rawBody,
    attempts: [{ transmissionId: delivery.id }],
    faultCase,
  };
}

// ─── The diagnosis ───────────────────────────────────────────────────────────

describe("diagnoseVerificationFailure", () => {
  it("names one reason per field a handler can get wrong", () => {
    const delivery = signed();
    const event = delivery.postback.webhook_event as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(event).reverse());
    const cases: Array<[string, Record<string, unknown>]> = [
      ["unknown-transmission-id", { transmissionId: "WH-MOCK-SOMEONE-ELSE" }],
      [
        "cert-scheme-mismatch",
        {
          certUrl: `${cert.certificateUrl()}`.replace(
            /CERT-[^/]+$/,
            "CERT-deadbeef-deadbeef-deadbeef",
          ),
        },
      ],
      ["cert-scheme-mismatch", { authAlgo: "SHA512withRSA" }],
      [
        "transmission-time-mismatch",
        { transmissionTime: "2020-01-01T00:00:00Z" },
      ],
      ["webhook-id-mismatch", { webhookId: "WH-MOCK-EP-ANOTHER" }],
      // Same JSON, keys reordered: what parsing and re-serializing does.
      ["body-modified", { webhookEvent: reordered }],
      ["signature-mismatch", { transmissionSig: "AAAA" }],
    ];
    for (const [reason, changes] of cases) {
      expect(
        diagnosis.diagnoseVerificationFailure(
          asPostback(delivery, changes),
          asDelivery(delivery),
        ),
        reason,
      ).toBe(reason);
    }
  });

  it("says unknown-event when no delivery carries the event id", () => {
    expect(
      diagnosis.diagnoseVerificationFailure(asPostback(signed()), null),
    ).toBe("unknown-event");
  });

  it("says fault-case for a tampered-body test, though its body differs too", () => {
    const delivery = signed({ faultCase: "tampered-body" });
    expect(
      diagnosis.diagnoseVerificationFailure(
        asPostback(delivery, { webhookEvent: { id: delivery.id } }),
        asDelivery(delivery, "tampered-body"),
      ),
    ).toBe("fault-case");
    expect(
      diagnosis.diagnoseVerificationFailure(
        asPostback(delivery),
        asDelivery(delivery, "invalid-signature"),
      ),
    ).toBe("fault-case");
  });

  it("reports the earliest reason when several apply", () => {
    const delivery = signed();
    const wrong = {
      transmissionTime: "2020-01-01T00:00:00Z",
      webhookId: "WH-MOCK-EP-ANOTHER",
      webhookEvent: { id: delivery.id },
      transmissionSig: "AAAA",
    };
    const order = [
      ["transmission-time-mismatch", wrong],
      ["webhook-id-mismatch", { ...wrong, transmissionTime: undefined }],
      [
        "body-modified",
        { ...wrong, transmissionTime: undefined, webhookId: undefined },
      ],
    ] as const;
    for (const [reason, changes] of order) {
      const applied = Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined),
      );
      expect(
        diagnosis.diagnoseVerificationFailure(
          asPostback(delivery, applied),
          asDelivery(delivery),
        ),
      ).toBe(reason);
    }
  });

  it("never blames the webhook id on the HMAC scheme, which does not sign it", () => {
    const delivery = signed();
    const sandboxCert =
      "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42";
    const hmac = {
      ...asDelivery(delivery),
      headers: { ...delivery.headers, "paypal-cert-url": sandboxCert },
    };
    expect(
      diagnosis.diagnoseVerificationFailure(
        asPostback(delivery, {
          certUrl: sandboxCert,
          webhookId: "WH-MOCK-EP-ANOTHER",
        }),
        hmac,
      ),
    ).toBe("signature-mismatch");
  });

  it("picks the delivery that carried the transmission id over an older one", () => {
    const older = { ...asDelivery(signed()), attempts: [] };
    const carrier = asDelivery(signed());
    const id = carrier.attempts[0]?.transmissionId ?? "";
    expect(diagnosis.pickDelivery([older, carrier], id)).toBe(carrier);
    expect(diagnosis.pickDelivery([older], id)).toBe(older);
    expect(diagnosis.pickDelivery([], id)).toBeNull();
  });
});

// ─── The emulator's answer ───────────────────────────────────────────────────

describe("verify-webhook-signature's answer", () => {
  it("answers SUCCESS byte for byte as before, with no reason header", async () => {
    const delivery = await stored();
    const res = await verify(delivery.postback);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toBe('{"verification_status":"SUCCESS"}');
    expect(res.headers).toBeUndefined();
  });

  it("answers FAILURE with PayPal's body and the reason in a header", async () => {
    const delivery = await stored();
    const res = await verify({ ...delivery.postback, webhook_id: "WH-OTHER" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toBe('{"verification_status":"FAILURE"}');
    expect(res.headers).toEqual({
      [VERIFICATION_REASON_HEADER]: "webhook-id-mismatch",
    });
  });

  it("answers a missing field with the 400 it always did, no header and no stamp", async () => {
    const delivery = await stored();
    const { webhook_id: _dropped, ...missing } = delivery.postback;
    const res = await verify(missing);
    expect(res.status).toBe(400);
    expect(res.headers?.[VERIFICATION_REASON_HEADER]).toBeUndefined();
    expect(await stampOf(delivery.id)).toBeNull();
  });
});

// ─── Stamping ────────────────────────────────────────────────────────────────

describe("the stamp on the delivery the handler asked about", () => {
  it("stamps verified, then failed with its reason, then verified again: the latest wins", async () => {
    const delivery = await stored();

    await verify(delivery.postback);
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "verified",
      reason: null,
    });

    await verify({ ...delivery.postback, transmission_sig: "AAAA" });
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "failed",
      reason: "signature-mismatch",
    });

    await verify(delivery.postback);
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "verified",
      reason: null,
    });
  });

  it("stamps nothing for an in-process call, a PayPal Emulator sender or a transmission id no forward carried", async () => {
    const delivery = await stored();
    await handlers.handleEmulatorRequest("POST", VERIFY, delivery.postback);
    await verify(delivery.postback, { [ORIGIN_HEADER]: "explorer" });
    expect(await stampOf(delivery.id)).toBeNull();

    // Stored, but never forwarded: no attempt carried its id.
    const unsent = await stored({ statuses: [] });
    await verify(unsent.postback);
    expect(await stampOf(unsent.id)).toBeNull();
  });

  it("parks the verdict on a forward still on the wire, and lands it with the attempt", async () => {
    const delivery = signed();
    const tampered = await (async () => {
      // The handler verifies before it answers: the row does not exist yet.
      vi.stubGlobal("fetch", async () => {
        const res = await verify({
          ...delivery.postback,
          webhook_event: Object.fromEntries(
            Object.entries(
              delivery.postback.webhook_event as Record<string, unknown>,
            ).reverse(),
          ),
        });
        return new Response(JSON.stringify(res.headers ?? {}), {
          status: 200,
        });
      });
      try {
        return await forward.forwardToApp(
          FORWARD_URL,
          delivery.headers,
          delivery.rawBody,
        );
      } finally {
        vi.unstubAllGlobals();
      }
    })();

    // Diagnosed against the forward in flight, not "unknown-event".
    expect(JSON.parse(tampered.attempt.response?.body ?? "{}")).toEqual({
      [VERIFICATION_REASON_HEADER]: "body-modified",
    });
    expect(tampered.attempt.handlerVerification).toMatchObject({
      state: "failed",
      reason: "body-modified",
    });
    // Still findable until the store writes the attempt, and released then.
    expect(forward.inFlightForward(delivery.id)?.settled).toBe(true);

    await store.addEvent({
      id: delivery.id,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-10-29T10:00:00.000Z",
      headers: delivery.headers,
      rawBody: delivery.rawBody,
      forwarded: true,
      attempts: [tampered.attempt],
      origin: "local",
    });
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "failed",
      reason: "body-modified",
    });
    // The verdict moved to the row; the attempt itself does not keep it.
    const row = await store.getEvent(delivery.id);
    expect(row?.attempts[0]?.handlerVerification).toBeUndefined();
  });

  it("lands the verdict of a fast-ack handler that verifies after answering, before the row is written", async () => {
    const delivery = signed();
    // Answers 2xx at once, then verifies: the res.end(); await verify() shape.
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    const result = await (async () => {
      try {
        return await forward.forwardToApp(
          FORWARD_URL,
          delivery.headers,
          delivery.rawBody,
        );
      } finally {
        vi.unstubAllGlobals();
      }
    })();
    expect(result.attempt.handlerVerification).toBeUndefined();

    // The gap: the forward resolved, the caller has not stored anything yet.
    const reordered = await verify({
      ...delivery.postback,
      webhook_event: Object.fromEntries(
        Object.entries(
          delivery.postback.webhook_event as Record<string, unknown>,
        ).reverse(),
      ),
    });
    // Diagnosed against the parked forward, not "unknown-event".
    expect(reordered.headers).toEqual({
      [VERIFICATION_REASON_HEADER]: "body-modified",
    });
    const ok = await verify(delivery.postback);
    expect(JSON.stringify(ok.body)).toBe('{"verification_status":"SUCCESS"}');
    expect(forward.inFlightForward(delivery.id)?.verdict).toMatchObject({
      state: "verified",
    });

    await store.addEvent({
      id: delivery.id,
      type: "PAYMENT.CAPTURE.COMPLETED",
      receivedAt: "2026-10-29T10:00:00.000Z",
      headers: delivery.headers,
      rawBody: delivery.rawBody,
      forwarded: true,
      attempts: [result.attempt],
      origin: "local",
    });
    // The latest postback, parked in the gap, landed with the attempt.
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "verified",
      reason: null,
    });
    expect(forward.inFlightForward(delivery.id)).toBeUndefined();

    // After the release a postback stamps the stored row directly.
    await verify({ ...delivery.postback, transmission_sig: "AAAA" });
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "failed",
      reason: "signature-mismatch",
    });
  });

  it("drops a forward whose attempt is never stored once the forward timeout has passed", async () => {
    const delivery = signed();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", async () => new Response("ok", { status: 200 }));
    try {
      await forward.forwardToApp(
        FORWARD_URL,
        delivery.headers,
        delivery.rawBody,
      );
      expect(forward.inFlightForward(delivery.id)).toBeDefined();
      vi.advanceTimersByTime(forward.FORWARD_TIMEOUT_MS - 1);
      expect(forward.inFlightForward(delivery.id)).toBeDefined();
      vi.advanceTimersByTime(1);
      expect(forward.inFlightForward(delivery.id)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

// ─── The certificate fetch ───────────────────────────────────────────────────

describe("a certificate fetch as self-verification", () => {
  const certPath = () => [
    "v1",
    "notifications",
    "certs",
    cert.signingMaterial().certId,
  ];

  it("is not noted for an unknown id, an in-process read or a fetch PayPal Emulator sent itself", async () => {
    const missing = await handlers.handleEmulatorRequest(
      "GET",
      ["v1", "notifications", "certs", "CERT-deadbeef-deadbeef-deadbeef"],
      {},
      new URLSearchParams(),
      { headers: new Headers() },
    );
    expect(missing.status).toBe(404);
    const inProcess = await handlers.handleEmulatorRequest(
      "GET",
      certPath(),
      {},
    );
    expect(inProcess.status).toBe(200);
    // An API Explorer send, as the proxy passes it on: served, not noted.
    const explorer = await handlers.handleEmulatorRequest(
      "GET",
      certPath(),
      {},
      new URLSearchParams(),
      { headers: new Headers({ [ORIGIN_HEADER]: "explorer" }) },
    );
    expect(explorer.status).toBe(200);
    expect(explorer.body).toBe(cert.signingMaterial().certPem);
    expect(await store.readWebhookCertFetchedAt()).toBeNull();
  });

  it("is noted for an HTTP fetch of the current id, with no token", async () => {
    const res = await handlers.handleEmulatorRequest(
      "GET",
      certPath(),
      {},
      new URLSearchParams(),
      { headers: new Headers() },
    );
    expect(res.status).toBe(200);
    expect(await store.readWebhookCertFetchedAt()).not.toBeNull();
  });

  it("stamps self-verified on a 2xx attempt whose window holds the fetch, and nothing else", async () => {
    const fetchedAt = Date.parse((await store.readWebhookCertFetchedAt())!);
    const attempt = async (status: number, answeredAt: number) => {
      const delivery = await stored({ statuses: [] });
      await store.addAttempt(delivery.id, {
        timestamp: new Date(answeredAt).toISOString(),
        targetUrl: FORWARD_URL,
        status,
        latencyMs: 50,
        transmissionId: delivery.id,
        trigger: "delivery",
      });
      return stampOf(delivery.id);
    };

    expect(await attempt(200, fetchedAt + 10)).toMatchObject({
      state: "self-verified",
      at: new Date(fetchedAt).toISOString(),
      reason: null,
    });
    expect(await attempt(500, fetchedAt + 10)).toBeNull();
    expect(await attempt(200, fetchedAt - 100)).toBeNull();
  });

  it("never replaces a postback verdict", async () => {
    const delivery = await stored({ statuses: [] });
    await store.addAttempt(delivery.id, {
      timestamp: new Date().toISOString(),
      targetUrl: FORWARD_URL,
      status: 200,
      latencyMs: 5,
      transmissionId: delivery.id,
      trigger: "delivery",
    });
    await verify(delivery.postback);
    const fetchedAt = Date.parse((await store.readWebhookCertFetchedAt())!);
    await store.addAttempt(delivery.id, {
      timestamp: new Date(fetchedAt + 10).toISOString(),
      targetUrl: FORWARD_URL,
      status: 200,
      latencyMs: 50,
      transmissionId: delivery.id,
      trigger: "retry",
    });
    expect(await stampOf(delivery.id)).toMatchObject({ state: "verified" });
  });
});

// ─── Through the recording proxy ─────────────────────────────────────────────

describe("through the recording proxy", () => {
  beforeAll(async () => {
    const { getApiBase } = await import("@/lib/env");
    const base = await getApiBase();
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.startsWith(`${base}/`)) {
          throw new Error(`Nothing in this suite answers ${url}`);
        }
        const headers = new Headers(init.headers);
        headers.set("host", new URL(url).host);
        return emulator.POST(
          new Request(url, {
            method: "POST",
            headers,
            ...(init.body ? { body: init.body } : {}),
          }),
        );
      },
    );
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  async function proxiedVerify(
    body: Record<string, unknown>,
    extra: Record<string, string> = {},
  ) {
    const res = await proxy.POST(
      loopbackRequest(
        "/api/paypal/v1/notifications/verify-webhook-signature",
        "POST",
        {
          headers: {
            authorization: bearer,
            "content-type": "application/json",
            ...extra,
          },
          body: JSON.stringify(body),
        },
      ),
    );
    const row = await logs.getApiLogById(res.headers.get(LOG_ID_HEADER) ?? "");
    return { res, row };
  }

  it("passes the reason back and records it on the API Requests row", async () => {
    const delivery = await stored();
    const reordered = Object.fromEntries(
      Object.entries(
        delivery.postback.webhook_event as Record<string, unknown>,
      ).reverse(),
    );

    const ok = await proxiedVerify(delivery.postback);
    expect(await ok.res.text()).toBe('{"verification_status":"SUCCESS"}');
    expect(ok.res.headers.get(VERIFICATION_REASON_HEADER)).toBeNull();
    expect(
      ok.row?.responseHeaders?.[VERIFICATION_REASON_HEADER],
    ).toBeUndefined();

    const failed = await proxiedVerify({
      ...delivery.postback,
      webhook_event: reordered,
    });
    expect(await failed.res.text()).toBe('{"verification_status":"FAILURE"}');
    expect(failed.res.headers.get(VERIFICATION_REASON_HEADER)).toBe(
      "body-modified",
    );
    expect(failed.row?.responseHeaders?.[VERIFICATION_REASON_HEADER]).toBe(
      "body-modified",
    );
    expect(await stampOf(delivery.id)).toMatchObject({
      state: "failed",
      reason: "body-modified",
    });
  });

  it("passes PayPal Emulator's own sender on to the emulator, which then stamps nothing", async () => {
    const delivery = await stored();
    const { res } = await proxiedVerify(delivery.postback, {
      [ORIGIN_HEADER]: "workflow",
    });
    expect(await res.text()).toBe('{"verification_status":"SUCCESS"}');
    expect(await stampOf(delivery.id)).toBeNull();
  });

  describe("on the sandbox target", () => {
    /** PayPal's answer, for the one verify call the case makes. */
    async function sandboxVerify(
      body: Record<string, unknown>,
      answer: "SUCCESS" | "FAILURE",
      extra: Record<string, string> = {},
    ) {
      target.sandbox = true;
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(JSON.stringify({ verification_status: answer }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      try {
        return await proxiedVerify(body, extra);
      } finally {
        target.sandbox = false;
        vi.unstubAllGlobals();
      }
    }

    it("stamps PayPal's verdict on the delivery a handler's call names, with no reason", async () => {
      const delivery = await stored();
      const { res, row } = await sandboxVerify(delivery.postback, "FAILURE");
      expect(await res.text()).toBe('{"verification_status":"FAILURE"}');
      expect(res.headers.get(VERIFICATION_REASON_HEADER)).toBeNull();
      expect(row?.target).toBe("sandbox");
      expect(await stampOf(delivery.id)).toMatchObject({
        state: "failed",
        reason: null,
      });
    });

    it("stamps nothing for PayPal Emulator's own sender", async () => {
      const delivery = await stored();
      await sandboxVerify(delivery.postback, "SUCCESS", {
        [ORIGIN_HEADER]: "explorer",
      });
      expect(await stampOf(delivery.id)).toBeNull();
    });
  });
});

// ─── The reset ───────────────────────────────────────────────────────────────

describe("the reset", () => {
  it("forgets the certificate fetch with the deliveries it was about", async () => {
    expect(await store.readWebhookCertFetchedAt()).not.toBeNull();
    await sync.resetAllPayPalEmulatorData();
    expect(await store.readWebhookCertFetchedAt()).toBeNull();
  });
});
