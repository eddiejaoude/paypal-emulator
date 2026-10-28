/**
 * Live intent refuses the boot, and the API base can never resolve to live
 * PayPal (#274).
 *
 * This file is the replacement for the live gates Phase 1 deleted — the Test
 * Lab write gate, live mode's refusal of PAYPAL_EMULATOR_FORWARD_UNVERIFIED, and the
 * `liveWritesEnabled` / `assertLiveMutationAllowed` cases. Every one of those
 * asked the same question: given a process pointed at live PayPal, what does
 * PayPal Emulator disable? There is no such process any more, so the only questions
 * left are whether it starts at all and where its credentialed calls go.
 *
 * The trap the first half exists for: a `=== "true"` reading of
 * PAYPAL_EMULATOR_ALLOW_LIVE makes `PAYPAL_EMULATOR_ALLOW_LIVE=false` a silent carrier of live
 * intent — the operator wrote the variable down, PayPal Emulator read it as "no live
 * writes" and started anyway. The refusal keys on the variable being SET,
 * whatever it says, and `"false"` and `"0"` are pinned below because those
 * are the two values a truthiness check gets wrong.
 *
 * The second half is the other end of the same claim. `getApiBase()` has one
 * remaining seam, PAYPAL_EMULATOR_PAYPAL_API_BASE, and it is loopback-only: no value
 * it can take moves a credentialed call off this machine, and no value at all
 * puts it on a PayPal host other than the sandbox.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import {
  LIVE_REFUSAL_MESSAGE,
  assertNoLiveIntent,
  liveIntentDeclared,
} from "@/lib/env-flags";
import { tempDataDir } from "../support/temp-data-dir";

/**
 * The data dir has to be redirected before lib/env and lib/state-store load,
 * so it happens at module scope like every other file that opens PayPal Emulator's
 * state. Credentials and a sandbox environment are what make the second half
 * non-offline — an offline process answers with the emulator's URL and never
 * reaches the branch under test.
 */
tempDataDir("live-boot-refusal", {
  environment: "sandbox",
  credentials: true,
  noForwardUrl: true,
});

/**
 * `undefined` DELETES the variable rather than setting it empty — an empty
 * PAYPAL_EMULATOR_ALLOW_LIVE is itself live intent, so "unset" is the only way to
 * express the absence of it.
 */
function env(vars: {
  PAYPAL_ENVIRONMENT?: string;
  PAYPAL_EMULATOR_ALLOW_LIVE?: string;
}): void {
  vi.stubEnv("PAYPAL_ENVIRONMENT", vars.PAYPAL_ENVIRONMENT);
  vi.stubEnv("PAYPAL_EMULATOR_ALLOW_LIVE", vars.PAYPAL_EMULATOR_ALLOW_LIVE);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("liveIntentDeclared", () => {
  it.each(["live", "LIVE", "Live", " live ", "\tLIVE\n"])(
    "names PAYPAL_ENVIRONMENT=%o as live intent, canonically",
    (value) => {
      env({ PAYPAL_ENVIRONMENT: value });
      // The comparison is normalised, and the answer is the canonical
      // spelling whatever was typed. An exact `=== "live"` let
      // PAYPAL_ENVIRONMENT=LIVE — and a quoted `" live "`, since dotenv
      // keeps whitespace inside quotes — start the server, which then
      // resolved to sandbox mode and printed "not a recognised value" in
      // Settings: the silent downgrade this whole refusal exists to prevent
      // (#274 review). Reporting `live` rather than the operator's spelling
      // is what keeps the refusal one sentence docs can quote.
      expect(liveIntentDeclared()).toBe("PAYPAL_ENVIRONMENT=live");
    },
  );

  it.each(["true", "1", "yes", "false", "0", ""])(
    "names PAYPAL_EMULATOR_ALLOW_LIVE when it is set to %o",
    (value) => {
      env({ PAYPAL_ENVIRONMENT: "sandbox", PAYPAL_EMULATOR_ALLOW_LIVE: value });
      // No value, not even "false", is reported as the absence of intent: the
      // variable exists nowhere else in PayPal Emulator, so writing it down at all is
      // a request for the mode that no longer exists.
      expect(liveIntentDeclared()).toBe("PAYPAL_EMULATOR_ALLOW_LIVE");
    },
  );

  it("reports PAYPAL_ENVIRONMENT when both are set", () => {
    env({ PAYPAL_ENVIRONMENT: "live", PAYPAL_EMULATOR_ALLOW_LIVE: "true" });
    // One variable is named, and it is the one that decided the refusal —
    // the message tells the operator which line to delete first.
    expect(liveIntentDeclared()).toBe("PAYPAL_ENVIRONMENT=live");
  });

  it.each(["sandbox", "offline"])(
    "declares nothing for PAYPAL_ENVIRONMENT=%s",
    (environment) => {
      env({ PAYPAL_ENVIRONMENT: environment });
      expect(liveIntentDeclared()).toBeNull();
    },
  );

  it("declares nothing on a clean environment", () => {
    env({});
    expect(liveIntentDeclared()).toBeNull();
  });
});

describe("assertNoLiveIntent", () => {
  it.each(["live", "LIVE", "Live", " live "])(
    "refuses PAYPAL_ENVIRONMENT=%o with the whole refusal",
    (value) => {
      env({ PAYPAL_ENVIRONMENT: value });
      // Byte-identical for every spelling: the refusal is quoted verbatim in
      // SECURITY.md, so a message that echoed the operator's casing would
      // put four variants of one sentence in the docs' way.
      expect(() => assertNoLiveIntent()).toThrow(
        `Refusing to start: PAYPAL_ENVIRONMENT=live is set. ${LIVE_REFUSAL_MESSAGE}`,
      );
    },
  );

  it.each(["true", "1", "false", "0", ""])(
    "refuses PAYPAL_EMULATOR_ALLOW_LIVE=%o",
    (value) => {
      env({ PAYPAL_ENVIRONMENT: "sandbox", PAYPAL_EMULATOR_ALLOW_LIVE: value });
      expect(() => assertNoLiveIntent()).toThrow(
        `Refusing to start: PAYPAL_EMULATOR_ALLOW_LIVE is set. ${LIVE_REFUSAL_MESSAGE}`,
      );
    },
  );

  it("names only the variable that decided it", () => {
    env({ PAYPAL_EMULATOR_ALLOW_LIVE: "false" });
    // The value is deliberately absent from the message: PAYPAL_EMULATOR_ALLOW_LIVE
    // has no accepted value, so quoting "false" back would read as a
    // complaint about the value rather than about the line.
    const message = thrownMessage();
    expect(message).toContain("PAYPAL_EMULATOR_ALLOW_LIVE is set");
    expect(message).not.toContain("false");
    expect(message).not.toContain("PAYPAL_ENVIRONMENT");
  });

  it("quotes the refusal message verbatim, whichever variable declared it", () => {
    for (const vars of [
      { PAYPAL_ENVIRONMENT: "live" },
      { PAYPAL_EMULATOR_ALLOW_LIVE: "false" },
    ]) {
      env(vars);
      // Docs and the boot log quote this sentence; a paraphrase in either
      // direction is a mismatch someone has to chase.
      expect(thrownMessage()).toContain(LIVE_REFUSAL_MESSAGE);
    }
  });

  it.each(["sandbox", "offline"])(
    "starts normally with PAYPAL_ENVIRONMENT=%s",
    (environment) => {
      env({ PAYPAL_ENVIRONMENT: environment });
      expect(() => assertNoLiveIntent()).not.toThrow();
    },
  );

  it("starts normally on a clean environment", () => {
    env({});
    expect(() => assertNoLiveIntent()).not.toThrow();
  });
});

/**
 * The warning is emitted once per process, guarded by a module-level flag,
 * and the cases above already call `assertNoLiveIntent()` with
 * PAYPAL_ENVIRONMENT set — which spends it. Re-importing after
 * `vi.resetModules()` is the only way to observe the FIRST warning, so the
 * specifier is deliberately loaded at runtime here rather than statically.
 */
async function freshAssertNoLiveIntent(): Promise<() => void> {
  vi.resetModules();
  const mod = await import("@/lib/env-flags");
  return mod.assertNoLiveIntent;
}

describe("a PAYPAL_ENVIRONMENT that is no longer read", () => {
  /**
   * An install can carry `PAYPAL_ENVIRONMENT=offline` in `.env.local` and
   * mean it, but nothing maps that variable to a mode any more:
   * `pinnedOfflineByEnv()` is false because the only pin is PAYPAL_EMULATOR_OFFLINE,
   * so with a sandbox profile stored the first dashboard load runs a real
   * token exchange against PayPal — the exact opposite of what the operator
   * wrote down. Sandbox money, so not dangerous; silently inverting an
   * operator's instruction is still not something a tool gets to do quietly,
   * and this is the one place that already reads the variable.
   */
  it.each(["offline", "sandbox"])(
    "warns that PAYPAL_ENVIRONMENT=%s is ignored, and points at PAYPAL_EMULATOR_OFFLINE",
    async (value) => {
      env({ PAYPAL_ENVIRONMENT: value });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const assertFresh = await freshAssertNoLiveIntent();

      // Still starts: a non-live value is not live intent, so the boot is
      // not refused — the operator is told, not stopped.
      expect(assertFresh).not.toThrow();

      expect(warn).toHaveBeenCalledWith(
        `[paypal-emulator] PAYPAL_ENVIRONMENT=${value} is no longer read: PayPal Emulator runs ` +
          "against the PayPal sandbox or fully offline. Pin offline with " +
          "PAYPAL_EMULATOR_OFFLINE=1 instead.",
      );
    },
  );

  it("warns once per process, not on every call", async () => {
    env({ PAYPAL_ENVIRONMENT: "offline" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const assertFresh = await freshAssertNoLiveIntent();

    assertFresh();
    assertFresh();
    assertFresh();

    // `register()` is not the only caller, and a line repeated on every
    // resolution is a line an operator learns to scroll past.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("says nothing when the variable is unset or empty", async () => {
    for (const value of [undefined, "", "   "]) {
      env({ PAYPAL_ENVIRONMENT: value });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const assertFresh = await freshAssertNoLiveIntent();

      expect(assertFresh).not.toThrow();
      // Nothing was written down, so there is nothing to tell anyone about.
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    }
  });

  it("does not warn when the value is live: that is the refusal's job", async () => {
    env({ PAYPAL_ENVIRONMENT: "live" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const assertFresh = await freshAssertNoLiveIntent();

    expect(assertFresh).toThrow(LIVE_REFUSAL_MESSAGE);
    // "is no longer read" next to a refusal that just named the same
    // variable would read as two contradictory verdicts on one line.
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("LIVE_REFUSAL_MESSAGE", () => {
  it("says what PayPal Emulator does run against, and what to do about it", () => {
    // The refusal is the only place an operator learns that live is not a
    // mode PayPal Emulator has, so it names both modes it does have and the fix.
    expect(LIVE_REFUSAL_MESSAGE).toContain("never targets PayPal live");
    expect(LIVE_REFUSAL_MESSAGE).toContain("PayPal sandbox");
    expect(LIVE_REFUSAL_MESSAGE).toContain("offline");
    expect(LIVE_REFUSAL_MESSAGE).toContain("Remove the variable and restart.");
  });

  it("offers no opt-in", () => {
    // No PAYPAL_EMULATOR_ALLOW_LIVE=..., no "set X to continue": there is nothing to
    // set, and a message that hints otherwise invites the next attempt.
    expect(LIVE_REFUSAL_MESSAGE).not.toMatch(/=\s*(true|1)/);
  });
});

/** The message `assertNoLiveIntent` threw, or a failure if it threw nothing. */
function thrownMessage(): string {
  try {
    assertNoLiveIntent();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("assertNoLiveIntent did not refuse");
}

describe("getApiBase", () => {
  const SANDBOX = "https://api-m.sandbox.paypal.com";
  const LOOPBACK = "http://127.0.0.1:4010";

  let warn: MockInstance<typeof console.warn>;

  beforeAll(async () => {
    // "real" is what a synced sandbox leaves behind, and the only data source
    // that puts a credentialed process on PayPal's host at all. Imported
    // here, not at the top, so the `tempDataDir` call above has already run
    // when lib/state-store first reads the data dir. Belt and braces since
    // #285: that path is resolved per use, not captured at module load.
    const { setDataSource } = await import("@/lib/state-store");
    await setDataSource("real");
  });

  /**
   * lib/env warns once per process about an ignored or honoured override, so
   * each case needs its own module instance to observe its own warning —
   * which is what makes the import dynamic rather than static.
   */
  async function loadEnv(apiBase?: string) {
    vi.resetModules();
    vi.stubEnv("PAYPAL_EMULATOR_PAYPAL_API_BASE", apiBase);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    return import("@/lib/env");
  }

  it("resolves the sandbox host with no override set", async () => {
    const env = await loadEnv();
    expect(await env.getApiBase()).toBe(SANDBOX);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    // PayPal's own live authority under its other name — a host that is not
    // the sandbox is refused for being remote, not for being recognised.
    // Assembled from its labels, not written out: the literal appears
    // nowhere in the tree and tests/unit/no-live-host.test.ts keeps it that
    // way, so a case that exercises the real host cannot reintroduce it as
    // a string the next reader copies (#274).
    `https://${["api", "paypal", "com"].join(".")}`,
    // The suffix trick: the sandbox host as a LABEL of somebody else's domain.
    "https://api-m.sandbox.paypal.com.evil.example",
    "http://169.254.169.254",
  ])("refuses the non-loopback override %s", async (base) => {
    const env = await loadEnv(base);
    expect(await env.getApiBase()).toBe(SANDBOX);
    expect(env.getApiBaseOverride()).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring PAYPAL_EMULATOR_PAYPAL_API_BASE"),
    );
  });

  it("honours a loopback override, which is the whole of the seam", async () => {
    const env = await loadEnv(LOOPBACK);
    expect(await env.getApiBase()).toBe(LOOPBACK);
    expect(env.getApiBaseOverride()).toBe(LOOPBACK);
    // Announced, because a credentialed process talking to a stand-in must
    // not be able to look like one talking to PayPal.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("PAYPAL_EMULATOR_PAYPAL_API_BASE"),
    );
  });

  it.each(["sandbox", undefined, "live", "LIVE"])(
    "resolves the sandbox host with PAYPAL_ENVIRONMENT=%o",
    async (environment) => {
      // The former live branch read PAYPAL_ENVIRONMENT to choose between two
      // PayPal hosts. Its replacement reads nothing at all, so there is no
      // value left to type that changes the answer — `live` included, which
      // is the only one worth typing: this file loads the resolver directly
      // rather than going through instrumentation's `register()`, so the
      // stub below reaches the resolver with the boot refusal bypassed.
      // (tests/unit/env-credentials-inert.test.ts is the file that does call
      // the real `register()`.) A process that DID declare live intent and
      // somehow started still resolves the sandbox.
      vi.stubEnv("PAYPAL_ENVIRONMENT", environment);
      const env = await loadEnv();
      expect(await env.getApiBase()).toBe(SANDBOX);
    },
  );

  it("resolves the emulator, never a PayPal host, when pinned offline", async () => {
    // PAYPAL_EMULATOR_OFFLINE=1 is the pin now; PAYPAL_ENVIRONMENT=offline does
    // nothing, which is why the stub below is the one that has to work.
    vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
    const env = await loadEnv();
    const { hostname } = new URL(await env.getApiBase());
    expect(["127.0.0.1", "localhost", "[::1]"]).toContain(hostname);
  });
});
