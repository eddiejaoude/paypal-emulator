/**
 * `settleWithin` in e2e/support/settle-within.ts: the bound the coverage
 * fixture puts on stopJSCoverage so a page that stops answering cannot take
 * the whole teardown slot with it (#1074).
 *
 * The contract is the window: inside it the work's own outcome wins, value
 * or rejection; at its end the answer is null; and whatever the abandoned
 * work does afterwards must not reach the worker as an unhandled rejection,
 * which Playwright would report against an unrelated test.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { settleWithin } from "@/e2e/support/settle-within";

afterEach(() => {
  vi.useRealTimers();
});

describe("settleWithin", () => {
  it("returns the work's value when it settles inside the window", async () => {
    await expect(
      settleWithin(Promise.resolve(["entry"]), 1_000),
    ).resolves.toEqual(["entry"]);
  });

  it.each([
    ["an empty array", []],
    ["zero", 0],
    ["an empty string", ""],
    ["undefined", undefined],
  ])(
    "boundary: %s inside the window is the value, not a timeout",
    async (_name, value) => {
      await expect(settleWithin(Promise.resolve(value), 1_000)).resolves.toBe(
        value,
      );
    },
  );

  it("boundary: still waiting 1ms before the deadline, null at it", async () => {
    vi.useFakeTimers();
    const never = new Promise<string>(() => {});
    let answer: string | null | "pending" = "pending";
    void settleWithin(never, 10_000).then((result) => {
      answer = result;
    });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(answer).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBeNull();
  });

  it("leaves no timer behind once the work settles first", async () => {
    vi.useFakeTimers();
    await settleWithin(Promise.resolve("done"), 10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates a rejection that lands inside the window", async () => {
    await expect(
      settleWithin(Promise.reject(new Error("Target crashed")), 1_000),
    ).rejects.toThrow("Target crashed");
  });

  it("boundary: a rejection after the deadline is not an unhandled rejection", async () => {
    // setImmediate stays real: it is the macrotask turn Node reports an
    // unhandled rejection by, and only the deadline's clock is faked.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const work = Promise.withResolvers<string>();
      const answer = settleWithin(work.promise, 10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(answer).resolves.toBeNull();

      work.reject(new Error("coverage.stopJSCoverage: Test ended."));
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
