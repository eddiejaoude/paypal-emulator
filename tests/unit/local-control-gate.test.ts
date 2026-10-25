/**
 * The gate the two local CONTROL surfaces share (lib/request-origin): the
 * catalog endpoint, which reconciles a real sandbox, and the MCP endpoint,
 * which exposes every PayPal Emulator tool.
 *
 * Unit-tested rather than driven over HTTP because the tunnel host gate
 * (proxy.ts) answers a non-loopback Host with an empty 404 before any route
 * runs — so the route-level Host refusal, which exists for a custom bind
 * (`-H 0.0.0.0`, a container) where that gate may not stand in front of it,
 * is only reachable here.
 */
import { describe, expect, it } from "vitest";
import { forbiddenLocalControl } from "@/lib/request-origin";

function request(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1:2999/api/catalog/status", { headers });
}

async function refusal(res: Response): Promise<{ name: string }> {
  return (await res.json()) as { name: string };
}

describe("forbiddenLocalControl", () => {
  it("passes a loopback request with no Origin (the CLI, curl)", () => {
    expect(
      forbiddenLocalControl(request({ host: "127.0.0.1:2999" }), "x"),
    ).toBe(null);
    expect(
      forbiddenLocalControl(request({ host: "localhost:2999" }), "x"),
    ).toBe(null);
    expect(forbiddenLocalControl(request({ host: "[::1]:2999" }), "x")).toBe(
      null,
    );
  });

  it("passes the dashboard's own same-origin request", () => {
    expect(
      forbiddenLocalControl(
        request({ host: "localhost:2999", origin: "http://localhost:2999" }),
        "x",
      ),
    ).toBe(null);
  });

  it("refuses a request addressed to anything but this machine", async () => {
    const res = forbiddenLocalControl(
      request({ host: "paypal-emulator.internal.example.com" }),
      "catalog control endpoint",
    )!;
    expect(res.status).toBe(403);
    expect((await refusal(res)).name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
  });

  it("refuses a host that only looks loopback", async () => {
    const res = forbiddenLocalControl(
      request({ host: "localhost.evil.example.com" }),
      "x",
    )!;
    expect(res.status).toBe(403);
    expect((await refusal(res)).name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
  });

  it("refuses a request with no Host at all", async () => {
    // Constructed without the header — an HTTP/1.1 client always sends one, so
    // its absence is not a client PayPal Emulator should answer.
    const res = forbiddenLocalControl(request({}), "x")!;
    expect(res.status).toBe(403);
    expect((await refusal(res)).name).toBe("PAYPAL_EMULATOR_FORBIDDEN_HOST");
  });

  it("refuses a drive-by page's cross-origin request", async () => {
    const res = forbiddenLocalControl(
      request({ host: "127.0.0.1:2999", origin: "https://evil.example.com" }),
      "catalog control endpoint",
    )!;
    expect(res.status).toBe(403);
    const body = await refusal(res);
    expect(body.name).toBe("PAYPAL_EMULATOR_FORBIDDEN_ORIGIN");
  });

  it("names the surface in the message", async () => {
    const host = forbiddenLocalControl(
      request({ host: "10.0.0.4:2999" }),
      "MCP endpoint",
    )!;
    expect(JSON.stringify(await host.json())).toContain("MCP endpoint");
  });
});
