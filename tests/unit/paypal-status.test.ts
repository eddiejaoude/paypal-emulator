/**
 * "Check PayPal status" (#1192): one read of PayPal's undocumented status
 * feed, made only on a press (lib/paypal-status.ts). `fetch` is stubbed, so
 * nothing here leaves the machine; the shapes are the capture the issue
 * records (2026-10-29: `{ result: [{ name, status: { production, sandbox } }] }`)
 * and the ways an unpublished feed can stop matching it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock, MockInstance } from "vitest";

import {
  checkSandboxStatus,
  PAYPAL_STATUS_TIMEOUT_MS,
  sandboxStatusOf,
} from "@/lib/paypal-status";
import { PAYPAL_STATUS_FEED_URL } from "@/lib/paypal-errors";

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

const component = (name: string, sandbox: unknown) => ({
  name,
  status: { production: "Operational", sandbox },
});

const feed = (...components: unknown[]) =>
  new Response(JSON.stringify({ result: components }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

let fetchMock: Mock;
let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  warn.mockRestore();
});

describe("checkSandboxStatus", () => {
  it("makes one GET to the feed with a timeout, no credentials and no body", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValue(feed(component("REST APIs", "Operational")));
    await checkSandboxStatus();
    expect(timeout).toHaveBeenCalledWith(PAYPAL_STATUS_TIMEOUT_MS);
    expect(PAYPAL_STATUS_TIMEOUT_MS).toBe(5_000);
    timeout.mockRestore();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(PAYPAL_STATUS_FEED_URL);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(init.headers ?? {})).toEqual(["accept"]);
  });

  it("reports operational when every reporting component is", async () => {
    fetchMock.mockResolvedValue(
      feed(
        component("REST APIs", "Operational"),
        component("Checkout", "Operational"),
        component("Venmo", null),
      ),
    );
    const report = await checkSandboxStatus();
    expect(report.state).toBe("operational");
    expect(report.problems).toEqual([]);
    expect(Number.isNaN(Date.parse(report.checkedAt))).toBe(false);
  });

  it("lists every component whose sandbox status is not operational", async () => {
    fetchMock.mockResolvedValue(
      feed(
        component("REST APIs", "Degraded Performance"),
        component("Checkout", "Operational"),
        component("Webhooks", "Major Outage"),
      ),
    );
    const report = await checkSandboxStatus();
    expect(report.state).toBe("problem");
    expect(report.problems).toEqual([
      { name: "REST APIs", status: "Degraded Performance" },
      { name: "Webhooks", status: "Major Outage" },
    ]);
  });

  it("boundary: one call per press, no retry after a failure", async () => {
    fetchMock.mockResolvedValue(new Response("oops", { status: 500 }));
    await checkSandboxStatus();
    await checkSandboxStatus();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => Promise<Response>]>([
    [
      "every sandbox status null",
      async () =>
        feed(component("REST APIs", null), component("Checkout", null)),
    ],
    ["an empty component list", async () => feed()],
    ["a 500", async () => new Response("{}", { status: 500 })],
    ["a 404", async () => new Response("{}", { status: 404 })],
    [
      "HTML instead of JSON",
      async () =>
        new Response("<!doctype html><title>Status</title>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ],
    [
      "a timeout",
      async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    ],
    [
      "a refused connection",
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
    [
      "JSON of another shape",
      async () =>
        new Response(JSON.stringify({ components: [] }), { status: 200 }),
    ],
    ["JSON null", async () => new Response("null", { status: 200 })],
  ])("boundary: %s is unknown, never operational", async (_, answer) => {
    fetchMock.mockImplementation(answer);
    const report = await checkSandboxStatus();
    expect(report.state).toBe("unknown");
    expect(report.problems).toEqual([]);
    // Two audiences: the log gets why.
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("sandboxStatusOf", () => {
  it.each<[string, unknown]>([
    ["a component that is not an object", { result: ["REST APIs", null] }],
    [
      "a status that is not an object",
      { result: [{ name: "REST APIs", status: "Operational" }] },
    ],
    [
      "a sandbox status that is a number",
      { result: [component("REST APIs", 1)] },
    ],
    [
      "a name that is not a string",
      { result: [{ name: 7, status: { sandbox: "Major Outage" } }] },
    ],
  ])("boundary: skips %s", (_, body) => {
    expect(sandboxStatusOf(body).state).toBe("unknown");
  });

  /** A component as the feed brands it (2026-10-29: 13 brandName values). */
  const branded = (brandName: string, name: string, sandbox: string) => ({
    ...component(name, sandbox),
    brandName,
  });

  it("counts PayPal's own brands and skips another brand's sandbox outage", () => {
    expect(
      sandboxStatusOf({
        result: [
          branded("Venmo", "Venmo Sandbox", "Major Outage"),
          branded("Hyperwallet", "Payouts", "Degraded Performance"),
          branded("PayPal APIs", "Orders", "Operational"),
          branded("PayPal", "Checkout", "Operational"),
        ],
      }),
    ).toEqual({ state: "operational", problems: [] });
    expect(
      sandboxStatusOf({
        result: [
          branded("Venmo", "Venmo Sandbox", "Major Outage"),
          branded("PayPal APIs", "Orders", "Partial Outage"),
        ],
      }),
    ).toEqual({
      state: "problem",
      problems: [{ name: "Orders", status: "Partial Outage" }],
    });
  });

  it("boundary: only other brands reporting is unknown, never operational", () => {
    expect(
      sandboxStatusOf({
        result: [
          branded("Venmo", "Venmo Sandbox", "Operational"),
          branded("Braintree Sandbox", "Gateway", "Major Outage"),
        ],
      }).state,
    ).toBe("unknown");
  });

  it("boundary: trims and caps the feed's text before it reaches a sentence", () => {
    const long = "x".repeat(500);
    const { problems } = sandboxStatusOf({
      result: [component(`  ${long}  `, ` ${long} `)],
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]?.name).toBe(`${"x".repeat(120)}…`);
    expect(problems[0]?.status).toBe(`${"x".repeat(120)}…`);
  });
});

describe("the module itself", () => {
  it("fetches nothing when it is imported", async () => {
    // Dynamic on purpose: the claim is about what loading the modules does,
    // so they are loaded fresh inside the test, after the stub is in place.
    vi.resetModules();
    await import("@/lib/paypal-status");
    await import("@/app/actions/paypal-status");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
