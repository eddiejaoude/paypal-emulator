/**
 * An emulated webhook whose delivery cannot be written to the event feed
 * (#869).
 *
 * The emulated action already succeeded and the delivery is its side
 * effect, so a store fault must not change the caller's answer. It used to
 * be discarded with `.catch(() => undefined)`, which left a delivery missing
 * from the feed with nothing anywhere saying why. Now it is logged by event
 * id and type, never with the body (which carries the buyer's email and the
 * amounts).
 *
 * The store writes reject on demand and the forward to the developer's app
 * is stubbed, so nothing here touches the network.
 */
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { tempDataDir } from "../support/temp-data-dir";
import type * as WebhookStoreModule from "@/lib/webhook-store";
import type * as ForwardModule from "@/lib/forward";
import type * as EventsModule from "@/lib/emulator/events";
import type { EmulatorResource } from "@/lib/emulator/events";
import { WEBHOOK_EVENTS } from "@/types";

const h = vi.hoisted(() => ({ failWrites: false, failForward: false }));

vi.mock("@/lib/webhook-store", async (importOriginal) => {
  const actual = await importOriginal<typeof WebhookStoreModule>();
  const busy = new Error("SQLITE_BUSY: database is locked");
  return {
    ...actual,
    addEvent: (...args: Parameters<typeof actual.addEvent>) =>
      h.failWrites ? Promise.reject(busy) : actual.addEvent(...args),
    addAttempt: (...args: Parameters<typeof actual.addAttempt>) =>
      h.failWrites ? Promise.reject(busy) : actual.addAttempt(...args),
  };
});

vi.mock("@/lib/forward", async (importOriginal) => {
  const actual = await importOriginal<typeof ForwardModule>();
  return {
    ...actual,
    // The developer's app accepted the delivery, unless the test says the
    // forward itself blew up.
    forwardToApp: async (
      targetUrl: string,
    ): Promise<ForwardModule.ForwardResult> => {
      if (h.failForward) throw new Error("forward exploded");
      return {
        ok: true,
        status: 200,
        timedOut: false,
        attempt: {
          timestamp: new Date().toISOString(),
          targetUrl,
          status: 200,
          latencyMs: 1,
        },
      };
    },
  };
});

tempDataDir("webhook-store-failures", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let events: typeof EventsModule;

// Imported here, not at the top, so the events module arrives after
// tempDataDir has pointed PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory (the same pattern as tests/unit/emulator-route-failsafe.test.ts).
beforeAll(async () => {
  events = await import("@/lib/emulator/events");
});

afterEach(() => {
  h.failWrites = false;
  h.failForward = false;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const FORWARD_URL = "http://127.0.0.1:4599/hooks/paypal";
const STORE_WARNING = "[paypal-emulator] emulated webhook could not be stored";
/** Something only the delivery body carries, so a log line holding it leaked the body. */
const BODY_MARKER = "body-marker-buyer@example.com";

const resource: EmulatorResource = {
  id: "I-STOREFAIL0001",
  type: "subscription",
  amount: 29,
  currency: "USD",
  customer: BODY_MARKER,
  planId: "P-STOREFAIL",
  planName: "Store Fail Plan",
  status: "ACTIVE",
};

function silenceWarn(): MockInstance<typeof console.warn> {
  return vi.spyOn(console, "warn").mockImplementation(() => undefined);
}

/** Every argument of every warning, flattened, for the "no body" check. */
function logged(warn: MockInstance<typeof console.warn>): string {
  return warn.mock.calls
    .flat()
    .map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg)))
    .join("\n");
}

describe("an emulated webhook that cannot be stored", () => {
  it.each([
    ["with no forward target", ""],
    ["when it is forwarded to the app", FORWARD_URL],
  ])(
    "emitWebhook logs the event id and type when the delivery cannot be stored, %s",
    async (_label, forwardUrl) => {
      vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", forwardUrl);
      const warn = silenceWarn();
      h.failWrites = true;

      const outcome = await events.emitWebhook(
        WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
        resource,
      );

      // The caller's answer is what it would have been with a working store.
      if (forwardUrl) {
        expect(outcome).toMatchObject({ ok: true, targetUrl: FORWARD_URL });
      } else {
        expect(outcome).toBeNull();
      }
      const stored = warn.mock.calls.filter(
        (args) => args[0] === STORE_WARNING,
      );
      expect(stored).toHaveLength(1);
      expect(stored[0]?.[1]).toEqual({
        eventId: expect.stringMatching(/^WH-/),
        eventType: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      });
      expect(stored[0]?.[2]).toBeInstanceOf(Error);
      if (outcome)
        expect(stored[0]?.[1]).toMatchObject({ eventId: outcome.eventId });
      expect(logged(warn)).not.toContain(BODY_MARKER);
    },
  );

  it("resendWebhookDelivery logs when the attempt cannot be stored", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", FORWARD_URL);
    const warn = silenceWarn();
    h.failWrites = true;
    const rawBody = JSON.stringify({
      id: "WH-RESEND-STOREFAIL",
      event_type: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      resource: { subscriber: { email_address: BODY_MARKER } },
    });

    const outcome = await events.resendWebhookDelivery(
      "WH-RESEND-STOREFAIL",
      WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      rawBody,
    );

    expect(outcome).toMatchObject({
      ok: true,
      status: 200,
      eventId: "WH-RESEND-STOREFAIL",
      targetUrl: FORWARD_URL,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      STORE_WARNING,
      {
        eventId: "WH-RESEND-STOREFAIL",
        eventType: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
      },
      expect.any(Error),
    );
    expect(logged(warn)).not.toContain(BODY_MARKER);
  });

  it("fireWebhook logs a rejected emitWebhook", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", FORWARD_URL);
    const warn = silenceWarn();
    h.failForward = true;

    // Fire-and-forget: it returns before the delivery settles.
    events.fireWebhook(WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED, resource);

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[paypal-emulator] emulated webhook could not be fired",
        {
          eventType: WEBHOOK_EVENTS.SUBSCRIPTION_ACTIVATED,
          resourceId: resource.id,
        },
        expect.any(Error),
      ),
    );
    expect(logged(warn)).not.toContain(BODY_MARKER);
  });
});
