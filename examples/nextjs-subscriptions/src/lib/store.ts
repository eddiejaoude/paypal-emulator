import "server-only";

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { isRecord } from "@/lib/type-guards";

/**
 * What this app lets the customer do, decided by the webhook handler alone:
 *
 * - `pending`: subscribed, waiting for `BILLING.SUBSCRIPTION.ACTIVATED`.
 * - `granted`: activated, or a payment has arrived since the last failure.
 * - `past_due`: a cycle failed and PayPal is still retrying.
 * - `revoked`: suspended, canceled or expired.
 */
export type AccessState = "pending" | "granted" | "past_due" | "revoked";

export type StoredSale = {
  id: string;
  amount: string;
  currency: string;
  billedAt: string | null;
  /** A refund or reversal of this sale, once one arrives. */
  reversal: "refunded" | "reversed" | null;
};

export type StoredEvent = {
  id: string;
  type: string;
  receivedAt: string;
  summary: string;
};

export type StoredSubscription = {
  id: string;
  planId: string;
  createdAt: string;
  access: AccessState;
  /** Canceled or expired: PayPal will never bill it again. */
  ended: boolean;
  sales: StoredSale[];
  /** Newest first, at most MAX_EVENTS_PER_SUBSCRIPTION. */
  events: StoredEvent[];
};

export type StoreData = {
  /** The subscription the account page shows: the last one created here. */
  currentSubscriptionId: string | null;
  /**
   * Keyed by PayPal's subscription id, in an object with no prototype. The id
   * arrives from PayPal, a webhook or a form field, and on a plain object the
   * id `__proto__` reads Object.prototype, so a write through it would change
   * every object in the process. With no prototype it is an ordinary key, and
   * JSON.stringify writes it exactly as it writes a plain object.
   */
  subscriptions: Record<string, StoredSubscription>;
  /** Webhook event ids already applied, newest last, so a retry is a no-op. */
  processedEventIds: string[];
};

const STORE_FILE = "subscriptions.json";
const MAX_EVENTS_PER_SUBSCRIPTION = 50;
const MAX_PROCESSED_EVENT_IDS = 1_000;

function emptyStore(): StoreData {
  return {
    currentSubscriptionId: null,
    subscriptions: Object.create(null) as Record<string, StoredSubscription>,
    processedEventIds: [],
  };
}

function storePath(): string {
  const dir = process.env.DEMO_DATA_DIR?.trim() || "data";
  // A runtime path, not a build input: without the comment Turbopack traces
  // the whole project into the server output because the path is dynamic.
  return join(
    resolve(/* turbopackIgnore: true */ process.cwd(), dir),
    STORE_FILE,
  );
}

async function readStore(): Promise<StoreData> {
  let text: string;
  try {
    text = await readFile(storePath(), "utf8");
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "ENOENT") return emptyStore();
    throw error;
  }
  const value = JSON.parse(text) as unknown;
  if (
    !isRecord(value) ||
    !isRecord(value.subscriptions) ||
    !Array.isArray(value.processedEventIds)
  ) {
    throw new Error(
      `${storePath()} is not this app's subscription store. Move it aside and restart the app to start an empty one.`,
    );
  }
  const data = value as StoreData;
  // JSON.parse makes a stored `__proto__` entry an own key, and
  // Object.assign keeps it one on a target with no prototype.
  data.subscriptions = Object.assign(
    Object.create(null) as Record<string, StoredSubscription>,
    data.subscriptions,
  );
  return data;
}

// The write queue lives on globalThis, like the token cache in
// src/lib/paypal.ts: `next dev` can load this module once per route graph, so
// a module-level queue would give the webhook route and the Server Actions a
// chain each, and two writers could interleave a read and a write.
const globalForStore = globalThis as unknown as {
  __nextjsSubscriptionsStoreQueue?: Promise<unknown>;
};

/**
 * Read, change, and write the store as one step. The file is written to a
 * temporary name and renamed over the old one, so a crash mid-write leaves
 * the previous store rather than half of a new one.
 */
export function updateStore<T>(change: (data: StoreData) => T): Promise<T> {
  const queue =
    globalForStore.__nextjsSubscriptionsStoreQueue ?? Promise.resolve();
  const run = queue.then(async () => {
    const data = await readStore();
    const result = change(data);
    data.processedEventIds = data.processedEventIds.slice(
      -MAX_PROCESSED_EVENT_IDS,
    );
    for (const subscription of Object.values(data.subscriptions)) {
      subscription.events = subscription.events.slice(
        0,
        MAX_EVENTS_PER_SUBSCRIPTION,
      );
    }
    const path = storePath();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, `${JSON.stringify(data, null, 2)}\n`);
    await rename(`${path}.tmp`, path);
    return result;
  });
  globalForStore.__nextjsSubscriptionsStoreQueue = run.catch(() => undefined);
  return run;
}

export async function loadStore(): Promise<StoreData> {
  await globalForStore.__nextjsSubscriptionsStoreQueue;
  return readStore();
}

export async function recordNewSubscription(input: {
  id: string;
  planId: string;
}): Promise<void> {
  await updateStore((data) => {
    data.subscriptions[input.id] ??= {
      id: input.id,
      planId: input.planId,
      createdAt: new Date().toISOString(),
      access: "pending",
      ended: false,
      sales: [],
      events: [],
    };
    data.currentSubscriptionId = input.id;
  });
}
