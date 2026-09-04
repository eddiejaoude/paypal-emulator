/**
 * The webhook forward target, as the header chip reads it (#183).
 *
 * The split in lib/forward-target.ts is the behaviour under test:
 * `forwardTargetConfig()` is pure environment reads and must never dial
 * anything (the dashboard layout calls it on every server render, above the
 * Suspense boundary), while `checkForwardTarget()` adds the one verdict that
 * needs the network.
 *
 * Three states, not two: `reachable` is `null` until something has actually
 * probed, `false` only once a probe — or an unparseable URL — has earned it.
 * The malformed-URL branch had no coverage at all, because every e2e server
 * sets either a well-formed URL or none, so nothing pinned that an
 * undeliverable target is refused WITHOUT a probe.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkForwardTarget, forwardTargetConfig } from "@/lib/forward-target";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

tempDataDir("forward-target", { environment: "sandbox", credentials: true });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("forwardTargetConfig", () => {
  it("reports nothing configured when no forward URL is set", () => {
    vi.stubEnv("STUDIO_FORWARD_URL", "");
    expect(forwardTargetConfig()).toEqual({
      configured: false,
      url: null,
      host: null,
      reachable: null,
      unverifiedBypass: false,
    });
  });

  it("reduces a configured URL to host:port and leaves it unprobed", () => {
    vi.stubEnv(
      "STUDIO_FORWARD_URL",
      "http://localhost:3001/api/webhooks/paypal",
    );
    expect(forwardTargetConfig()).toEqual({
      configured: true,
      url: "http://localhost:3001/api/webhooks/paypal",
      // Just the authority, so the nav can show it without the path.
      host: "localhost:3001",
      // Not `false`: nothing has dialled the target, so neither verdict has
      // been earned and the chip stays neutral.
      reachable: null,
      unverifiedBypass: false,
    });
  });

  it("keeps the default port implicit, exactly as URL parsing reports it", () => {
    vi.stubEnv("STUDIO_FORWARD_URL", "https://hooks.example.test/paypal");
    expect(forwardTargetConfig().host).toBe("hooks.example.test");
  });

  it("refuses an unparseable URL outright instead of leaving it unprobed", () => {
    vi.stubEnv("STUDIO_FORWARD_URL", "not a url");
    expect(forwardTargetConfig()).toEqual({
      configured: true,
      // Configured, and reported verbatim: the developer set something, and
      // the chip has to show what it was to be fixable.
      url: "not a url",
      host: "not a url",
      // A URL that cannot be parsed can never be delivered to, and no probe
      // is going to change that verdict.
      reachable: false,
      unverifiedBypass: false,
    });
  });

  it("reports the unverified-forward bypass in every branch", () => {
    vi.stubEnv("STUDIO_FORWARD_UNVERIFIED", "true");
    for (const url of ["", "http://127.0.0.1:3001/hook", "not a url"]) {
      vi.stubEnv("STUDIO_FORWARD_URL", url);
      expect(forwardTargetConfig().unverifiedBypass).toBe(true);
    }
  });

  it("does not report the bypass when live mode has refused it", () => {
    // STUDIO_FORWARD_UNVERIFIED is requested but blocked in live mode, and the
    // chip must show what Studio HONOURS, not what was asked for.
    vi.stubEnv("STUDIO_FORWARD_UNVERIFIED", "true");
    vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
    vi.stubEnv("STUDIO_FORWARD_URL", "http://127.0.0.1:3001/hook");
    expect(forwardTargetConfig().unverifiedBypass).toBe(false);
  });

  it("treats any value other than true as no bypass", () => {
    vi.stubEnv("STUDIO_FORWARD_URL", "http://127.0.0.1:3001/hook");
    for (const flag of ["", "1", "TRUE", "yes"]) {
      vi.stubEnv("STUDIO_FORWARD_UNVERIFIED", flag);
      expect(forwardTargetConfig().unverifiedBypass).toBe(false);
    }
  });
});

describe("checkForwardTarget", () => {
  it("probes the origin, not the webhook path", async () => {
    // The webhook route only accepts POST and would answer 405, so the probe
    // asks the origin instead — and any answer means the server is up.
    const probe = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubEnv(
      "STUDIO_FORWARD_URL",
      "http://127.0.0.1:3001/api/webhooks/paypal",
    );

    const health = await checkForwardTarget();

    expect(health.reachable).toBe(true);
    const call = at(probe.mock.calls, 0);
    expect(call[0]).toBe("http://127.0.0.1:3001");
    expect(call[1]?.method).toBe("GET");
  });

  it("reports unreachable when the probe is refused", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"));
    vi.stubEnv("STUDIO_FORWARD_URL", "http://127.0.0.1:3001/hook");
    expect((await checkForwardTarget()).reachable).toBe(false);
  });

  it("does not dial an unparseable target", async () => {
    // `new URL()` would throw here, so the short-circuit is what keeps the
    // health check from crashing as well as from wasting the probe.
    const probe = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("STUDIO_FORWARD_URL", "not a url");

    expect(await checkForwardTarget()).toMatchObject({
      configured: true,
      host: "not a url",
      reachable: false,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not dial when nothing is configured", async () => {
    const probe = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("STUDIO_FORWARD_URL", "");

    expect(await checkForwardTarget()).toMatchObject({
      configured: false,
      // Still unprobed rather than unreachable: there was nothing to probe.
      reachable: null,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("abandons a hanging probe rather than waiting on a dead server", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );
    vi.stubEnv("STUDIO_FORWARD_URL", "http://127.0.0.1:3001/hook");

    const pending = checkForwardTarget();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(pending).resolves.toMatchObject({ reachable: false });
  });
});
