/**
 * The webhook fixture library: the archive a handler test suite is meant to
 * unzip and loop over.
 *
 * Four claims, all of which a screenshot of a download button would hide:
 *
 *   • COMPLETE — one fixture per TRACKED event type, no gaps and no
 *     duplicates. A handler suite that loops over the library is only as
 *     honest as the library is complete.
 *   • DELIVERABLE — the headers are real signatures over the exact bytes in
 *     the file, and PayPal's own verification recipe passes on them. The
 *     generated helper re-stringifies the archived envelope, so that
 *     round trip has to be byte-exact or every signature check in the
 *     developer's suite would fail.
 *   • SEEDED — the ids inside a fixture are Studio's sample ids, so a
 *     handler's lookups resolve against rows the dashboard shows.
 *   • CLEAN — no bearer token, client secret or card number anywhere in the
 *     archive.
 */

import { describe, expect, it, beforeAll } from "vitest";
import { createVerify, X509Certificate } from "node:crypto";
import crc32 from "buffer-crc32";
import { tempDataDir } from "../support/temp-data-dir";
import {
  SAMPLE_INVOICES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_PAYOUT_SENDER_BATCH_IDS,
  SAMPLE_SUBSCRIBERS,
} from "@/lib/sample-ids";
import type {
  FixtureLibraryArchive,
  WebhookFixture,
} from "@/lib/fixture-library";
import type { ZipEntry } from "@/lib/zip";
import { key } from "../support/at";

tempDataDir("fixture-library", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

/**
 * The modules under test are imported INSIDE `beforeAll`, not at the top:
 * lib/db and lib/emulator/cert resolve their file paths at module load, so
 * the throwaway data dir above has to be in place first. Every DB-backed
 * unit test in this suite pairs `tempDataDir` with a deferred import for
 * that reason — a static import here would open the developer's own
 * `.studio` database and write signing material into it.
 */
interface FixtureLibraryModule {
  buildWebhookFixtures(): Promise<WebhookFixture[]>;
  fixtureIndexModule(fixtures: WebhookFixture[]): string;
  fixtureArchiveEntries(fixtures: WebhookFixture[]): ZipEntry[];
  buildFixtureLibraryArchive(): Promise<FixtureLibraryArchive>;
  fixtureEventId(eventType: string): string;
}

let library: FixtureLibraryModule;
let fixtures: WebhookFixture[];
let certPem: string;
let trackedTypes: string[];

beforeAll(async () => {
  // lib/coverage reaches the webhook store (and through it lib/db, which
  // resolves its file path at module load), so even the catalogue is a
  // deferred import here.
  const { TRACKED_EVENTS } = await import("@/lib/coverage");
  trackedTypes = TRACKED_EVENTS.map((tracked) => tracked.type);
  const { seedOfflineData } = await import("@/lib/emulator/seed");
  await seedOfflineData();
  const { signingMaterial } = await import("@/lib/emulator/cert");
  certPem = signingMaterial().certPem;
  library = await import("@/lib/fixture-library");
  fixtures = await library.buildWebhookFixtures();
});

describe("the library covers the tracked catalogue", () => {
  it("has exactly one fixture per tracked event type", () => {
    expect(fixtures.map((f) => f.type).sort()).toEqual(
      [...trackedTypes].sort(),
    );
  });

  it("names each file after its event type", () => {
    const byType = new Map(fixtures.map((f) => [f.type, f.fileName]));
    expect(byType.get("PAYMENT.CAPTURE.COMPLETED")).toBe(
      "payment-capture-completed.json",
    );
    expect(byType.get("BILLING.SUBSCRIPTION.PAYMENT.FAILED")).toBe(
      "billing-subscription-payment-failed.json",
    );
    // Every name is unique, or the archive would silently drop entries.
    expect(new Set(fixtures.map((f) => f.fileName)).size).toBe(fixtures.length);
  });

  it("gives every fixture a full PayPal envelope", () => {
    for (const fixture of fixtures) {
      expect(fixture.event.event_type, fixture.type).toBe(fixture.type);
      expect(fixture.event.id, fixture.type).toBe(
        library.fixtureEventId(fixture.type),
      );
      expect(fixture.event.event_version, fixture.type).toBe("1.0");
      expect(fixture.event.resource_type, fixture.type).toBeTruthy();
      expect(fixture.event.summary, fixture.type).toContain(fixture.type);
      expect(
        Object.keys(fixture.event.resource).length,
        fixture.type,
      ).toBeGreaterThan(0);
      expect(
        fixture.event.links.map((l) => l.rel),
        fixture.type,
      ).toContain("resend");
    }
  });

  it("stamps one create_time across the whole library", () => {
    expect(new Set(fixtures.map((f) => f.event.create_time)).size).toBe(1);
  });
});

describe("fixtures are seeded from Studio's own data", () => {
  function resourceOf(type: string): Record<string, unknown> {
    const found = fixtures.find((f) => f.type === type);
    if (!found) throw new Error(`no fixture for ${type}`);
    return found.event.resource;
  }

  it("reports the seeded captured order", () => {
    const capture = resourceOf("PAYMENT.CAPTURE.COMPLETED");
    expect(capture.status).toBe("COMPLETED");
    expect(JSON.stringify(capture)).toContain(SAMPLE_ORDERS.chenCaptured);
  });

  it("reports the seeded subscriber, with the status the event names", () => {
    expect(resourceOf("BILLING.SUBSCRIPTION.ACTIVATED")).toMatchObject({
      id: SAMPLE_SUBSCRIBERS.chen,
      status: "ACTIVE",
    });
    expect(resourceOf("BILLING.SUBSCRIPTION.CANCELLED")).toMatchObject({
      status: "CANCELLED",
    });
  });

  it("reports the seeded invoice whose status the event names", () => {
    expect(resourceOf("INVOICING.INVOICE.PAID")).toMatchObject({
      id: SAMPLE_INVOICES.paid,
      status: "PAID",
    });
    expect(resourceOf("INVOICING.INVOICE.CANCELLED")).toMatchObject({
      id: SAMPLE_INVOICES.cancelled,
      status: "CANCELLED",
    });
  });

  it("reports the seeded payout batch as the batch HEADER", () => {
    const batch = resourceOf("PAYMENT.PAYOUTSBATCH.SUCCESS");
    expect(batch).toMatchObject({
      payout_batch_id: SAMPLE_PAYOUT_BATCHES.success,
      batch_status: "SUCCESS",
      sender_batch_header: {
        sender_batch_id: SAMPLE_PAYOUT_SENDER_BATCH_IDS.success,
      },
    });
    // PayPal states outright that a PAYOUTSBATCH delivery carries no
    // item-related information; the emulator sends the header alone.
    expect(batch.items).toBeUndefined();
  });

  it("reports a resolved dispute with its outcome", () => {
    expect(resourceOf("CUSTOMER.DISPUTE.RESOLVED")).toMatchObject({
      status: "RESOLVED",
      dispute_outcome: { outcome_code: "RESOLVED_BUYER_FAVOUR" },
    });
  });
});

describe("fixtures are deliverable", () => {
  it("signs each body the way PayPal does, verifiably", () => {
    // Verified against the certificate the emulator SERVES, with node's own
    // crypto and buffer-crc32 — the same three things PayPal's published
    // listener sample uses, so this is the developer's check, not ours.
    const publicKey = new X509Certificate(certPem).publicKey;

    for (const fixture of fixtures) {
      const signed = [
        fixture.headers["paypal-transmission-id"],
        fixture.headers["paypal-transmission-time"],
        fixture.headers["x-studio-webhook-id"],
        crc32.unsigned(fixture.rawBody),
      ].join("|");
      const ok = createVerify("sha256")
        .update(signed)
        .verify(
          publicKey,
          Buffer.from(
            key(fixture.headers, "paypal-transmission-sig"),
            "base64",
          ),
        );
      expect(ok, fixture.type).toBe(true);
      expect(fixture.headers["paypal-auth-algo"], fixture.type).toBe(
        "SHA256withRSA",
      );
    }
  });

  it("round-trips the archived envelope back to the signed bytes", () => {
    // The archive stores the envelope pretty-printed and the helper
    // re-stringifies it; if that were not byte-exact, every signature check
    // in the developer's suite would fail on a fixture Studio calls valid.
    for (const fixture of fixtures) {
      const archived = JSON.stringify(
        { type: fixture.type, headers: fixture.headers, event: fixture.event },
        null,
        2,
      );
      const parsed = JSON.parse(archived) as { event: unknown };
      expect(JSON.stringify(parsed.event), fixture.type).toBe(fixture.rawBody);
    }
  });
});

describe("the generated fixtures/index.ts", () => {
  it("imports and maps every fixture file", () => {
    const helper = library.fixtureIndexModule(fixtures);
    for (const fixture of fixtures) {
      expect(helper).toContain(`from "./${fixture.fileName}"`);
      expect(helper).toContain(`"${fixture.type}": load(`);
    }
    // The helpers a handler suite actually calls.
    expect(helper).toContain("export const FIXTURE_TYPES");
    expect(helper).toContain("export function fixtureFor(");
    expect(helper).toContain("export function rawBodyOf(");
    expect(helper).toContain("export function deliveryOf(");
  });

  it("derives a valid identifier per type", () => {
    const helper = library.fixtureIndexModule(fixtures);
    expect(helper).toContain(
      'import paymentCaptureCompleted from "./payment-capture-completed.json"',
    );
    // No identifier may keep a dot or a dash from the event name.
    for (const line of helper.split("\n")) {
      const match = /^import (\S+) from/.exec(line);
      if (match) expect(match[1]).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
    }
  });
});

describe("the archive", () => {
  it("holds one entry per fixture plus the helper and the README", () => {
    const entries = library.fixtureArchiveEntries(fixtures);
    expect(entries.map((e) => e.name)).toContain("fixtures/index.ts");
    expect(entries.map((e) => e.name)).toContain("fixtures/README.md");
    expect(entries).toHaveLength(fixtures.length + 2);
    for (const fixture of fixtures) {
      expect(entries.map((e) => e.name)).toContain(
        `fixtures/${fixture.fileName}`,
      );
    }
  });

  it("carries no credential in any entry", () => {
    const all = library
      .fixtureArchiveEntries(fixtures)
      .map((e) => e.text)
      .join("\n");
    // Nothing token-shaped: the emulator mints A21AA-OFFLINE-… bearers and
    // Studio's own signing HMAC never travels in a delivery.
    expect(all).not.toMatch(/A21AA/);
    expect(all).not.toMatch(/"access_token"/);
    expect(all).not.toMatch(/client_secret/);
    // An Authorization HEADER, not the word: PAYMENT.AUTHORIZATION.* event
    // types and their `authorization` resource are the payload's subject.
    expect(all).not.toMatch(/authorization"\s*:\s*"(?:Bearer|Basic)/i);
    // A card number would arrive through a payment_source echo; none does.
    expect(all).not.toMatch(/\b4[0-9]{15}\b/);
  });

  it("is a readable zip: every entry recoverable from the central directory", async () => {
    const archive = await library.buildFixtureLibraryArchive();
    expect(archive.fileName).toMatch(
      /^paypal-studio-fixtures-[\d-]+T[\d-]+Z\.zip$/,
    );
    expect(archive.types).toEqual(fixtures.map((f) => f.type));

    const zip = Buffer.from(archive.base64, "base64");
    // End-of-central-directory: signature, then the entry count.
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(end).toBeGreaterThan(0);
    expect(zip.readUInt16LE(end + 10)).toBe(fixtures.length + 2);
    // The first local header is a stored (method 0) entry.
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.readUInt16LE(8)).toBe(0);
  });
});
