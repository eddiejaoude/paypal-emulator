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
 *
 * Since #1015 the target has two sources: PAYPAL_EMULATOR_FORWARD_URL, and the value
 * Settings stores in state.json. The precedence between them, the loopback
 * fence on the stored one, and the Server Action that writes it are pinned
 * here too, because all three answer the same question this file is about:
 * where does a delivery go.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkForwardTarget, forwardTargetConfig } from "@/lib/forward-target";
import {
  forwardTargetProblem,
  forwardUrlSetting,
  getForwardUrl,
  hasForwardUrl,
  shadowedForwardUrl,
  MAX_FORWARD_URL_LENGTH,
} from "@/lib/env";
import {
  FORWARD_URL_KEY,
  setConfig,
  storedForwardUrlSync,
} from "@/lib/state-store";
import { FORWARD_TARGET_ENV_LOCKED } from "@/lib/mode-copy";
import {
  saveForwardTarget,
  type ForwardTargetResult,
} from "@/app/actions/webhook";
import { tempDataDir } from "../support/temp-data-dir";
import { at } from "../support/at";

/** The headers the Server Action under test reads its caller from. */
const request = vi.hoisted(() => ({
  headers: new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

tempDataDir("forward-target", { environment: "sandbox", credentials: true });

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  request.headers = new Headers({ host: "127.0.0.1:2999" });
  await setConfig(FORWARD_URL_KEY, "");
});

describe("forwardTargetConfig", () => {
  it("reports nothing configured when no forward URL is set", () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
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
      "PAYPAL_EMULATOR_FORWARD_URL",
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
    vi.stubEnv(
      "PAYPAL_EMULATOR_FORWARD_URL",
      "https://hooks.example.test/paypal",
    );
    expect(forwardTargetConfig().host).toBe("hooks.example.test");
  });

  it("refuses an unparseable URL outright instead of leaving it unprobed", () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "not a url");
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
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_UNVERIFIED", "true");
    for (const url of ["", "http://127.0.0.1:3001/hook", "not a url"]) {
      vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", url);
      expect(forwardTargetConfig().unverifiedBypass).toBe(true);
    }
  });

  it("treats any value other than true as no bypass", () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "http://127.0.0.1:3001/hook");
    for (const flag of ["", "1", "TRUE", "yes"]) {
      vi.stubEnv("PAYPAL_EMULATOR_FORWARD_UNVERIFIED", flag);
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
      "PAYPAL_EMULATOR_FORWARD_URL",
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
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "http://127.0.0.1:3001/hook");
    expect((await checkForwardTarget()).reachable).toBe(false);
  });

  it("does not dial an unparseable target", async () => {
    // `new URL()` would throw here, so the short-circuit is what keeps the
    // health check from crashing as well as from wasting the probe.
    const probe = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "not a url");

    expect(await checkForwardTarget()).toMatchObject({
      configured: true,
      host: "not a url",
      reachable: false,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not dial when nothing is configured", async () => {
    const probe = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");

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
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "http://127.0.0.1:3001/hook");

    const pending = checkForwardTarget();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(pending).resolves.toMatchObject({ reachable: false });
  });
});

const SETTINGS_TARGET = "http://127.0.0.1:3000/api/webhooks/paypal";
const ENV_TARGET = "http://192.168.1.20:4000/hook";

describe("where the forward target comes from", () => {
  it("uses the target stored from Settings when the env var is unset", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    await setConfig(FORWARD_URL_KEY, SETTINGS_TARGET);

    expect(forwardUrlSetting()).toEqual({
      url: SETTINGS_TARGET,
      source: "settings",
    });
    expect(getForwardUrl()).toBe(SETTINGS_TARGET);
    expect(hasForwardUrl()).toBe(true);
    // The header chip reads the same answer, so it stops saying "off".
    expect(forwardTargetConfig()).toMatchObject({
      configured: true,
      host: "127.0.0.1:3000",
    });
  });

  it("lets PAYPAL_EMULATOR_FORWARD_URL win over a stored target", async () => {
    await setConfig(FORWARD_URL_KEY, SETTINGS_TARGET);
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", ENV_TARGET);

    // Env-only values keep their old reach: a LAN host is fine from there.
    expect(forwardUrlSetting()).toEqual({ url: ENV_TARGET, source: "env" });
    expect(getForwardUrl()).toBe(ENV_TARGET);
    // The stored one is reported as waiting behind it, for the locked field.
    expect(shadowedForwardUrl()).toBe(SETTINGS_TARGET);
  });

  it("reports no shadowed target without the env var, or with nothing stored", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    await setConfig(FORWARD_URL_KEY, SETTINGS_TARGET);
    expect(shadowedForwardUrl()).toBeNull();
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", ENV_TARGET);
    await setConfig(FORWARD_URL_KEY, "");
    expect(shadowedForwardUrl()).toBeNull();
  });

  it("reports nothing when neither is set, and an empty stored value is none", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    expect(forwardUrlSetting()).toBeNull();
    await setConfig(FORWARD_URL_KEY, "");
    expect(getForwardUrl()).toBe("");
    expect(hasForwardUrl()).toBe(false);
  });

  it("ignores a stored target that is not loopback, whoever wrote it", async () => {
    // Settings never stores one, but state.json is a file: the fence is
    // re-applied on the way out so a hand edit cannot send deliveries off
    // the machine either.
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await setConfig(FORWARD_URL_KEY, ENV_TARGET);

    expect(getForwardUrl()).toBe("");
    expect(forwardTargetConfig().configured).toBe(false);
  });
});

describe("forwardTargetProblem", () => {
  /** Loopback http(s) URLs Settings stores as typed. */
  const ACCEPTED = [
    "http://localhost:3000/api/webhooks/paypal",
    "http://127.0.0.1:3000/api/webhooks/paypal",
    "http://[::1]:3000/hook",
    "https://localhost/hook",
    // Port and path are the developer's business.
    "http://localhost",
    "http://localhost:65535/a?b=c#d",
    // Exactly at the limit.
    `http://localhost/${"a".repeat(MAX_FORWARD_URL_LENGTH - "http://localhost/".length)}`,
  ];

  it.each(ACCEPTED)("accepts %s", (value) => {
    expect(forwardTargetProblem(value)).toBeNull();
  });

  /** [boundary, value, a phrase the refusal must carry] */
  const REFUSED: ReadonlyArray<[string, string, RegExp]> = [
    ["whitespace only", "   ", /only spaces/],
    ["a tab and a newline", "\t\n", /only spaces/],
    ["leading whitespace", " http://localhost:3000/hook", /spaces/],
    ["trailing whitespace", "http://localhost:3000/hook ", /spaces/],
    ["inner whitespace", "http://localhost:3000/my hook", /spaces/],
    // `new URL` reads "localhost:" as a scheme, so this is a scheme refusal.
    ["a host with no scheme", "localhost:3000/hook", /http:\/\/ or https/],
    ["unparseable", "notaurl", /cannot read that as a URL/],
    ["a scheme with nothing after it", "http://", /cannot read that/],
    ["a non-http scheme", "ftp://localhost/hook", /http:\/\/ or https:\/\//],
    ["a javascript: URL", "javascript:alert(1)", /http:\/\/ or https:\/\//],
    ["a file: URL", "file:///etc/passwd", /http:\/\/ or https:\/\//],
    ["a LAN host", ENV_TARGET, /only forwards to this machine/],
    ["a public host", "https://example.com/hook", /only forwards to this/],
    [
      "a lookalike of localhost",
      "http://localhost.example.com/hook",
      /only forwards to this machine/,
    ],
    [
      "loopback only in the userinfo",
      "http://127.0.0.1@example.com/hook",
      /only forwards to this machine/,
    ],
    ["0.0.0.0, which is not loopback", "http://0.0.0.0:3000/hook", /only/],
    [
      "one character over the limit",
      `http://localhost/${"a".repeat(MAX_FORWARD_URL_LENGTH - "http://localhost/".length + 1)}`,
      new RegExp(`${MAX_FORWARD_URL_LENGTH} characters`),
    ],
  ];

  it.each(REFUSED)("refuses %s", (_boundary, value, phrase) => {
    expect(forwardTargetProblem(value)).toMatch(phrase);
  });

  it("names PAYPAL_EMULATOR_FORWARD_URL as the way to reach another host", () => {
    expect(forwardTargetProblem(ENV_TARGET)).toContain(
      "PAYPAL_EMULATOR_FORWARD_URL",
    );
  });
});

describe("saveForwardTarget", () => {
  it("stores a loopback target and the next read uses it, no restart", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    const result = await saveForwardTarget(SETTINGS_TARGET);

    expect(result).toEqual({ success: true, url: SETTINGS_TARGET });
    expect(storedForwardUrlSync()).toBe(SETTINGS_TARGET);
    expect(getForwardUrl()).toBe(SETTINGS_TARGET);
  });

  it("clears the stored target when given an empty value", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    await setConfig(FORWARD_URL_KEY, SETTINGS_TARGET);

    expect(await saveForwardTarget("")).toEqual({ success: true, url: "" });
    expect(storedForwardUrlSync()).toBe("");
    expect(hasForwardUrl()).toBe(false);
  });

  it.each([
    ["whitespace", "   "],
    ["an unparseable URL", "notaurl"],
    ["a non-http scheme", "ftp://localhost/hook"],
    ["a non-loopback host", ENV_TARGET],
  ])("refuses %s and stores nothing", async (_boundary, value) => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    await setConfig(FORWARD_URL_KEY, SETTINGS_TARGET);

    const result = await saveForwardTarget(value);

    expect(result.success).toBe(false);
    expect(result.error).toBe(forwardTargetProblem(value));
    // The target that was there is still the one in effect.
    expect(storedForwardUrlSync()).toBe(SETTINGS_TARGET);
  });

  it("refuses a value that is not text, and stores nothing", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    // A Server Action is a public endpoint: the client can send anything,
    // and the declared parameter type is no guarantee of what arrives.
    const fromAnyCaller = saveForwardTarget as (
      value: unknown,
    ) => Promise<ForwardTargetResult>;
    const result = await fromAnyCaller(42);
    expect(result.success).toBe(false);
    expect(storedForwardUrlSync()).toBe("");
  });

  it("refuses to store anything while PAYPAL_EMULATOR_FORWARD_URL is set", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", ENV_TARGET);

    for (const value of [SETTINGS_TARGET, ""]) {
      expect(await saveForwardTarget(value)).toEqual({
        success: false,
        error: FORWARD_TARGET_ENV_LOCKED,
      });
    }
    expect(storedForwardUrlSync()).toBe("");
  });

  it("refuses a request with a non-local Origin, and stores nothing", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    request.headers = new Headers({
      host: "127.0.0.1:2999",
      origin: "https://attacker.example",
    });

    await expect(saveForwardTarget(SETTINGS_TARGET)).rejects.toThrow(
      /cross-origin/,
    );
    expect(storedForwardUrlSync()).toBe("");
  });

  it("refuses a tunnelled request, and stores nothing", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWARD_URL", "");
    request.headers = new Headers({
      host: "random-words.trycloudflare.com",
      "cf-ray": "1",
    });

    await expect(saveForwardTarget(SETTINGS_TARGET)).rejects.toThrow(
      /localhost/,
    );
    expect(storedForwardUrlSync()).toBe("");
  });
});
