/**
 * The PAYPAL_EMULATOR_MOCK_URL loopback fence (lib/env.ts), and the bound port beneath
 * it (#1037).
 *
 * PAYPAL_EMULATOR_MOCK_URL is where PayPal Emulator's own PayPal client points in offline mode,
 * and its origin is the one the recording proxy URL is built on: the
 * PAYPAL_API_BASE that Connect and the target card on Test Lab, API Explorer
 * and Workflows hand the developer to paste into their app (#1016, #1044). A
 * non-loopback value would redirect both off this machine, so it gets the same
 * fence PAYPAL_EMULATOR_PAYPAL_API_BASE has: ignored with a warning, and PayPal Emulator's own
 * address used instead.
 *
 * "PayPal Emulator's own address" is the port Next is bound to, which `next dev` and
 * `next start` write to `process.env.PORT` once listening, and 2999 when
 * nothing has (#1037). Every case stubs PORT itself, so a value exported in
 * the developer's shell cannot decide one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

const DEFAULT_INTERNAL = "http://127.0.0.1:2999/api/mock";
const DEFAULT_PUBLIC = "http://localhost:2999/api/mock";
/** The one-URL config API Requests and Connect hand the developer (#1020). */
const DEFAULT_PROXY = "http://localhost:2999/api/paypal";

/**
 * env.ts warns once per process, so each case needs a fresh module instance
 * to observe (or not observe) its own warning. `undefined` removes the
 * variable for the case; vi.unstubAllEnvs restores whatever the shell had.
 */
async function loadEnv(mockUrl?: string, port?: string) {
  vi.resetModules();
  vi.stubEnv("PAYPAL_EMULATOR_MOCK_URL", mockUrl);
  vi.stubEnv("PORT", port);
  return import("@/lib/env");
}

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  vi.unstubAllEnvs();
});

describe("PAYPAL_EMULATOR_MOCK_URL", () => {
  it("defaults to loopback when unset", async () => {
    const env = await loadEnv();
    expect(env.getMockBaseUrl()).toBe(DEFAULT_INTERNAL);
    expect(env.getMockPublicUrl()).toBe(DEFAULT_PUBLIC);
    expect(env.getProxyBaseUrl()).toBe(DEFAULT_PROXY);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["http://127.0.0.1:4000/api/mock", "http://127.0.0.1:4000/api/paypal"],
    ["http://localhost:4000/api/mock", "http://localhost:4000/api/paypal"],
    ["http://[::1]:4000/api/mock", "http://[::1]:4000/api/paypal"],
  ])("accepts the loopback address %s", async (url, proxy) => {
    const env = await loadEnv(url);
    expect(env.getMockBaseUrl()).toBe(url);
    expect(env.getMockPublicUrl()).toBe(url);
    // The proxy keeps the override's port, so a PayPal Emulator served off 2999 never
    // hands out a base URL on a port nothing answers.
    expect(env.getProxyBaseUrl()).toBe(proxy);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    // A host that merely starts with "localhost" is not loopback.
    "http://localhost.evil.example/api/mock",
    "https://evil.example/api/mock",
    // Link-local metadata service — the classic SSRF target.
    "http://169.254.169.254/api/mock",
    "not-a-url",
  ])("ignores the non-loopback value %s, with a warning", async (url) => {
    const env = await loadEnv(url);
    expect(env.getMockBaseUrl()).toBe(DEFAULT_INTERNAL);
    expect(env.getMockPublicUrl()).toBe(DEFAULT_PUBLIC);
    expect(env.getProxyBaseUrl()).toBe(DEFAULT_PROXY);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring PAYPAL_EMULATOR_MOCK_URL"),
    );
  });
});

describe("the bound port beneath PAYPAL_EMULATOR_MOCK_URL (#1037)", () => {
  type Row = {
    mockUrl: string | undefined;
    port: string | undefined;
    origin: string;
    internal: string;
    /** The warning expected, by its opening words, or null for none. */
    warns: string | null;
  };

  // The precedence table: a loopback PAYPAL_EMULATOR_MOCK_URL wins, then the port Next
  // is bound to, then 2999. A PORT that is not a port in 1..65535 is fenced
  // like a non-loopback PAYPAL_EMULATOR_MOCK_URL: ignored, loudly, for 2999.
  it.each<[string, Row]>([
    [
      "PORT unset falls back to 2999",
      {
        mockUrl: undefined,
        port: undefined,
        origin: "http://localhost:2999",
        internal: DEFAULT_INTERNAL,
        warns: null,
      },
    ],
    [
      "PORT empty falls back to 2999",
      {
        mockUrl: undefined,
        port: "",
        origin: "http://localhost:2999",
        internal: DEFAULT_INTERNAL,
        warns: null,
      },
    ],
    [
      "PORT whitespace falls back to 2999",
      {
        mockUrl: undefined,
        port: "   ",
        origin: "http://localhost:2999",
        internal: DEFAULT_INTERNAL,
        warns: null,
      },
    ],
    [
      "PORT 4000 moves every self-address to 4000",
      {
        mockUrl: undefined,
        port: "4000",
        origin: "http://localhost:4000",
        internal: "http://127.0.0.1:4000/api/mock",
        warns: null,
      },
    ],
    [
      "a loopback PAYPAL_EMULATOR_MOCK_URL wins over PORT",
      {
        mockUrl: "http://127.0.0.1:4100/api/mock",
        port: "4000",
        origin: "http://127.0.0.1:4100",
        internal: "http://127.0.0.1:4100/api/mock",
        warns: null,
      },
    ],
    [
      "a non-loopback PAYPAL_EMULATOR_MOCK_URL is ignored, with a warning, for PORT",
      {
        mockUrl: "https://evil.example/api/mock",
        port: "4000",
        origin: "http://localhost:4000",
        internal: "http://127.0.0.1:4000/api/mock",
        warns: "Ignoring PAYPAL_EMULATOR_MOCK_URL",
      },
    ],
    [
      "an empty PAYPAL_EMULATOR_MOCK_URL is no override, so PORT decides",
      {
        mockUrl: "",
        port: "4000",
        origin: "http://localhost:4000",
        internal: "http://127.0.0.1:4000/api/mock",
        warns: null,
      },
    ],
    [
      "PORT 1, the lowest port, is accepted",
      {
        mockUrl: undefined,
        port: "1",
        origin: "http://localhost:1",
        internal: "http://127.0.0.1:1/api/mock",
        warns: null,
      },
    ],
    [
      "PORT 65535, the highest port, is accepted",
      {
        mockUrl: undefined,
        port: "65535",
        origin: "http://localhost:65535",
        internal: "http://127.0.0.1:65535/api/mock",
        warns: null,
      },
    ],
    ...[
      ["non-numeric", "abc"],
      ["zero", "0"],
      ["one past the highest port", "65536"],
      ["negative", "-1"],
      ["fractional", "4000.5"],
      // Spliced raw, this is userinfo 127.0.0.1:80 on the host evil.example.
      ["a userinfo injection", "80@evil.example"],
      ["a path injection", "4000/evil"],
    ].map(([kind, port]): [string, Row] => [
      `PORT ${kind} (${port}) is ignored, with a warning, for 2999`,
      {
        mockUrl: undefined,
        port,
        origin: "http://localhost:2999",
        internal: DEFAULT_INTERNAL,
        warns: "Ignoring PORT",
      },
    ]),
  ])("%s", async (_, { mockUrl, port, origin, internal, warns }) => {
    const env = await loadEnv(mockUrl, port);
    expect(env.getPayPalEmulatorOrigin()).toBe(origin);
    expect(env.getProxyBaseUrl()).toBe(`${origin}/api/paypal`);
    expect(env.getMockBaseUrl()).toBe(internal);
    expect(env.getApprovalReturnUrls().returnUrl).toBe(`${origin}/approve`);
    if (warns) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(warns));
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  });

  // HATEOAS links and the certificate URL the emulator hands out.
  it("mints the emulator's public links on the bound port", async () => {
    const env = await loadEnv(undefined, "4000");
    expect(env.getMockPublicUrl()).toBe("http://localhost:4000/api/mock");
  });

  // Next writes PORT after the socket is bound, so the answer is read per
  // call rather than frozen by whichever value was there when env.ts loaded.
  it("follows PORT set after the module loaded", async () => {
    const env = await loadEnv();
    expect(env.getPayPalEmulatorOrigin()).toBe("http://localhost:2999");
    vi.stubEnv("PORT", "4000");
    expect(env.getPayPalEmulatorOrigin()).toBe("http://localhost:4000");
    expect(env.getPayPalEmulatorPort()).toBe("4000");
  });
});

describe("isPayPalEmulatorApprovalPage (#1022)", () => {
  it.each([
    [
      "the return leg PayPal Emulator hands out",
      "http://localhost:2999/approve",
      true,
    ],
    [
      "with the PayerID query",
      "http://localhost:2999/approve?token=I-1&PayerID=P",
      true,
    ],
    ["the cancel leg", "http://localhost:2999/approve?cancelled=1", true],
    ["an app on another loopback port", "http://localhost:3000/approve", false],
    ["another host for the same port", "http://127.0.0.1:2999/approve", false],
    ["another PayPal Emulator path", "http://localhost:2999/approved", false],
    ["an unparseable stored url", "not a url", false],
    ["no url at all", undefined, false],
  ])("%s", async (_, url, expected) => {
    const env = await loadEnv();
    expect(env.isPayPalEmulatorApprovalPage(url)).toBe(expected);
  });

  it("follows PAYPAL_EMULATOR_MOCK_URL's origin, as the return leg does", async () => {
    const env = await loadEnv("http://127.0.0.1:4100/api/mock");
    expect(
      env.isPayPalEmulatorApprovalPage("http://127.0.0.1:4100/approve"),
    ).toBe(true);
    expect(
      env.isPayPalEmulatorApprovalPage("http://localhost:2999/approve"),
    ).toBe(false);
  });

  it("follows the bound port, as the return leg does", async () => {
    const env = await loadEnv(undefined, "4000");
    expect(
      env.isPayPalEmulatorApprovalPage("http://localhost:4000/approve"),
    ).toBe(true);
    expect(
      env.isPayPalEmulatorApprovalPage("http://localhost:2999/approve"),
    ).toBe(false);
  });
});
