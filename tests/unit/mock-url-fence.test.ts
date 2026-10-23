/**
 * The STUDIO_MOCK_URL loopback fence (lib/env.ts).
 *
 * STUDIO_MOCK_URL is where Studio's own PayPal client points in offline mode,
 * and its origin is the one the recording proxy URL is built on: the
 * PAYPAL_API_BASE that Connect and the target card on Test Lab, API Explorer
 * and Workflows hand the developer to paste into their app (#1016, #1044). A
 * non-loopback value would redirect both off this machine, so it gets the same
 * fence STUDIO_PAYPAL_API_BASE has: ignored with a warning, and the loopback
 * default used instead.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

const DEFAULT_INTERNAL = "http://127.0.0.1:2999/api/mock";
const DEFAULT_PUBLIC = "http://localhost:2999/api/mock";
/** The one-URL config API Requests and Connect hand the developer (#1020). */
const DEFAULT_PROXY = "http://localhost:2999/api/paypal";

/**
 * env.ts warns once per process, so each case needs a fresh module instance
 * to observe (or not observe) its own warning.
 */
async function loadEnv(mockUrl?: string) {
  vi.resetModules();
  if (mockUrl === undefined) delete process.env.STUDIO_MOCK_URL;
  else process.env.STUDIO_MOCK_URL = mockUrl;
  return import("@/lib/env");
}

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  delete process.env.STUDIO_MOCK_URL;
});

describe("STUDIO_MOCK_URL", () => {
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
    // The proxy keeps the override's port, so a Studio served off 2999 never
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
      expect.stringContaining("Ignoring STUDIO_MOCK_URL"),
    );
  });
});

describe("isStudioApprovalPage (#1022)", () => {
  it.each([
    ["the return leg Studio hands out", "http://localhost:2999/approve", true],
    [
      "with the PayerID query",
      "http://localhost:2999/approve?token=I-1&PayerID=P",
      true,
    ],
    ["the cancel leg", "http://localhost:2999/approve?cancelled=1", true],
    ["an app on another loopback port", "http://localhost:3000/approve", false],
    ["another host for the same port", "http://127.0.0.1:2999/approve", false],
    ["another Studio path", "http://localhost:2999/approved", false],
    ["an unparseable stored url", "not a url", false],
    ["no url at all", undefined, false],
  ])("%s", async (_, url, expected) => {
    const env = await loadEnv();
    expect(env.isStudioApprovalPage(url)).toBe(expected);
  });

  it("follows STUDIO_MOCK_URL's origin, as the return leg does", async () => {
    const env = await loadEnv("http://127.0.0.1:4100/api/mock");
    expect(env.isStudioApprovalPage("http://127.0.0.1:4100/approve")).toBe(
      true,
    );
    expect(env.isStudioApprovalPage("http://localhost:2999/approve")).toBe(
      false,
    );
  });
});
