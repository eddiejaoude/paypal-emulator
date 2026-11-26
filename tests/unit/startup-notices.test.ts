/**
 * The lines the boot prints about the environment itself: what
 * PAYPAL_EMULATOR_TRUSTED_HOSTS widened or ignored (#1186), and every
 * PAYPAL_EMULATOR_* variable PayPal Emulator does not read (#1221).
 *
 * Driven through the REAL boot hook, because what the issues ask is about the
 * boot: printed under CI and PAYPAL_EMULATOR_E2E, where the wiring block is
 * silent; never past a refusal; nothing when there is nothing to say.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import { PAYPAL_EMULATOR_ENV_NAMES } from "@/lib/env-names.mjs";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("startup-notices", {
  environment: null,
  credentials: false,
  noForwardUrl: true,
});

let warn: MockInstance<typeof console.warn>;

/** The warn lines a boot printed, in order. */
function warned(): string[] {
  return warn.mock.calls.map((call) => String(call[0]));
}

const UNKNOWN_LINE = (name: string) =>
  `[paypal-emulator] Ignoring ${name}: PayPal Emulator does not read a ` +
  "variable by that name. Check the spelling against the Configuration " +
  "page, /docs/configuration.";

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("CI", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_E2E", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_ALLOW_LIVE", undefined);
  vi.stubEnv("PAYPAL_ENVIRONMENT", undefined);
  vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", undefined);
  // Whatever unknown name the developer's shell exported must not decide
  // "nothing new prints": each case sets the names it is about.
  for (const name of Object.keys(process.env)) {
    if (
      name.startsWith("PAYPAL_EMULATOR_") &&
      !PAYPAL_EMULATOR_ENV_NAMES.includes(name)
    ) {
      vi.stubEnv(name, undefined);
    }
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function runRegister(): Promise<void> {
  const { register } = await import("@/instrumentation");
  await register();
}

describe("PAYPAL_EMULATOR_TRUSTED_HOSTS at startup", () => {
  it("prints nothing when it is unset", async () => {
    await runRegister();
    expect(warned()).toEqual([]);
  });

  it.each([
    ["no CI flag", undefined, undefined],
    ["CI=true", "CI", "true"],
    ["PAYPAL_EMULATOR_E2E=1", "PAYPAL_EMULATOR_E2E", "1"],
  ])(
    "names the widened hosts and each ignored entry under %s",
    async (_name, variable, value) => {
      if (variable) vi.stubEnv(variable, value);
      vi.stubEnv(
        "PAYPAL_EMULATOR_TRUSTED_HOSTS",
        "10.0.2.2,localhost,paypal-emulator,*.local",
      );

      await runRegister();

      expect(warned()).toEqual([
        "[paypal-emulator] PAYPAL_EMULATOR_TRUSTED_HOSTS: also accepting " +
          "requests addressed to 10.0.2.2, paypal-emulator. Anyone who can " +
          "reach this port under those names can use PayPal Emulator and " +
          "its sandbox credentials. Origin checks and the tunnel gate are " +
          "unchanged.",
        '[paypal-emulator] Ignoring "*.local" in PAYPAL_EMULATOR_TRUSTED_HOSTS: ' +
          "wildcards are not accepted. List each host name.",
      ]);
    },
  );

  it("prints nothing when it lists loopback names only", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "localhost, 127.0.0.1");
    await runRegister();
    expect(warned()).toEqual([]);
  });
});

describe("unknown PAYPAL_EMULATOR_* variables at startup", () => {
  it("names a misspelled variable once and boots on", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_FORWAD_URL", "x");
    await runRegister();
    expect(warned()).toEqual([UNKNOWN_LINE("PAYPAL_EMULATOR_FORWAD_URL")]);
  });

  it("warns about a near miss of the trusted hosts variable, after its own lines", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOST", "10.0.2.2");
    await runRegister();
    expect(warned()).toEqual([
      expect.stringContaining("also accepting requests addressed to 10.0.2.2."),
      UNKNOWN_LINE("PAYPAL_EMULATOR_TRUSTED_HOST"),
    ]);
  });

  it("prints nothing new when every name is one PayPal Emulator reads", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_OFFLINE", "1");
    vi.stubEnv("PAYPAL_EMULATOR_POLL_INTERVAL_MS", "10000");
    await runRegister();
    expect(warned()).toEqual([]);
  });

  it("still exits on a live-intent refusal, without the warning", async () => {
    vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
    vi.stubEnv("PAYPAL_EMULATOR_FORWAD_URL", "x");
    vi.stubEnv("PAYPAL_EMULATOR_TRUSTED_HOSTS", "10.0.2.2");
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      errors.push(String(msg));
    });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit");
    });

    await expect(runRegister()).rejects.toThrow("process.exit");

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).toContain("live");
    expect(warned()).toEqual([]);
  });
});
