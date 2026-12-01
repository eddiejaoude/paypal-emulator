/**
 * Types for @paypal-emulator/test (./index.mjs).
 *
 * The answer shapes below are the JSON the control routes document on
 * /docs/control-api, written out here because the package imports nothing
 * from PayPal Emulator: it is a client of those routes, and a consumer's
 * compiler must not have to load the app to type a test. The repository's
 * own tests hold each one to the app type the route answers with
 * (tests/unit/test-helper-client.test.ts, "the answer types"), so the two
 * cannot drift.
 */

/** What `start()` takes. Every field is optional. */
export interface StartOptions {
  /** The loopback port to serve on. Default: a free one. */
  port?: number;
  /**
   * The data directory PayPal Emulator keeps its store in. Default: a fresh
   * temporary directory per call, removed by `stop()`. A directory you pass
   * is yours: `stop()` leaves it in place.
   */
  dataDir?: string;
  /** Where PayPal Emulator delivers the webhooks it fires: your handler's URL. Default: nowhere. */
  forwardUrl?: string;
  /** How long to wait for the server to become ready, in milliseconds. Default: 60000. */
  timeoutMs?: number;
  /**
   * The PayPal Emulator checkout to run. Default: the checkout this package
   * was installed from, found from the working directory. Pass it when the
   * tests run from a directory that does not install the package.
   */
  root?: string;
}

/** What `reset()` answers: POST /api/paypal-emulator/reset. */
export type ResetReport = (
  | { environment: "offline" }
  | {
      environment: "sandbox";
      /** The sandbox profile a sandbox reset emptied. */
      profileId: string;
    }
) & {
  /** Whether the offline sample dataset was loaded again. */
  seeded: boolean;
  /** The backup copy the reset wrote first, or null when the store held nothing. */
  backup: string | null;
  removedFiles: string[];
};

/** A stored order or subscription a fired event is about. */
export interface FireResource {
  id: string;
  type: "order" | "subscription";
}

/** What `trigger()` answers: POST /api/paypal-emulator/webhooks/fire. */
export interface FireAnswer {
  /** True when every delivery was answered with a 2xx. */
  delivered: boolean;
  /** What your handler answered last, or null when it did not answer. */
  status: number | null;
  /** The delivered events' ids, in the order they went out. */
  eventIds: string[];
  forwardUrl: string;
  message?: string;
  meta?: Record<string, string>;
  /** Why your handler did not answer, when it did not. */
  error?: string;
}

/** One forward attempt of a delivery. */
export interface DeliveryAttempt {
  timestamp: string;
  targetUrl: string;
  /** What your handler answered, or null when it did not answer. */
  status: number | null;
  latencyMs: number;
  /** Why there was no answer, when there was none. */
  error?: string;
  transmissionId?: string;
  /** What sent it: the delivery itself, or a retry from the dashboard. */
  trigger?: "delivery" | "retry";
}

/**
 * One stored delivery, as GET /api/paypal-emulator/webhooks lists it: no
 * body, no headers. These are the fields a test reads; the answer also
 * carries the dashboard's own verification, forwarding and processing state
 * for the delivery, which this package does not type.
 */
export interface WebhookDelivery {
  id: string;
  type: string;
  receivedAt: string;
  resourceId?: string;
  resourceType?: string;
  relatedOrderId?: string;
  relatedSubscriptionId?: string;
  /** True once an attempt was answered with a 2xx. */
  forwarded: boolean;
  /** Oldest first. Empty when no forward target was set. */
  attempts: DeliveryAttempt[];
}

/** What `waitForWebhook()` waits for. Every field narrows the match. */
export interface WaitForWebhookQuery {
  /** An event name, such as PAYMENT.CAPTURE.COMPLETED. */
  type?: string;
  /** A PayPal id the delivery is about, or names as its order or subscription. */
  resourceId?: string;
  /**
   * Only deliveries stored at or after this instant. Take it before the
   * action that fires the event, so a delivery from an earlier test cannot
   * answer this one.
   */
  since?: Date | string;
  /** How long to wait, in milliseconds. Default: 5000. */
  timeoutMs?: number;
}

/** The header set PayPal Emulator puts on a delivery it signs. */
export type SignedHeaders = Record<string, string>;

/** The headers a delivery arrived with. */
export type DeliveryHeaders = Headers | Record<string, string>;

/** What GET /api/paypal-emulator/wiring answers, as far as the helper reads it. */
export interface Wiring {
  proxyBaseUrl: string;
  emulatorBaseUrl: string;
  webhookId: string | null;
  certUrl: string;
}

/** The calls every handle offers, each one loopback HTTP to PayPal Emulator. */
export interface EmulatorClient {
  /** The origin PayPal Emulator answers on, such as http://127.0.0.1:53123. */
  readonly baseUrl: string;
  /** Delete the store and, unless `seed` is "none", reload the sample dataset. */
  reset(options?: { seed?: "samples" | "none" }): Promise<ResetReport>;
  /** Fire a PayPal Emulator-signed event at the forward target. */
  trigger(eventType: string, resource?: FireResource): Promise<FireAnswer>;
  /** Resolve with the newest matching delivery once one is stored; reject at the timeout. */
  waitForWebhook(query?: WaitForWebhookQuery): Promise<WebhookDelivery>;
  /** Approve an order as its buyer, without a browser. Resolves with PayPal Emulator's message. */
  approveOrder(orderId: string): Promise<string>;
  /** Sign `body`, the exact string you will send, as PayPal Emulator signs a delivery. */
  signWebhook(
    body: string,
    options?: { webhookId?: string },
  ): Promise<SignedHeaders>;
  /** Check a delivery against this PayPal Emulator's signing certificate. */
  verifyWebhook(
    headers: DeliveryHeaders,
    body: string,
    options?: { webhookId?: string },
  ): Promise<boolean>;
}

/** A PayPal Emulator `start()` booted, and the way to stop it. */
export interface Emulator extends EmulatorClient {
  /** The recording proxy: set your app's PAYPAL_API_BASE to this. */
  readonly apiBase: string;
  /** The PAYPAL_WEBHOOK_ID your handler verifies deliveries with. */
  readonly webhookId: string;
  readonly port: number;
  readonly dataDir: string;
  /**
   * Stop the server and remove the data directory it created. Call it in
   * `afterAll`. If the process exits, or gets SIGINT or SIGTERM, first,
   * `start()` stops the server and removes the directory itself.
   */
  stop(): Promise<void>;
}

/** Start an isolated PayPal Emulator and wait until it is ready. */
export function start(options?: StartOptions): Promise<Emulator>;

/** A handle to a PayPal Emulator that is already running on this machine. */
export function connect(baseUrl: string | URL): EmulatorClient;

/** What a call to PayPal Emulator failed with. */
export class PayPalEmulatorError extends Error {
  constructor(
    message: string,
    details?: { status?: number | null; code?: string | null; cause?: unknown },
  );
  /** The HTTP status PayPal Emulator answered, or null when it did not answer. */
  readonly status: number | null;
  /** The `name` of PayPal Emulator's refusal, such as RESOURCE_NOT_FOUND. */
  readonly code: string | null;
}
