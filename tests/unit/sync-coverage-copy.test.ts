/**
 * `describeSyncCoverage` — the sentence the dashboard's data-source strip
 * puts on every page while this sandbox app's payments are still missing.
 *
 * It exists because the strip made a claim that was false in the ordinary
 * case: it read "nothing synced yet" whenever the transactions type had never
 * landed, and a run that loses transactions to a Transaction Search 403 and
 * lands the other three is exactly that case. Plans and webhook endpoints
 * were synced, on screen, and listed as synced by the menu two hundred pixels
 * above the strip.
 *
 * So the guard is on the claim, not on the wording: a state with something
 * synced must never produce a sentence that says nothing is.
 */
import { describe, expect, it } from "vitest";
import { describeSyncCoverage } from "@/lib/mode-copy";
import { SYNC_DATA_TYPES } from "@/lib/sync-data-types";

describe("describeSyncCoverage", () => {
  it("says the database is empty only when it really is", () => {
    const sentence = describeSyncCoverage([], [...SYNC_DATA_TYPES]);

    expect(sentence).toContain("empty");
    // No type may be named as synced when none is.
    for (const type of SYNC_DATA_TYPES) {
      expect(sentence).not.toContain(`${type} is synced`);
      expect(sentence).not.toContain(`${type} are synced`);
    }
  });

  it("agrees with itself on one of each", () => {
    // A one-item list took the plural verb until this case existed, which
    // reads as broken copy in the state a first per-type sync leaves.
    const sentence = describeSyncCoverage(["plans"], ["transactions"]);

    expect(sentence).toContain("Studio has synced plans, but not transactions");
  });

  it("names both halves after a run that lost transactions", () => {
    const sentence = describeSyncCoverage(
      ["plans", "webhook_endpoints", "webhook_events"],
      ["transactions"],
    );

    expect(sentence).toContain(
      "Studio has synced plans, webhook_endpoints and webhook_events",
    );
    expect(sentence).toContain("but not transactions");
    // The claim that was reported as wrong.
    expect(sentence).not.toContain("empty");
    expect(sentence).not.toMatch(/nothing (has been )?synced/);
  });

  it("reads as a sentence, because the strip puts it after a headline", () => {
    // It opened with a type name until this case existed, so the strip read
    // "PayPal sandbox: transactions not synced. plans, webhook_endpoints ...".
    for (const sentence of [
      describeSyncCoverage([], [...SYNC_DATA_TYPES]),
      describeSyncCoverage(["plans"], ["transactions"]),
    ]) {
      expect(sentence[0]).toBe(sentence[0]?.toUpperCase());
      expect(sentence.endsWith(".")).toBe(true);
    }
  });
  it("names the pages the developer is looking at", () => {
    // The point of the sentence is why the page in front of them is empty,
    // so the three pages transactions feed are named rather than implied.
    const sentence = describeSyncCoverage(["plans"], ["transactions"]);

    expect(sentence).toContain("Payments, Customers and Activity");
  });
});
