/**
 * Global chaos — the settings (lib/chaos.ts) and how an emulated call meets
 * them (lib/emulator/chaos.ts).
 *
 * Three properties matter. Clamping, because these values arrive from a
 * number input and from a hand-editable state.json, and an unclamped latency
 * would hang every call in PayPal Emulator with no way back. Determinism at the
 * extremes: 0% must NEVER fire and 100% must ALWAYS fire, whatever the random
 * number generator says, or the settings would be untestable and untrusted.
 * And a round trip through the config store, because chaos that silently
 * forgot itself would be worse than no chaos at all.
 */
import { beforeAll, describe, expect, it } from "vitest";

import { tempDataDir } from "../support/temp-data-dir";
import {
  CHAOS_OFF,
  CHAOS_MAX_LATENCY_MS,
  CHAOS_MAX_RETRY_AFTER_SECONDS,
  chaosEnabled,
  chaosSummary,
  clampChaos,
  type ChaosSettings,
} from "@/lib/chaos";
import type * as EmulatorChaos from "@/lib/emulator/chaos";

// MUST come before the store module is loaded: lib/state-store resolves its
// file path at import time, which is why the import below is deferred.
tempDataDir("chaos", { environment: "offline", credentials: false });

let chaos: typeof EmulatorChaos;

beforeAll(async () => {
  chaos = await import("@/lib/emulator/chaos");
});

/** `roll * 100 < rate` for every positive rate. */
const ALWAYS = 0;
/** Under 100% and over every other rate. */
const NEVER = 0.999999;

/** The two fields of an error body these tests read. */
interface ErrorBody {
  name: string;
  message: string;
}

function bodyOf(response: { body: unknown } | null): ErrorBody {
  // The emulator's own envelope, built two files away — not outside input.
  return response?.body as ErrorBody;
}

describe("clampChaos", () => {
  it("keeps values that are already in range", () => {
    const settings: ChaosSettings = {
      latencyMs: 250,
      errorRate: 30,
      rateLimitRate: 10,
      retryAfterSeconds: 12,
    };
    expect(clampChaos(settings)).toEqual(settings);
  });

  it("pulls every knob inside its bounds", () => {
    expect(
      clampChaos({
        latencyMs: 10_000_000,
        errorRate: 500,
        rateLimitRate: -20,
        retryAfterSeconds: 100_000,
      }),
    ).toEqual({
      latencyMs: CHAOS_MAX_LATENCY_MS,
      errorRate: 100,
      rateLimitRate: 0,
      retryAfterSeconds: CHAOS_MAX_RETRY_AFTER_SECONDS,
    });
  });

  it("rounds fractions — the emulator counts whole ms and whole percent", () => {
    expect(
      clampChaos({ ...CHAOS_OFF, latencyMs: 12.6, errorRate: 4.2 }),
    ).toEqual({ ...CHAOS_OFF, latencyMs: 13, errorRate: 4 });
  });

  it("falls back rather than propagating a value that is not a number", () => {
    expect(
      clampChaos({
        latencyMs: "nonsense",
        errorRate: undefined,
        rateLimitRate: null,
        retryAfterSeconds: {},
      }),
    ).toEqual(CHAOS_OFF);
  });

  it("reads the stored strings the config table hands back", () => {
    expect(
      clampChaos({
        latencyMs: "400",
        errorRate: "25",
        rateLimitRate: "5",
        retryAfterSeconds: "30",
      }),
    ).toEqual({
      latencyMs: 400,
      errorRate: 25,
      rateLimitRate: 5,
      retryAfterSeconds: 30,
    });
  });
});

describe("chaosEnabled", () => {
  it("is false with everything at rest", () => {
    expect(chaosEnabled(CHAOS_OFF)).toBe(false);
  });

  it("is true for any one knob being turned up", () => {
    expect(chaosEnabled({ ...CHAOS_OFF, latencyMs: 1 })).toBe(true);
    expect(chaosEnabled({ ...CHAOS_OFF, errorRate: 1 })).toBe(true);
    expect(chaosEnabled({ ...CHAOS_OFF, rateLimitRate: 1 })).toBe(true);
  });

  it("ignores Retry-After, which decorates a 429 rather than causing one", () => {
    expect(chaosEnabled({ ...CHAOS_OFF, retryAfterSeconds: 300 })).toBe(false);
  });
});

describe("chaosSummary", () => {
  it("names only the knobs that are on", () => {
    expect(chaosSummary({ ...CHAOS_OFF, errorRate: 25 })).toBe("25% 500s");
    expect(
      chaosSummary({
        latencyMs: 800,
        errorRate: 10,
        rateLimitRate: 5,
        retryAfterSeconds: 2,
      }),
    ).toBe("+800ms · 10% 500s · 5% 429s");
  });

  it("is empty when chaos is off", () => {
    expect(chaosSummary(CHAOS_OFF)).toBe("");
  });
});

describe("chaosFailure", () => {
  it("lets everything through when chaos is off, however the dice land", () => {
    expect(chaos.chaosFailure(CHAOS_OFF, ALWAYS, ALWAYS)).toBe(null);
  });

  it("answers 429 with the configured Retry-After", () => {
    const throttled = chaos.chaosFailure(
      { ...CHAOS_OFF, rateLimitRate: 100, retryAfterSeconds: 42 },
      ALWAYS,
      NEVER,
    );
    expect(throttled?.status).toBe(429);
    expect(throttled?.headers?.["Retry-After"]).toBe("42");
    expect(bodyOf(throttled).name).toBe("RATE_LIMIT_REACHED");
    // The message has to say WHY, or a 429 out of nowhere is a bug hunt.
    expect(bodyOf(throttled).message).toContain("chaos settings");
  });

  it("answers 500 when the error roll is under the rate", () => {
    const failed = chaos.chaosFailure(
      { ...CHAOS_OFF, errorRate: 100 },
      NEVER,
      ALWAYS,
    );
    expect(failed?.status).toBe(500);
    expect(bodyOf(failed).name).toBe("INTERNAL_SERVER_ERROR");
  });

  it("throttles before it errors — PayPal admits a request before serving it", () => {
    const both = chaos.chaosFailure(
      { ...CHAOS_OFF, errorRate: 100, rateLimitRate: 100 },
      ALWAYS,
      ALWAYS,
    );
    expect(both?.status).toBe(429);
  });

  it("rolls the two rates independently", () => {
    const settings = { ...CHAOS_OFF, errorRate: 50, rateLimitRate: 50 };
    // Throttle misses, error hits: a shared roll would have returned the 429.
    expect(chaos.chaosFailure(settings, 0.9, 0.1)?.status).toBe(500);
    expect(chaos.chaosFailure(settings, 0.1, 0.9)?.status).toBe(429);
    expect(chaos.chaosFailure(settings, 0.9, 0.9)).toBe(null);
  });

  it("never fires at 0% and always fires at 100%", () => {
    for (const roll of [0, 0.5, 0.999999]) {
      expect(
        chaos.chaosFailure({ ...CHAOS_OFF, errorRate: 0 }, NEVER, roll),
      ).toBe(null);
      expect(
        chaos.chaosFailure({ ...CHAOS_OFF, errorRate: 100 }, NEVER, roll)
          ?.status,
      ).toBe(500);
    }
  });
});

describe("persistence", () => {
  it("round-trips through the shared config, clamped", async () => {
    expect(await chaos.getChaosSettings()).toEqual(CHAOS_OFF);

    const stored = await chaos.setChaosSettings({
      latencyMs: 750,
      errorRate: 120,
      rateLimitRate: 15,
      retryAfterSeconds: 0,
    });
    expect(stored).toEqual({
      latencyMs: 750,
      errorRate: 100,
      rateLimitRate: 15,
      retryAfterSeconds: 1,
    });
    expect(await chaos.getChaosSettings()).toEqual(stored);

    // Turning it off is the same write with zeros — nothing lingers.
    await chaos.setChaosSettings(CHAOS_OFF);
    expect(chaosEnabled(await chaos.getChaosSettings())).toBe(false);
  });
});
