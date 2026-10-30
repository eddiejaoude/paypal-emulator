/**
 * The first-session card's ticks and its dismissal (lib/first-session.ts,
 * #1027), against a real store in a throwaway data dir.
 *
 * One install walked from a fresh offline start to all five rows done, in
 * order, because each acceptance criterion is a claim about what does NOT
 * tick as much as what does: the seeded samples, the credential test, a call
 * PayPal Emulator sent itself (#1052), an example-store recording and a
 * handler's FAILURE all leave the developer's rows alone, and each of those
 * is asserted before the thing that should tick arrives.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { tempDataDir, TEST_PROFILE_ID } from "../support/temp-data-dir";
import { setStoredProfiles, testProfile } from "../support/credential-profiles";
import {
  PAYPAL_EMULATOR_ORIGINS,
  type PayPalEmulatorOrigin,
} from "@/lib/proxy-headers";
import { SET_FORWARD_TARGET_NEXT_STEP } from "@/lib/mode-copy";

// The dismiss action refuses a non-local caller (assertLocalRequest), which
// reads a Host from the request context: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const dir = tempDataDir("first-session", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// Deferred, not static: every store module under test reads the data dir,
// and tempDataDir() has to have pointed PAYPAL_EMULATOR_DATA_DIR at this file's
// throwaway copy first (tests/support/temp-data-dir.ts). The restart case
// below re-imports for the same reason a restart re-reads the file.
const {
  firstSessionForRender,
  firstSessionSteps,
  isFirstSessionDismissed,
  readFirstSessionFacts,
} = await import("@/lib/first-session");
const { addApiLog } = await import("@/lib/api-log-store");
const { startRecording, saveRecording } = await import("@/lib/journey-store");
const { ensureOfflineSeed } = await import("@/lib/emulator/seed");
const { getDb } = await import("@/lib/db");
const { ACTIVE_PROFILE_KEY, FORWARD_URL_KEY, setConfig } =
  await import("@/lib/state-store");
const { CONNECTION_TEST_LOG_ID_PREFIX } = await import("@/lib/error-groups");
const { MOCK_EVENT_ID_PREFIX, MOCK_REQUEST_ID_PREFIX } =
  await import("@/lib/sample-ids");
const {
  addAttempt,
  addEvent,
  recordHandlerVerification,
  recordWebhookCertFetch,
} = await import("@/lib/webhook-store");
const { WEBHOOK_CERT_FETCHED_KEY } = await import("@/lib/db");
const { dismissFirstSessionCard } = await import("@/app/actions/first-session");

let clock = 0;

/** One recorded call, as the proxy or the credential test writes it. */
async function recordCall(
  id: string,
  sessionId?: string,
  origin?: PayPalEmulatorOrigin,
): Promise<void> {
  clock += 1;
  await addApiLog({
    id,
    method: "GET",
    path: "/v1/reporting/balances",
    status: 200,
    durationMs: 40,
    target: "emulator",
    requestHeaders: {},
    requestBody: "",
    responseBody: "{}",
    resourceRefs: [],
    createdAt: new Date(Date.UTC(2026, 0, 1, 12, 0, clock)).toISOString(),
    ...(sessionId ? { sessionId } : {}),
    ...(origin ? { origin } : {}),
  });
}

/** A saved journey from `source`, with one call its recording captured. */
async function saveJourneyFrom(
  source: "app" | "example" | "testlab",
): Promise<void> {
  const open = await startRecording(source);
  await recordCall(`req-${source}-journey`, open.recordingId);
  await saveRecording(open.id);
}

/**
 * One delivery stored the way the forward path stores it: the row first,
 * then each attempt through addAttempt, which is what sets `forwarded` on a
 * 2xx.
 */
async function deliver(
  id: string,
  statuses: readonly (number | null)[],
  faultCase?: "receiver-timeout" | "tampered-body" | "invalid-signature",
  transmissionId?: string,
): Promise<void> {
  clock += 1;
  const at = new Date(Date.UTC(2026, 0, 1, 13, 0, clock)).toISOString();
  await addEvent({
    id,
    type: "PAYMENT.CAPTURE.COMPLETED",
    receivedAt: at,
    forwarded: false,
    attempts: [],
    headers: {},
    rawBody: JSON.stringify({
      id: `WH-EVT-${id}`,
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: `CAP-${id}` },
    }),
    origin: "local",
    ...(faultCase ? { faultCase } : {}),
  });
  for (const status of statuses) {
    await addAttempt(id, {
      timestamp: at,
      targetUrl: "http://localhost:3000/api/webhooks/paypal",
      status,
      latencyMs: 5,
      ...(status === null
        ? { error: "connect ECONNREFUSED 127.0.0.1:3000" }
        : {}),
      trigger: "delivery",
      ...(transmissionId ? { transmissionId } : {}),
    });
  }
}

async function doneSteps(): Promise<string[]> {
  const steps = firstSessionSteps(await readFirstSessionFacts());
  return steps.filter((step) => step.done).map((step) => step.id);
}

async function stepDetail(id: string): Promise<string> {
  const steps = firstSessionSteps(await readFirstSessionFacts());
  const step = steps.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`no ${id} step`);
  return step.detail;
}

async function count(sql: string): Promise<number> {
  const db = await getDb();
  const result = await db.execute(sql);
  return Number(result.rows[0]?.count ?? 0);
}

describe("the first session card", () => {
  it("shows with zero ticks on a fresh offline start, seeded samples included", async () => {
    await ensureOfflineSeed();
    // Not vacuous: the seed really wrote sample requests and deliveries.
    expect(
      await count(
        `SELECT COUNT(*) AS count FROM api_logs WHERE id LIKE '${MOCK_REQUEST_ID_PREFIX}%'`,
      ),
    ).toBeGreaterThan(0);
    expect(
      await count(`SELECT COUNT(*) AS count FROM webhook_events`),
    ).toBeGreaterThan(0);

    expect(await doneSteps()).toEqual([]);
    const rendered = await firstSessionForRender();
    expect(rendered?.map((step) => step.id)).toEqual([
      "connect",
      "record",
      "forward",
      "sandbox",
      "verify",
    ]);
    expect(await stepDetail("verify")).toBe(
      "Verify one delivery in your handler, by postback or with the signing certificate.",
    );
  });

  it("never ticks Verify a webhook for a seeded sample or a FAILURE, and says where the FAILURE is", async () => {
    // A sample stamped verified is still a sample.
    const sample = `${MOCK_EVENT_ID_PREFIX}VERIFY-1`;
    await deliver(sample, [500], undefined, sample);
    expect(
      await recordHandlerVerification({
        transmissionId: sample,
        eventId: `WH-EVT-${sample}`,
        verdict: "verified",
        reason: null,
      }),
    ).toBe(true);
    expect(await doneSteps()).toEqual([]);

    // A Test Lab fault test's FAILURE is the correct answer, and its
    // verified stamp no proof about real deliveries: neither moves the row.
    await deliver("WH-MOCK-VERIFY-FAULT", [500], "tampered-body", "TX-FAULT");
    await recordHandlerVerification({
      transmissionId: "TX-FAULT",
      eventId: "WH-EVT-WH-MOCK-VERIFY-FAULT",
      verdict: "failed",
      reason: "fault-case",
    });
    expect(await stepDetail("verify")).toBe(
      "Verify one delivery in your handler, by postback or with the signing certificate.",
    );
    await deliver(
      "WH-MOCK-VERIFY-FAULT-OK",
      [500],
      "invalid-signature",
      "TX-FAULT-OK",
    );
    await recordHandlerVerification({
      transmissionId: "TX-FAULT-OK",
      eventId: "WH-EVT-WH-MOCK-VERIFY-FAULT-OK",
      verdict: "verified",
      reason: null,
    });
    expect(await doneSteps()).toEqual([]);

    await deliver("WH-MOCK-VERIFY-FAILED", [500], undefined, "TX-FAILED");
    expect(
      await recordHandlerVerification({
        transmissionId: "TX-FAILED",
        eventId: "WH-EVT-WH-MOCK-VERIFY-FAILED",
        verdict: "failed",
        reason: "body-modified",
      }),
    ).toBe(true);
    expect(await doneSteps()).toEqual([]);
    expect(await stepDetail("verify")).toBe(
      "Your handler called verify-webhook-signature and got FAILURE. Open the delivery to see why.",
    );
  });

  it("does not tick Connect for the credential test alone", async () => {
    await recordCall(`${CONNECTION_TEST_LOG_ID_PREFIX}${Date.now()}`);
    expect(await doneSteps()).toEqual([]);
  });

  it("does not tick Connect for a call PayPal Emulator sent itself", async () => {
    // The API Explorer, a replay, a workflow run, a Test Lab scenario and
    // the example store all reach the proxy, and none of them is the app.
    for (const origin of PAYPAL_EMULATOR_ORIGINS) {
      await recordCall(`req-paypal-emulator-${origin}`, undefined, origin);
    }
    expect(await doneSteps()).toEqual([]);
    expect(await stepDetail("connect")).toBe(
      "Send one request from your app through PayPal Emulator's proxy. Sample requests, the credential test and calls PayPal Emulator sends itself, such as from the API Explorer, do not count.",
    );
  });

  it("does not claim the app for an example-store or Test Lab journey", async () => {
    await saveJourneyFrom("example");
    // Neither the journey nor the call its recording captured is the app's.
    expect(await doneSteps()).toEqual([]);
    expect(await stepDetail("record")).toBe(
      "Only example store recordings are saved so far. They prove PayPal Emulator and PayPal, not your app, so record one from your application.",
    );

    await saveJourneyFrom("testlab");
    expect(await doneSteps()).toEqual([]);
    expect(await stepDetail("record")).toBe(
      "Only example store and Test Lab recordings are saved so far. They prove PayPal Emulator and PayPal, not your app, so record one from your application.",
    );
  });

  it("ticks Connect on one call from the app through the proxy", async () => {
    await recordCall("req-from-the-app");
    expect(await doneSteps()).toEqual(["connect"]);
  });

  it("ticks Record a journey on a journey saved from the application", async () => {
    await saveJourneyFrom("app");
    expect(await doneSteps()).toEqual(["connect", "record"]);
  });

  it("does not tick Forward webhooks on a forward target alone", async () => {
    await setConfig(
      FORWARD_URL_KEY,
      "http://localhost:3000/api/webhooks/paypal",
    );
    expect(await doneSteps()).toEqual(["connect", "record"]);
    expect(await stepDetail("forward")).toBe(
      "A forward target is set. This ticks when your handler answers 2xx to a delivery: send one from the Test Lab.",
    );
  });

  it("does not tick Forward webhooks for a sample, a fault test or a forward nothing answered", async () => {
    // Not vacuous: the seed's samples really are stored as forwarded.
    expect(
      await count(
        `SELECT COUNT(*) AS count FROM webhook_events
          WHERE forwarded = 1 AND id LIKE '${MOCK_EVENT_ID_PREFIX}%'`,
      ),
    ).toBeGreaterThan(0);

    await deliver("WH-MOCK-FAULT-1", [200], "receiver-timeout");
    await deliver("WH-MOCK-UNANSWERED-1", [null, null]);
    expect(
      await count(
        `SELECT COUNT(*) AS count FROM webhook_events
          WHERE forwarded = 1 AND id = 'WH-MOCK-FAULT-1'`,
      ),
    ).toBe(1);
    expect(await doneSteps()).toEqual(["connect", "record"]);
  });

  it("ticks Forward webhooks once the handler accepts a real delivery", async () => {
    await deliver("WH-MOCK-ACCEPTED-1", [null, 200]);
    expect(await doneSteps()).toEqual(["connect", "record", "forward"]);
    expect(await stepDetail("forward")).toBe(
      "Your handler has accepted a delivery from PayPal Emulator.",
    );

    // Clearing the target unticks it: nowhere to deliver the next one.
    await setConfig(FORWARD_URL_KEY, "");
    expect(await doneSteps()).toEqual(["connect", "record"]);
    expect(await stepDetail("forward")).toBe(SET_FORWARD_TARGET_NEXT_STEP);

    await setConfig(
      FORWARD_URL_KEY,
      "http://localhost:3000/api/webhooks/paypal",
    );
    expect(await doneSteps()).toEqual(["connect", "record", "forward"]);
  });

  it("ticks the sandbox app on the next read", async () => {
    await setStoredProfiles([testProfile()]);
    expect(await doneSteps()).toEqual([
      "connect",
      "record",
      "forward",
      "sandbox",
    ]);
  });

  it("ticks Verify a webhook on a certificate fetch alone", async () => {
    await recordWebhookCertFetch();
    expect(await doneSteps()).toEqual([
      "connect",
      "record",
      "forward",
      "sandbox",
      "verify",
    ]);
    expect(await stepDetail("verify")).toBe(
      "Your handler has verified a delivery from PayPal Emulator.",
    );

    // Forgotten again, so the next case proves the postback on its own.
    const db = await getDb();
    await db.execute({
      sql: `DELETE FROM paypal_emulator_config WHERE key = ?`,
      args: [WEBHOOK_CERT_FETCHED_KEY],
    });
    expect(await doneSteps()).not.toContain("verify");
  });

  it("ticks Verify a webhook on one real delivery the handler verified", async () => {
    await deliver("WH-MOCK-VERIFY-OK", [200], undefined, "TX-OK");
    await recordHandlerVerification({
      transmissionId: "TX-OK",
      eventId: "WH-EVT-WH-MOCK-VERIFY-OK",
      verdict: "verified",
      reason: null,
    });
    expect(await doneSteps()).toEqual([
      "connect",
      "record",
      "forward",
      "sandbox",
      "verify",
    ]);
  });

  it("stays dismissed across a profile switch and a restart", async () => {
    expect(await isFirstSessionDismissed()).toBe(false);
    await expect(dismissFirstSessionCard()).resolves.toEqual({
      success: true,
    });
    expect(await firstSessionForRender()).toBeNull();

    // On disk in state.json, the one file every profile shares.
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as {
      config: Record<string, string>;
    };
    expect(state.config.first_session_dismissed).toBe("true");

    // A second app, selected: the dismissal is not per profile.
    await setStoredProfiles([
      testProfile(),
      testProfile({ id: "second-app", label: "Second app" }),
    ]);
    await setConfig(ACTIVE_PROFILE_KEY, "second-app");
    expect(await isFirstSessionDismissed()).toBe(true);
    await setConfig(ACTIVE_PROFILE_KEY, TEST_PROFILE_ID);

    // A restart: fresh modules reading the same file.
    vi.resetModules();
    const restarted = await import("@/lib/first-session");
    expect(await restarted.isFirstSessionDismissed()).toBe(true);
    expect(await restarted.firstSessionForRender()).toBeNull();
  });
});
