import "server-only";

/**
 * The webhook fixture library — every TRACKED event type, once, as the exact
 * bytes and headers a delivery carries, plus a generated `fixtures/index.ts`
 * so a handler test suite can loop over the set instead of downloading one
 * payload at a time from the drawer.
 *
 * Why generated rather than checked in: the payloads come from the SAME
 * builders the emulator's REST handlers and its webhook engine answer with
 * (lib/emulator/events.ts → lib/emulator/wire.ts), so a fixture and a live
 * delivery of the same type are the same object — hand-written fixtures are
 * how a catalogue drifts from the API it claims to describe. The resources are
 * PayPal Emulator's own seeded rows, so the ids inside a fixture resolve against the
 * dashboard the developer is looking at.
 *
 * The headers are really signed with this install's emulator key
 * (`SHA256withRSA` over PayPal's documented string), which is the point: a
 * handler written from PayPal's docs verifies a fixture offline, with no
 * dev-only branch, and rejects a tampered one. That also means the signatures
 * are valid for THIS PayPal Emulator install's certificate — regenerate the library
 * after a factory reset rather than committing it to a shared repo and
 * expecting another machine's cert to verify it.
 */

import { TRACKED_EVENTS } from "@/lib/coverage";
import {
  buildResourcePayload,
  buildWebhookHeaders,
  type EmulatorResource,
} from "@/lib/emulator/events";
import { buildEventEnvelope, type WebhookEnvelope } from "@/lib/emulator/wire";
import { getInvoiceById } from "@/lib/invoice-store";
import { nowIso } from "@/lib/now";
import { getPayoutBatchById, getPayoutItemById } from "@/lib/payout-store";
import {
  SAMPLE_DISPUTES,
  SAMPLE_EMAILS,
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_PAYOUT_ITEMS,
  SAMPLE_PLANS,
  SAMPLE_SALES,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import { zipStore, type ZipEntry } from "@/lib/zip";
import type { Invoice, PayoutBatch, PayoutItem } from "@/types";

/** One fixture: the delivery headers and the envelope they were signed over. */
export interface WebhookFixture {
  /** PayPal's event type — the key a handler switches on. */
  type: string;
  /** File name inside the archive, e.g. `payment-capture-completed.json`. */
  fileName: string;
  headers: Record<string, string>;
  event: WebhookEnvelope;
  /**
   * The exact string the signature covers. `JSON.stringify(event)` reproduces
   * it byte for byte (asserted by tests/unit/fixture-library.test.ts), which
   * is why the archived JSON stores the envelope pretty-printed and the
   * generated helper re-stringifies it instead of shipping both.
   */
  rawBody: string;
}

/** "PAYMENT.CAPTURE.COMPLETED" → "payment-capture-completed". */
export function fixtureSlug(eventType: string): string {
  return eventType.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

/** "PAYMENT.CAPTURE.COMPLETED" → "paymentCaptureCompleted". */
function fixtureIdentifier(eventType: string): string {
  return fixtureSlug(eventType).replace(/-([a-z0-9])/g, (_, c: string) =>
    c.toUpperCase(),
  );
}

/**
 * The seeded rows a fixture's resource is built from. Read once, then shared
 * by every event of that family: the invoice and payout events carry the
 * WHOLE stored record (that is what PayPal sends), and re-reading it per
 * event would be a round trip each.
 */
interface SeededRows {
  invoiceDraft: Invoice | null;
  invoiceSent: Invoice | null;
  invoicePaid: Invoice | null;
  invoiceCancelled: Invoice | null;
  batchProcessing: PayoutBatch | null;
  batchSuccess: PayoutBatch | null;
  batchDenied: PayoutBatch | null;
  itemSucceeded: PayoutItem | null;
  itemUnclaimed: PayoutItem | null;
  itemDenied: PayoutItem | null;
}

async function seededRows(): Promise<SeededRows> {
  const [
    invoiceDraft,
    invoiceSent,
    invoicePaid,
    invoiceCancelled,
    batchProcessing,
    batchSuccess,
    batchDenied,
    itemSucceeded,
    itemUnclaimed,
    itemDenied,
  ] = await Promise.all([
    getInvoiceById(SAMPLE_INVOICES.draft),
    getInvoiceById(SAMPLE_INVOICES.sent),
    getInvoiceById(SAMPLE_INVOICES.paid),
    getInvoiceById(SAMPLE_INVOICES.cancelled),
    getPayoutBatchById(SAMPLE_PAYOUT_BATCHES.processing),
    getPayoutBatchById(SAMPLE_PAYOUT_BATCHES.success),
    getPayoutBatchById(SAMPLE_PAYOUT_BATCHES.denied),
    getPayoutItemById(SAMPLE_PAYOUT_ITEMS.succeeded),
    getPayoutItemById(SAMPLE_PAYOUT_ITEMS.unclaimed),
    getPayoutItemById(SAMPLE_PAYOUT_ITEMS.denied),
  ]);
  return {
    invoiceDraft,
    invoiceSent,
    invoicePaid,
    invoiceCancelled,
    batchProcessing,
    batchSuccess,
    batchDenied,
    itemSucceeded,
    itemUnclaimed,
    itemDenied,
  };
}

/** The captured sample order — what every PAYMENT.CAPTURE.* fixture reports. */
const CAPTURED_ORDER: EmulatorResource = {
  id: SAMPLE_ORDERS.chenCaptured,
  type: "order",
  intent: "CAPTURE",
  amount: 149.99,
  currency: "USD",
  customer: SAMPLE_EMAILS.chen,
};

/** The authorized sample order, for the intent=AUTHORIZE family. */
const AUTHORIZED_ORDER: EmulatorResource = {
  id: SAMPLE_ORDERS.authorized,
  type: "order",
  intent: "AUTHORIZE",
  amount: 89.5,
  currency: "USD",
  customer: SAMPLE_EMAILS.wright,
};

/** The sample subscriber, for BILLING.SUBSCRIPTION.* and PAYMENT.SALE.*. */
const SUBSCRIPTION: EmulatorResource = {
  id: SAMPLE_SUBSCRIBERS.chen,
  type: "subscription",
  planId: SAMPLE_PLANS.proMonthly,
  amount: 29,
  currency: "USD",
  customer: SAMPLE_EMAILS.chen,
};

/**
 * The resource each tracked type's fixture is built from — a seeded row of
 * the family the event belongs to, so `resource.id` (and the ids beside it)
 * name records the dashboard really holds.
 *
 * Every branch of `buildResourcePayload` has a stand-in for a missing row, so
 * a library generated against a wiped database is complete rather than short
 * a few types; what it loses is only the seeded ids.
 */
function resourceFor(eventType: string, rows: SeededRows): EmulatorResource {
  if (eventType.startsWith("BILLING.SUBSCRIPTION.")) {
    // A failed renewal is the one subscription event with money owed on it.
    return eventType.endsWith("PAYMENT.FAILED")
      ? { ...SUBSCRIPTION, outstandingBalance: 29 }
      : SUBSCRIPTION;
  }

  if (eventType.startsWith("PAYMENT.SALE.")) {
    return { ...SUBSCRIPTION, saleId: SAMPLE_SALES.chenRenewal };
  }

  if (eventType.startsWith("PAYMENT.AUTHORIZATION.")) return AUTHORIZED_ORDER;

  if (eventType.startsWith("CUSTOMER.DISPUTE.")) {
    // The refunded sample order is the one a dispute was raised against, so
    // the fixture's `disputed_transactions` names a capture that exists.
    const disputed: EmulatorResource = {
      ...CAPTURED_ORDER,
      id: SAMPLE_ORDERS.parkRefunded,
      customer: SAMPLE_EMAILS.park,
      amount: 249,
    };
    if (eventType.endsWith(".RESOLVED")) {
      return {
        ...disputed,
        disputeId: SAMPLE_DISPUTES.buyerWon,
        disputeStatus: "RESOLVED",
        disputeStage: "CHARGEBACK",
        disputeOutcome: "RESOLVED_BUYER_FAVOUR",
      };
    }
    return {
      ...disputed,
      disputeId: SAMPLE_DISPUTES.needsResponse,
      ...(eventType.endsWith(".UPDATED")
        ? { disputeStatus: "UNDER_REVIEW", disputeStage: "CHARGEBACK" }
        : {}),
    };
  }

  if (eventType.startsWith("INVOICING.INVOICE.")) {
    // The status the event NAMES decides which seeded invoice it reports —
    // an INVOICING.INVOICE.PAID carrying a draft would teach the opposite of
    // the truth (the same rule buildResourcePayload applies to a stand-in).
    const invoice = eventType.endsWith(".PAID")
      ? rows.invoicePaid
      : eventType.endsWith(".CANCELLED")
        ? rows.invoiceCancelled
        : eventType.endsWith(".UPDATED")
          ? rows.invoiceSent
          : rows.invoiceDraft;
    const id = invoice?.id ?? SAMPLE_INVOICES.draft;
    return {
      id,
      type: "invoice",
      amount: invoice?.amount ?? 480,
      currency: invoice?.currency ?? "USD",
      customer: invoice?.recipient ?? SAMPLE_EMAILS.acme,
      ...(invoice ? { invoice } : {}),
    };
  }

  if (eventType.startsWith("PAYMENT.PAYOUTSBATCH.")) {
    const batch = eventType.endsWith(".SUCCESS")
      ? rows.batchSuccess
      : eventType.endsWith(".DENIED")
        ? rows.batchDenied
        : rows.batchProcessing;
    const id = batch?.id ?? SAMPLE_PAYOUT_BATCHES.processing;
    return {
      id,
      type: "payout-batch",
      amount: batch?.amount ?? 1250,
      currency: batch?.currency ?? "USD",
      customer: SAMPLE_EMAILS.wu,
      ...(batch ? { payoutBatch: batch } : {}),
    };
  }

  if (eventType.startsWith("PAYMENT.PAYOUTS-ITEM.")) {
    const item = eventType.endsWith(".SUCCEEDED")
      ? rows.itemSucceeded
      : eventType.endsWith(".UNCLAIMED")
        ? rows.itemUnclaimed
        : rows.itemDenied;
    const id = item?.id ?? SAMPLE_PAYOUT_ITEMS.succeeded;
    return {
      id,
      type: "payout-item",
      amount: item?.amount ?? 400,
      currency: item?.currency ?? "USD",
      customer: item?.receiver ?? SAMPLE_EMAILS.wu,
      ...(item ? { payoutItem: item } : {}),
    };
  }

  return CAPTURED_ORDER;
}

/**
 * The fixture id, which is also its `PayPal-Transmission-Id`. Derived from
 * the event type rather than random, so regenerating the library produces the
 * same file names and the same ids — a fixture referenced by name in a test
 * stays referenceable.
 */
export function fixtureEventId(eventType: string): string {
  return `WH-FIXTURE-${eventType.replace(/[^A-Za-z0-9]+/g, "-")}`;
}

/** Every tracked event type as a signed, seeded fixture. */
export async function buildWebhookFixtures(): Promise<WebhookFixture[]> {
  const rows = await seededRows();
  // One timestamp for the whole library, so a set generated in one click
  // describes one moment rather than drifting by however long the loop took
  // — and two fixtures naming the same resource agree about when it happened.
  const createTime = nowIso();

  return TRACKED_EVENTS.map((tracked) => {
    const eventId = fixtureEventId(tracked.type);
    const { resourceType, payload } = buildResourcePayload(
      tracked.type,
      resourceFor(tracked.type, rows),
    );
    const event = buildEventEnvelope({
      eventId,
      eventType: tracked.type,
      resourceType,
      resource: payload,
      createTime,
      summary: `${tracked.type}: ${tracked.description}`,
    });
    const rawBody = JSON.stringify(event);

    return {
      type: tracked.type,
      fileName: `${fixtureSlug(tracked.type)}.json`,
      // Signed over the exact bytes above, with the emulator's own webhook id
      // — so PayPal's verification recipe passes on a fixture unmodified.
      headers: buildWebhookHeaders(eventId, createTime, rawBody),
      event,
      rawBody,
    };
  });
}

/**
 * The generated `fixtures/index.ts`: the typed map, the loop the handler
 * suite wants, and the one helper that turns a fixture into the request a
 * handler receives.
 */
export function fixtureIndexModule(fixtures: WebhookFixture[]): string {
  const imports = fixtures
    .map(
      (fixture) =>
        `import ${fixtureIdentifier(fixture.type)} from "./${fixture.fileName}";`,
    )
    .join("\n");
  const entries = fixtures
    .map(
      (fixture) =>
        `  "${fixture.type}": load(${fixtureIdentifier(fixture.type)}),`,
    )
    .join("\n");

  return `/**
 * PayPal webhook fixtures, generated by PayPal Emulator: one per event type in
 * PayPal Emulator's tracked catalog, built by the same code that answers its
 * emulator's REST calls, and signed with this install's emulator key.
 *
 * Every file holds the delivery headers and the envelope they were signed
 * over. \`rawBodyOf()\` reproduces the signed bytes exactly, so a handler test
 * can verify the signature the way PayPal's own docs describe instead of
 * skipping that branch.
 *
 * Requires \`resolveJsonModule\` in tsconfig (the default in Next.js and
 * Vitest projects).
 */

${imports}

export interface WebhookFixtureEnvelope {
  id: string;
  event_version: string;
  create_time: string;
  resource_type: string;
  resource_version?: string;
  event_type: string;
  summary: string;
  resource: Record<string, unknown>;
  links: Array<{ href: string; rel: string; method?: string }>;
}

export interface WebhookFixture {
  /** PayPal's event type: the key your handler switches on. */
  type: string;
  /** The headers PayPal sends, signature included. */
  headers: Record<string, string>;
  /** The event envelope, as delivered. */
  event: WebhookFixtureEnvelope;
}

/**
 * A JSON module types as its literal shape. Every file here was written from
 * \`WebhookFixture\` by the generator that also wrote this module, so the
 * assertion states provenance rather than guessing.
 */
function load(raw: unknown): WebhookFixture {
  return raw as WebhookFixture;
}

export const fixtures: Record<string, WebhookFixture> = {
${entries}
};

/** Every event type in the library, in PayPal Emulator's catalog order. */
export const FIXTURE_TYPES = Object.keys(fixtures);

/** One fixture by event type; throws rather than returning undefined. */
export function fixtureFor(type: string): WebhookFixture {
  const found = fixtures[type];
  if (!found) throw new Error(\`No fixture for event type \${type}\`);
  return found;
}

/**
 * The exact bytes the signature covers. Compact \`JSON.stringify\` of the
 * parsed envelope reproduces them byte for byte (PayPal Emulator asserts that when it
 * generates the library), so re-serializing here is safe, and the archive
 * stays readable instead of carrying an escaped duplicate of every payload.
 */
export function rawBodyOf(fixture: WebhookFixture): string {
  return JSON.stringify(fixture.event);
}

/**
 * A fixture as the request your handler receives. Drop it into whatever your
 * framework's test client takes:
 *
 *   for (const type of FIXTURE_TYPES) {
 *     const { headers, body } = deliveryOf(fixtureFor(type));
 *     const res = await app.request("/api/webhooks/paypal", {
 *       method: "POST", headers, body,
 *     });
 *     expect(res.status).toBe(200);
 *   }
 */
export function deliveryOf(fixture: WebhookFixture): {
  method: "POST";
  headers: Record<string, string>;
  body: string;
} {
  return {
    method: "POST",
    headers: fixture.headers,
    body: rawBodyOf(fixture),
  };
}
`;
}

/** The README that ships beside the fixtures, so the folder explains itself. */
function fixtureReadme(fixtures: WebhookFixture[]): string {
  const list = fixtures.map((f) => `- \`${f.fileName}\`: ${f.type}`).join("\n");
  return `# PayPal webhook fixtures

Generated by [PayPal Emulator](https://github.com/eddiejaoude/paypal-dev-studio):
${fixtures.length} event types, one file each, plus \`index.ts\`.

Each file holds:

- \`type\`: PayPal's event type
- \`headers\`: the delivery headers, \`paypal-transmission-sig\` included
- \`event\`: the envelope PayPal POSTs (\`id\`, \`create_time\`,
  \`resource_type\`, \`event_type\`, \`summary\`, \`resource\`, \`links\`)

Copy the folder into your test suite and import the helper:

\`\`\`ts
import { FIXTURE_TYPES, fixtureFor, deliveryOf } from "./fixtures";

for (const type of FIXTURE_TYPES) {
  const { headers, body } = deliveryOf(fixtureFor(type));
  // POST it at your handler and assert what it did.
}
\`\`\`

The signatures are real \`SHA256withRSA\` signatures over PayPal's documented
string, made with the emulator key of the PayPal Emulator install that generated this
folder, so \`paypal-cert-url\` resolves and verification passes while that
install exists. Regenerate the folder after a factory reset (the key is
recreated with it), and treat the payloads as what they are: a snapshot of
your seeded data at generation time.

## Files

${list}
`;
}

/** The archive's entries: one JSON per type, the helper, and the README. */
export function fixtureArchiveEntries(fixtures: WebhookFixture[]): ZipEntry[] {
  return [
    ...fixtures.map((fixture) => ({
      name: `fixtures/${fixture.fileName}`,
      text: `${JSON.stringify(
        { type: fixture.type, headers: fixture.headers, event: fixture.event },
        null,
        2,
      )}\n`,
    })),
    { name: "fixtures/index.ts", text: fixtureIndexModule(fixtures) },
    { name: "fixtures/README.md", text: fixtureReadme(fixtures) },
  ];
}

export interface FixtureLibraryArchive {
  fileName: string;
  /** The zip, base64-encoded for the trip to the browser. */
  base64: string;
  /** Event types included, so the UI can say what was exported. */
  types: string[];
}

/**
 * The whole library as a downloadable archive. Base64 because a Server
 * Action's result is serialised as JSON and the download itself is
 * client-side (`URL.createObjectURL`), the way the diagnostic bundle's is —
 * PayPal Emulator has no upload or file endpoint, and adding one for a generated zip
 * would be a new public route for something the page can already save.
 */
export async function buildFixtureLibraryArchive(): Promise<FixtureLibraryArchive> {
  const fixtures = await buildWebhookFixtures();
  const zip = zipStore(fixtureArchiveEntries(fixtures));
  return {
    fileName: `paypal-emulator-fixtures-${nowIso().replace(/[:.]/g, "-")}.zip`,
    base64: zip.toString("base64"),
    types: fixtures.map((fixture) => fixture.type),
  };
}
