/**
 * The sync copy in lib/mode-copy.ts, in three parts:
 *
 *   - `describeSyncCoverage`, the sentence the dashboard's data-source strip
 *     puts on every page while this sandbox app's payments are still missing;
 *   - `syncFailureNotice`, the one reading of a finished sync that every
 *     surface needing only a string shares;
 *   - `describeSyncPartial` and `describeSyncFailures`, the partial sync
 *     banner and the sentence join that must not print two full stops after
 *     a PayPal refusal's reference (#1066).
 *
 * The coverage sentence exists because the strip made a claim that was false
 * in the ordinary case: it read "nothing synced yet" whenever the
 * transactions type had never landed, and a run that loses transactions to a
 * Transaction Search 403 and lands the other three is exactly that case.
 * Plans and webhook endpoints were synced, on screen, and listed as synced by
 * the menu two hundred pixels above the strip.
 *
 * So the guard is on the claim, not on the wording: a state with something
 * synced must never produce a sentence that says nothing is.
 */
import { describe, expect, it } from "vitest";
import {
  describeSyncCoverage,
  describeSyncFailures,
  describeSyncPartial,
  SYNC_NEXT_STEP,
  syncFailureNotice,
} from "@/lib/mode-copy";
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

    expect(sentence).toContain(
      "PayPal Emulator has synced plans, but not transactions",
    );
  });

  it("names both halves after a run that lost transactions", () => {
    const sentence = describeSyncCoverage(
      ["plans", "webhook_endpoints", "webhook_events"],
      ["transactions"],
    );

    expect(sentence).toContain(
      "PayPal Emulator has synced plans, webhook_endpoints and webhook_events",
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

/**
 * `syncFailureNotice` — the one reading of a finished sync that every surface
 * needing only a string shares: the header's relay toggle
 * (components/layout/header/tunnel-toggle.tsx) and the sync indicator.
 *
 * Two decisions here have each already been a bug, and neither was covered
 * until #495's round 2 review asked for it (4046799957):
 *
 *   1. The default was the bare "Sync failed", which named what failed and
 *      no next step, and TWO callers took it by omission. It is a whole
 *      sentence now, so the boundary worth pinning is that a caller passing
 *      nothing still gets one.
 *   2. `||`, not `??`. A run that failed carrying `error: ""` is a run that
 *      said nothing, and `??` passed the empty string on, which renders a
 *      notice with nothing in it.
 */
describe("syncFailureNotice", () => {
  const DEFAULT = `PayPal Emulator could not finish the sync. ${SYNC_NEXT_STEP}`;

  it("says nothing when everything landed", () => {
    expect(syncFailureNotice({ success: true })).toBeNull();
    expect(syncFailureNotice({ success: true, failures: [] })).toBeNull();
  });

  it("quotes the run's own reason when it had one", () => {
    const notice = syncFailureNotice({
      success: false,
      error: "PayPal refused the token exchange.",
    });

    expect(notice).toBe("PayPal refused the token exchange.");
  });

  it("boundary: a failure carrying an empty error still names a next step", () => {
    // The `||` over `??`. With `??` this returned "" and the header rendered
    // a notice with nothing in it.
    const notice = syncFailureNotice({ success: false, error: "" });

    expect(notice).toBe(DEFAULT);
    expect(notice).toContain("sync again");
  });

  it("boundary: a failure with no error field at all takes the default", () => {
    // The two callers that pass no fallback, by omission
    // (components/layout/header/tunnel-toggle.tsx).
    expect(syncFailureNotice({ success: false })).toBe(DEFAULT);
  });

  it("lets a caller whose surface needs different words override it", () => {
    // The next step is wrong per surface: "sync again" is useless in a
    // stored Sync History row, which is why the fallback is a parameter.
    const notice = syncFailureNotice(
      { success: false, error: "" },
      "Check the client id and secret, then test the app again.",
    );

    expect(notice).toBe(
      "Check the client id and secret, then test the app again.",
    );
  });

  it("reports a partial run rather than treating success as silence", () => {
    // A run that landed three types and lost one is neither silent nor a
    // failure, and every surface that read `success: true` as "say nothing"
    // dropped the report of the type that broke.
    const notice = syncFailureNotice({
      success: true,
      failures: [{ type: "transactions", error: "Transaction Search 403" }],
    });

    expect(notice).not.toBeNull();
    expect(notice).toContain("transactions");
  });
});

/**
 * The full stop between a failure and the next sentence (#1066).
 *
 * A PayPal refusal routed through `logRefusal` (lib/paypal-http.ts) already
 * ends in a full stop ("…under reference abcd1234."), and the partial banner
 * appended `. Every other data type…` after it regardless, so the banner
 * read "abcd1234.. Every other". A message without a full stop of its own
 * still needs one added, so both endings are pinned.
 */
describe("describeSyncPartial", () => {
  const NEXT =
    "Every other data type was updated: retry the failed ones from the sync menu.";
  const REFUSAL =
    "PayPal refused Transaction Search for this app (403), so PayPal Emulator could " +
    "not read its transactions. PayPal's full answer is in the terminal " +
    "running PayPal Emulator, under reference abcd1234.";

  it("adds no second full stop after a message that ends in one", () => {
    const sentence = describeSyncPartial([
      { type: "transactions", error: REFUSAL },
    ]);

    expect(sentence).toBe(`transactions did not sync: ${REFUSAL} ${NEXT}`);
    expect(sentence).toContain("under reference abcd1234. Every other");
    expect(sentence).not.toContain("..");
  });

  it("ends a message that has no full stop of its own", () => {
    const sentence = describeSyncPartial([
      { type: "transactions", error: "Transaction Search 403" },
    ]);

    expect(sentence).toBe(
      `transactions did not sync: Transaction Search 403. ${NEXT}`,
    );
  });

  it("joins distinct failures the same way, whichever way each ends", () => {
    // describeSyncFailures joins one sentence per type when their reasons
    // differ, so the same doubled stop was waiting between two types.
    const failures = [
      { type: "transactions", error: REFUSAL },
      { type: "plans", error: "PayPal is unreachable" },
    ] as const;

    expect(describeSyncFailures(failures)).toBe(
      `transactions did not sync: ${REFUSAL} plans did not sync: PayPal is unreachable`,
    );
    expect(describeSyncPartial(failures)).toBe(
      `transactions did not sync: ${REFUSAL} plans did not sync: PayPal is unreachable. ${NEXT}`,
    );
  });
});
