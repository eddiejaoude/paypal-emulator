/**
 * The "Seen N× but never delivered" verdict has to be reachable.
 *
 * Coverage excludes seeded samples from every handler judgement, and used to
 * decide "have we ever seen this type?" from that same filtered count. On a
 * fresh offline install every stored event IS a seeded sample, so the row
 * that explains the situation could never appear: all 20 types read "Never
 * seen" and pointed at a simulator that also needs a forward target.
 *
 * Runs against a real SQLite file, because the split the fix depends on lives
 * in the aggregate query.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { tmpdir } from "node:os";
import type { CoverageReport } from "@/lib/coverage";

// The data layer resolves its SQLite file when the module first loads, so the
// environment has to be set before it is imported — hence the `await import`
// in beforeAll, as in the other store-backed unit tests.
const dir = mkdtempSync(`${tmpdir()}/studio-coverage-`);
process.env.STUDIO_DATA_DIR = relative(process.cwd(), dir);
process.env.PAYPAL_ENVIRONMENT = "offline";
delete process.env.PAYPAL_CLIENT_ID;
delete process.env.PAYPAL_CLIENT_SECRET;

const AT = new Date().toISOString();

function event(id: string, type: string, forwarded: boolean) {
  return {
    id,
    type,
    receivedAt: AT,
    headers: { "paypal-transmission-id": id },
    rawBody: JSON.stringify({ id, event_type: type, resource: { id: "R-1" } }),
    forwarded,
    attempts: forwarded
      ? [
          {
            timestamp: AT,
            targetUrl: "http://127.0.0.1:9/hook",
            status: 200,
            latencyMs: 4,
          },
        ]
      : [],
  };
}

let report: CoverageReport;

beforeAll(async () => {
  const { addEvent } = await import("@/lib/webhook-store");
  // A seeded sample: pre-baked as delivered, and never evidence about the
  // developer's handler.
  await addEvent(event("MOCK-RCV-001", "PAYMENT.CAPTURE.COMPLETED", true));
  // A real simulator delivery with no forward target: received, never sent.
  await addEvent(event("WH-MOCK-1", "CHECKOUT.ORDER.APPROVED", false));
  // A real delivery the handler accepted.
  await addEvent(event("WH-MOCK-2", "PAYMENT.CAPTURE.REFUNDED", true));

  const { getCoverageReport } = await import("@/lib/coverage");
  report = await getCoverageReport();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const rowFor = (type: string) => report.rows.find((r) => r.type === type);

describe("a type Studio has only seeded samples of", () => {
  it("reads as seen-but-never-delivered, not as never seen", () => {
    const row = rowFor("PAYMENT.CAPTURE.COMPLETED");

    expect(row?.status).toBe("unforwarded");
    expect(row?.seen).toBe(1);
  });

  it("is still not counted as covered by the fixture's own 2xx", () => {
    expect(rowFor("PAYMENT.CAPTURE.COMPLETED")?.accepted).toBe(0);
    expect(report.coveredCount).toBe(1);
  });
});

describe("a real delivery with no forward target", () => {
  it("reads as seen-but-never-delivered", () => {
    expect(rowFor("CHECKOUT.ORDER.APPROVED")?.status).toBe("unforwarded");
  });
});

describe("a real delivery the handler accepted", () => {
  it("is the only thing that marks a type covered", () => {
    expect(rowFor("PAYMENT.CAPTURE.REFUNDED")?.status).toBe("covered");
    expect(rowFor("PAYMENT.CAPTURE.REFUNDED")?.accepted).toBe(1);
  });
});

describe("a type nothing has ever arrived for", () => {
  it("still reads as never seen", () => {
    expect(rowFor("BILLING.SUBSCRIPTION.CANCELLED")?.status).toBe("never");
    expect(rowFor("BILLING.SUBSCRIPTION.CANCELLED")?.seen).toBe(0);
  });
});
