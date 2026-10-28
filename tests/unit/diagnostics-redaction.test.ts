/**
 * Adversarial tests for the diagnostic bundle.
 *
 * The bundle's promise is narrow and absolute: a developer can hand the file
 * to a stranger. So these tests do not check that redaction was *attempted* —
 * they plant real-shaped secrets in EVERY table the bundle reads from, in the
 * fields that actually carry them (raw bodies, headers, a URL's userinfo, a
 * query string, an error message quoting a failed request), build the bundle
 * through the production path, and assert the serialised bytes contain none
 * of them. A leak fails here, not in a support inbox.
 *
 * The planted values are sentinels: each is unique, so an assertion failure
 * names exactly which source got through.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type { DiagnosticBundle, DiagnosticSources } from "@/lib/diagnostics";
import type { ApiLogEntry } from "@/lib/api-log-store";
import type { ReceivedEvent } from "@/lib/webhook-store";
import type { SyncRun } from "@/lib/sync-store";
import type { HealthCheck } from "@/types";
import type { PaymentTransaction, Subscriber } from "@/types";
import { at } from "../support/at";
// A static import, unlike every other module here: lib/scrub is a pure leaf
// with no data-dir or environment dependency, so it needs no deferral.
import { REDACTED, scrub } from "@/lib/scrub";

tempDataDir("diagnostics", { environment: "offline" });
const CLIENT_SECRET = "EOssrtBQ7SUPERSECRETclientsecretvalue0001xyz";
const BEARER = "A21AAJ00SUPERSECRETaccesstoken00000000000000000000000000000000";
const COOKIE = "paypal_emulator_session=SUPERSECRETcookievalue0001";
const CARD = "4111111111111111";
const CVV = "737";
const PAYER_EMAIL = "jane.doe@email.com";
const ADDRESS = "221B Baker Street, London NW1 6XE";

/** Credentials PayPal Emulator must never echo, whatever field they arrived in. */
const SENTINELS = [
  CLIENT_SECRET,
  BEARER,
  "SUPERSECRETcookievalue0001",
  CARD,
  PAYER_EMAIL,
  ADDRESS,
];

/**
 * A forward target with credentials in its authority AND its query — the
 * health check echoes `PAYPAL_EMULATOR_FORWARD_URL` verbatim into a `detail` string,
 * which is the one place an env value reaches the bundle at all.
 */
process.env.PAYPAL_EMULATOR_FORWARD_URL = `http://admin:${CLIENT_SECRET}@localhost:3000/hooks?access_token=${BEARER}`;

/** The body PayPal actually sends — payer identity, address, the lot. */
const RAW_BODY = JSON.stringify({
  id: "WH-EVT-1",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  resource: {
    id: "CAP-1",
    payer: {
      email_address: PAYER_EMAIL,
      address: { line1: ADDRESS, postal_code: "NW1 6XE" },
    },
    payment_source: { card: { number: CARD, security_code: CVV } },
  },
});

const SECRET_HEADERS = {
  authorization: `Bearer ${BEARER}`,
  cookie: COOKIE,
  "paypal-transmission-id": "WH-EVT-1",
};

let bundle: DiagnosticBundle;
let serialized: string;

beforeAll(async () => {
  // Imported here so tempDataDir() has already set PAYPAL_EMULATOR_DATA_DIR before
  // these modules first read it. Belt and braces since #285: lib/db resolves
  // the data dir per use.
  const events = await import("@/lib/webhook-store");
  const apiLogs = await import("@/lib/api-log-store");
  const store = await import("@/lib/sync-store");
  const diagnostics = await import("@/lib/diagnostics");

  const event: ReceivedEvent = {
    id: "WH-EVT-1",
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: "2026-08-01T01:00:00.000Z",
    headers: SECRET_HEADERS,
    rawBody: RAW_BODY,
    forwarded: false,
    verification: "verified",
    origin: "tunnel",
    forwardBlockReason: null,
    attempts: [
      {
        timestamp: "2026-08-01T01:00:01.000Z",
        targetUrl: `http://admin:${CLIENT_SECRET}@localhost:3000/hooks`,
        status: null,
        latencyMs: 42,
        error: `ECONNREFUSED replaying for ${PAYER_EMAIL} with cookie: ${COOKIE}`,
      },
    ],
  };
  await events.addEvent(event);

  const log: ApiLogEntry = {
    id: "REQ-1",
    method: "POST",
    // A recorded path keeps its query string — a credential in one is stored.
    path: `/v1/oauth2/token?client_secret=${CLIENT_SECRET}&payer=${PAYER_EMAIL}`,
    status: 201,
    durationMs: 84,
    target: "emulator",
    debugId: "d1e2b3u4g5i6d",
    requestHeaders: SECRET_HEADERS,
    requestBody: RAW_BODY,
    responseBody: JSON.stringify({ access_token: BEARER, card: CARD }),
    createdAt: "2026-08-01T00:59:00.000Z",
  };
  await apiLogs.addApiLog(log);

  const run: SyncRun = {
    id: "RUN-1",
    startedAt: "2026-08-01T00:00:00.000Z",
    finishedAt: "2026-08-01T00:00:05.000Z",
    success: false,
    // A failure message quoting the request that failed is the classic way a
    // credential escapes a "we only store metadata" store.
    error: `401 from https://admin:${CLIENT_SECRET}@api.example.com/v1/x -H 'Authorization: Bearer ${BEARER}' -H 'Cookie: ${COOKIE}' payer=${PAYER_EMAIL} card=${CARD} address="${ADDRESS}"`,
    counts: { transactions: 3, removed: 1 },
    kind: "sync",
    trigger: "auto",
  };
  await store.addSyncRun(run);

  const payment: PaymentTransaction = {
    kind: "transaction",
    id: "TXN-1",
    transactionId: "TXN-1",
    status: "COMPLETED",
    amount: 10,
    currency: "USD",
    customer: PAYER_EMAIL,
    customerName: `Jane Doe, ${ADDRESS}`,
    createdAt: "2026-08-01T00:00:00.000Z",
  };
  await store.replacePayments([payment], "reporting", ["reporting"]);

  const subscriber: Subscriber = {
    id: "I-SUB-1",
    planId: "P-1",
    planName: "Pro",
    email: PAYER_EMAIL,
    status: "ACTIVE",
    nextBillingDate: "2026-09-01",
    price: { amount: 29, currency: "USD" },
    createdAt: "2026-08-01T00:00:00.000Z",
  };
  await store.upsertSubscriber(subscriber);

  bundle = await diagnostics.collectDiagnostics();
  serialized = JSON.stringify(bundle);
});

afterAll(() => {
  delete process.env.PAYPAL_EMULATOR_FORWARD_URL;
});

describe("the bundle built from planted sources", () => {
  it("carries none of the planted secrets, anywhere in the JSON", () => {
    for (const secret of SENTINELS) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("carries no credential vocabulary a reader could mine", () => {
    for (const marker of [
      "Bearer ",
      "bearer ",
      "client_secret",
      "access_token",
      "@email.com",
      "Cookie:",
      "cookie:",
      "security_code",
    ]) {
      expect(serialized).not.toContain(marker);
    }
  });

  it("has no slot for a raw body or a header, so none is emitted", () => {
    expect(serialized).not.toContain("rawBody");
    expect(serialized).not.toContain("headers");
    expect(serialized).not.toContain("requestBody");
    expect(serialized).not.toContain("responseBody");
    expect(serialized).not.toContain("targetUrl");
    // The payload's own vocabulary, proving the body itself never travelled.
    expect(serialized).not.toContain("payment_source");
    expect(serialized).not.toContain("email_address");
  });

  it("reports env vars as presence flags, never values", () => {
    expect(bundle.config.PAYPAL_EMULATOR_FORWARD_URL).toBe(true);
    expect(bundle.config.PAYPAL_ENVIRONMENT).toBe(false);
    for (const value of Object.values(bundle.config)) {
      expect(typeof value).toBe("boolean");
    }
  });

  it("still says enough to debug with", () => {
    expect(bundle.schemaVersion).toBe(3);
    expect(bundle.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(bundle.paypalEmulator.mode).toBe("offline");
    // The mode is not a declared variable any more, so the bundle carries the
    // two facts that actually decide it.
    expect(bundle.paypalEmulator.offlinePinned).toBe(true);
    expect(bundle.paypalEmulator.profileCount).toBe(0);
    expect(bundle.paypalEmulator.nodeVersion).toBe(process.version);

    expect(bundle.apiRequests).toHaveLength(1);
    expect(bundle.apiRequests[0]).toMatchObject({
      method: "POST",
      status: 201,
      durationMs: 84,
      debugId: "d1e2b3u4g5i6d",
    });
    // The path survives, minus the credential pair that was in its query.
    expect(at(bundle.apiRequests, 0).path).toContain("/v1/oauth2/token");

    expect(bundle.webhookDeliveries).toHaveLength(1);
    expect(bundle.webhookDeliveries[0]).toMatchObject({
      id: "WH-EVT-1",
      type: "PAYMENT.CAPTURE.COMPLETED",
      verification: "verified",
      origin: "tunnel",
      forwarded: false,
    });
    expect(at(bundle.webhookDeliveries, 0).attempts[0]).toMatchObject({
      status: null,
      latencyMs: 42,
    });

    expect(bundle.syncRuns).toHaveLength(1);
    expect(bundle.syncRuns[0]).toMatchObject({
      id: "RUN-1",
      success: false,
      kind: "sync",
      trigger: "auto",
      counts: { transactions: 3, removed: 1 },
    });
    expect(at(bundle.syncRuns, 0).error).toContain("401 from");

    expect(bundle.emulator.webhook_events).toBe(1);
    expect(bundle.emulator.api_logs).toBe(1);
    expect(bundle.emulator.synced_transactions).toBe(1);
    expect(bundle.emulator.subscribers).toBe(1);

    // A health check ran, and the one that echoes PAYPAL_EMULATOR_FORWARD_URL is
    // present with its credentials removed.
    const forward = bundle.health.find((c) => c.id === "forward-url");
    expect(forward?.status).toBe("pass");
    expect(forward?.detail).toContain("Forwarding to:");
    expect(forward?.detail).not.toContain(CLIENT_SECRET);
  });
});

describe("the get_diagnostics MCP tool", () => {
  it("returns the same redacted object the Settings export shows", async () => {
    const { TOOLS } = await import("@/lib/mcp/tools");
    const tool = TOOLS.find((t) => t.name === "get_diagnostics");
    expect(tool).toBeDefined();

    const result = (await tool!.handler({})) as DiagnosticBundle;
    expect(result.schemaVersion).toBe(3);
    expect(result.config.PAYPAL_EMULATOR_FORWARD_URL).toBe(true);
    expect(result.emulator.webhook_events).toBe(1);

    // An agent is a place a bundle can be forwarded from, so it gets the
    // redacted object too — never a privileged variant.
    const json = JSON.stringify(result);
    for (const secret of SENTINELS) {
      expect(json).not.toContain(secret);
    }
  });
});

// ─── The redactor, directly ──────────────────────────────────────────────────

/** Sources with nothing in them — each test plants only what it is about. */
function emptySources(): DiagnosticSources {
  return {
    generatedAt: "2026-08-01T00:00:00.000Z",
    version: "0.1.0",
    mode: "offline",
    offlinePinned: false,
    profileCount: 0,
    nodeVersion: "v22.0.0",
    platform: "darwin-arm64",
    env: {},
    syncRuns: [],
    health: [],
    apiRequests: [],
    webhookDeliveries: [],
    emulator: {},
  };
}

function healthCheck(detail: string): HealthCheck {
  return {
    id: "probe",
    label: "Probe",
    description: "unused",
    status: "warn",
    detail,
  };
}

describe("scrub", () => {
  it("removes credentials from a URL's authority", () => {
    expect(scrub(`https://user:${CLIENT_SECRET}@api.example.com/v1`)).toBe(
      `https://${REDACTED}@api.example.com/v1`,
    );
  });

  it("removes an auth scheme along with its token", () => {
    const out = scrub(`sent Authorization: Bearer ${BEARER} to PayPal`);
    expect(out).not.toContain(BEARER);
    expect(out).not.toContain("Bearer");
    expect(out).toContain("to PayPal");
  });

  it("removes a named credential together with its key", () => {
    for (const text of [
      `client_secret=${CLIENT_SECRET}`,
      `"access_token": "${BEARER}"`,
      `Cookie: ${COOKIE}`,
      `security_code=${CVV}`,
      `password: hunter2`,
    ]) {
      const out = scrub(text);
      expect(out).toBe("[redacted]");
    }
  });

  it("removes emails and card numbers wherever they appear", () => {
    const out = scrub(`refund for ${PAYER_EMAIL} on card 4111 1111 1111 1111`);
    expect(out).not.toContain("@email.com");
    expect(out).not.toContain("4111");
    expect(out).toContain("refund for");
  });

  it("leaves the identifiers the bundle exists to show", () => {
    const text =
      "ORD-8H21C · debug_id d1e2b3u4g5i6 · " +
      "5e2f9c1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b · 2026-08-01T00:00:00.000Z";
    expect(scrub(text)).toBe(text);
  });
});

describe("redactBundle", () => {
  it("scrubs a secret nested inside a forward attempt", async () => {
    const { redactBundle } = await import("@/lib/diagnostics");
    const sources = emptySources();
    const out = redactBundle({
      ...sources,
      webhookDeliveries: [
        {
          id: "WH-1",
          type: "X",
          receivedAt: "2026-08-01T00:00:00.000Z",
          forwarded: false,
          attempts: [
            {
              timestamp: "2026-08-01T00:00:00.000Z",
              targetUrl: "http://localhost:3000",
              status: null,
              latencyMs: 1,
              error: `refused: Authorization: Bearer ${BEARER}`,
            },
          ],
        },
      ],
    });
    const json = JSON.stringify(out);
    expect(json).not.toContain(BEARER);
    expect(json).not.toContain("Bearer");
    // Defaults fill in for a row stored before PayPal Emulator tracked these.
    expect(out.webhookDeliveries[0]).toMatchObject({
      verification: "unverified",
      origin: "unknown",
      forwardBlockReason: null,
    });
  });

  it("scrubs a health detail and drops the static description", async () => {
    const { redactBundle } = await import("@/lib/diagnostics");
    const out = redactBundle({
      ...emptySources(),
      health: [healthCheck(`Forwarding to: http://u:${CLIENT_SECRET}@h/x`)],
    });
    expect(JSON.stringify(out)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(out)).not.toContain("unused");
  });

  it("reports presence for every known variable and ignores the rest", async () => {
    const { redactBundle, DIAGNOSTIC_ENV_VARS } =
      await import("@/lib/diagnostics");
    const out = redactBundle({
      ...emptySources(),
      env: {
        // The secret-shaped value sits in a LISTED variable on purpose.
        // PAYPAL_EMULATOR_FORWARD_URL is reported on, so the last assertion below is
        // about a value the bundle had the chance to echo — a forward URL
        // with credentials in its userinfo is the real shape of that leak.
        // Carried by an unlisted variable it would prove nothing: an
        // unlisted variable is dropped whole, so the assertion would hold
        // even if every listed value were emitted verbatim.
        PAYPAL_EMULATOR_FORWARD_URL: `http://u:${CLIENT_SECRET}@localhost/hooks`,
        // Listed and set-but-empty; and one name nothing asked for.
        PAYPAL_API_BASE: "",
        SOME_OTHER_VAR: "unlisted",
      },
    });
    expect(Object.keys(out.config)).toEqual([...DIAGNOSTIC_ENV_VARS]);
    // Set → true, set-but-empty → false, unknown → not carried at all.
    expect(out.config.PAYPAL_EMULATOR_FORWARD_URL).toBe(true);
    expect(out.config.PAYPAL_API_BASE).toBe(false);
    expect(out.config.SOME_OTHER_VAR).toBeUndefined();
    // Presence, never the value: the flag above is all a listed variable
    // contributes, whatever it holds.
    expect(JSON.stringify(out)).not.toContain(CLIENT_SECRET);
  });

  it("enforces the retention limits, newest first", async () => {
    const {
      redactBundle,
      SYNC_RUN_LIMIT,
      API_REQUEST_LIMIT,
      WEBHOOK_DELIVERY_LIMIT,
      FORWARD_ATTEMPT_LIMIT,
    } = await import("@/lib/diagnostics");

    const out = redactBundle({
      ...emptySources(),
      syncRuns: Array.from({ length: SYNC_RUN_LIMIT + 5 }, (_, n) => ({
        id: `RUN-${n}`,
        startedAt: "2026-08-01T00:00:00.000Z",
        finishedAt: null,
        success: true,
        error: null,
        counts: {},
        kind: "sync" as const,
        trigger: "manual" as const,
      })),
      apiRequests: Array.from({ length: API_REQUEST_LIMIT + 5 }, (_, n) => ({
        id: `REQ-${n}`,
        method: "GET",
        path: "/v2/checkout/orders",
        status: 200,
        durationMs: 1,
        target: "emulator",
        requestHeaders: {},
        requestBody: "",
        responseBody: "",
        createdAt: "2026-08-01T00:00:00.000Z",
      })),
      webhookDeliveries: Array.from(
        { length: WEBHOOK_DELIVERY_LIMIT + 5 },
        (_, n) => ({
          id: `WH-${n}`,
          type: "X",
          receivedAt: "2026-08-01T00:00:00.000Z",
          forwarded: true,
          attempts: Array.from(
            { length: FORWARD_ATTEMPT_LIMIT + 5 },
            (_, a) => ({
              timestamp: "2026-08-01T00:00:00.000Z",
              targetUrl: "http://localhost:3000",
              status: 200,
              latencyMs: a,
            }),
          ),
        }),
      ),
    });

    expect(out.syncRuns).toHaveLength(SYNC_RUN_LIMIT);
    expect(at(out.syncRuns, 0).id).toBe("RUN-0");
    expect(out.apiRequests).toHaveLength(API_REQUEST_LIMIT);
    expect(out.webhookDeliveries).toHaveLength(WEBHOOK_DELIVERY_LIMIT);
    expect(at(out.webhookDeliveries, 0).attempts).toHaveLength(
      FORWARD_ATTEMPT_LIMIT,
    );
  });

  it("coerces foreign types instead of passing them through", async () => {
    const { redactBundle, EMULATOR_TABLES } = await import("@/lib/diagnostics");
    const out = redactBundle({
      ...emptySources(),
      apiRequests: [
        {
          id: "REQ-1",
          method: "GET",
          path: "/x",
          status: Number.NaN,
          durationMs: Number.NaN,
          target: "emulator",
          requestHeaders: {},
          requestBody: "",
          responseBody: "",
          createdAt: "2026-08-01T00:00:00.000Z",
        },
      ],
      emulator: { webhook_events: Number.NaN, not_a_table: 99 },
    });
    expect(at(out.apiRequests, 0).status).toBe(0);
    expect(at(out.apiRequests, 0).durationMs).toBe(0);
    expect(Object.keys(out.emulator)).toEqual([...EMULATOR_TABLES]);
    expect(out.emulator.webhook_events).toBe(0);
    expect(out.emulator.not_a_table).toBeUndefined();
  });
});
