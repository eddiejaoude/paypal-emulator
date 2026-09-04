/**
 * Magic-amount failure selection (lib/emulator/failures.ts).
 *
 * The cents of an amount pick a scenario, and ONLY the documented cents do:
 * a normal amount must never trip a failure, and float drift (10.19 * 100 is
 * 1018.999…) must not turn a magic amount into a normal one or vice versa.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  failureScenarioFor,
  shouldFailOnce,
  SLOW_RESPONSE_MS,
  type FailureScenario,
} from "@/lib/emulator/failures";
import { sleep } from "@/lib/sleep";

const MAGIC: Array<[cents: number, scenario: FailureScenario]> = [
  [19, "instrument_declined"],
  [9, "capture_denied"],
  [29, "rate_limit"],
  [59, "server_error"],
  [99, "slow"],
  [49, "echeck"],
  [79, "dispute"],
];
const MAGIC_CENTS = new Set(MAGIC.map(([cents]) => cents));

describe("failureScenarioFor", () => {
  it("maps every documented magic cents value to its scenario", () => {
    for (const [cents, scenario] of MAGIC) {
      expect(failureScenarioFor(10 + cents / 100)).toBe(scenario);
      // The dollars are irrelevant — only the cents select.
      expect(failureScenarioFor(cents / 100)).toBe(scenario);
      expect(failureScenarioFor(1234 + cents / 100)).toBe(scenario);
    }
  });

  it("returns null for every non-magic cents value", () => {
    for (let cents = 0; cents < 100; cents++) {
      if (MAGIC_CENTS.has(cents)) continue;
      expect(failureScenarioFor(10 + cents / 100)).toBeNull();
    }
    expect(failureScenarioFor(0)).toBeNull();
    expect(failureScenarioFor(10)).toBeNull();
    expect(failureScenarioFor(100)).toBeNull();
  });

  it("survives binary float drift on the magic amounts", () => {
    // These products fall just short of the integer — a truncating
    // implementation would read cents 28, 98, 48 and 78 and miss the scenario.
    for (const [amount, scenario] of [
      [0.29, "rate_limit"],
      [16.99, "slow"],
      [16.49, "echeck"],
      [8.79, "dispute"],
    ] as const) {
      expect(Math.trunc(amount * 100) % 100, String(amount)).not.toBe(
        Math.round(amount * 100) % 100,
      );
      expect(failureScenarioFor(amount), String(amount)).toBe(scenario);
    }
  });

  it("treats the neighbours of a magic value as normal", () => {
    expect(failureScenarioFor(10.18)).toBeNull();
    expect(failureScenarioFor(10.2)).toBeNull();
    expect(failureScenarioFor(10.08)).toBeNull();
    expect(failureScenarioFor(10.1)).toBeNull();
    expect(failureScenarioFor(10.98)).toBeNull();
  });

  it("does not treat a whole-dollar amount with magic digits as magic", () => {
    // $19.00 is cents 00, not cents 19.
    expect(failureScenarioFor(19)).toBeNull();
    expect(failureScenarioFor(99)).toBeNull();
  });
});

describe("shouldFailOnce", () => {
  const key = `test-${process.pid}-${Date.now()}`;

  it("fails the first attempt for a key and passes every later one", () => {
    expect(shouldFailOnce(key)).toBe(true);
    expect(shouldFailOnce(key)).toBe(false);
    expect(shouldFailOnce(key)).toBe(false);
  });

  it("tracks keys independently", () => {
    expect(shouldFailOnce(`${key}-a`)).toBe(true);
    expect(shouldFailOnce(`${key}-b`)).toBe(true);
    expect(shouldFailOnce(`${key}-a`)).toBe(false);
  });
});

describe("sleep / SLOW_RESPONSE_MS", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("stalls a .99 capture for the documented 8 seconds", async () => {
    expect(SLOW_RESPONSE_MS).toBe(8_000);
    let done = false;
    void sleep(SLOW_RESPONSE_MS).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(SLOW_RESPONSE_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});
