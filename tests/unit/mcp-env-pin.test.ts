/**
 * PAYPAL_EMULATOR_MCP=1 turns the MCP endpoint on with no toolbar click
 * (#1185), and changes nothing else about it.
 *
 * Driven through the real route handler and the real toggle action on a
 * temp data dir: the pin is one `process.env` read, and what matters is
 * what the endpoint answers and what `state.json` holds around it. The
 * gates are asserted here under the pin, because "the pin only answers
 * enabled?" is the claim the issue makes and a route that skipped a gate
 * for the env path would pass every unpinned test.
 *
 * @route /api/mcp
 * @action toggleMcp
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loopbackRequest } from "../support/loopback-request";
import { tempDataDir } from "../support/temp-data-dir";

tempDataDir("mcp-env-pin", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// The toggle refuses a non-local caller (assertLocalRequest, #525), which
// reads a Host from the request context: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));

// Deferred until tempDataDir has pointed the data directory at the temp dir.
const route = await import("@/app/api/mcp/route");
const { setMcpEnabled } = await import("@/lib/mcp/enabled");
const { getConfig } = await import("@/lib/state-store");
const { toggleMcp } = await import("@/app/actions/mcp");

/** What the toolbar last stored, read straight from state.json. */
async function storedFlag(): Promise<string> {
  return getConfig("mcp_enabled", "unset");
}

function rpc(method: string, headers: Record<string, string> = {}): Request {
  return loopbackRequest("/api/mcp", "POST", {
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
}

/** Every verb the route exports, each answered with no body read. */
async function everyVerb(): Promise<number[]> {
  return Promise.all([
    route.POST(rpc("initialize")).then((r) => r.status),
    route.GET().then((r) => r.status),
    route.PUT().then((r) => r.status),
    route.PATCH().then((r) => r.status),
    route.DELETE().then((r) => r.status),
    route.OPTIONS().then((r) => r.status),
  ]);
}

beforeEach(async () => {
  vi.stubEnv("PAYPAL_EMULATOR_MCP", undefined);
  await setMcpEnabled(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("PAYPAL_EMULATOR_MCP=1", () => {
  it("serves initialize to a loopback client with nothing stored, and tells the agent how PayPal Emulator is wired", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");

    const res = await route.POST(rpc("initialize"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { serverInfo: { name: string }; instructions: string };
    };
    expect(body.result.serverInfo.name).toBe("paypal-emulator");
    expect(body.result.instructions).toContain("get_status");
    expect(body.result.instructions).toContain("approve_order");
    expect(body.result.instructions).toContain(
      "PAYPAL_API_BASE=http://localhost:2999/api/paypal",
    );
    expect(body.result.instructions).toContain("/docs/mcp");
    // The pin is never written: state.json holds what the toolbar stored.
    expect(await storedFlag()).toBe("false");
  });

  it("boundary: still refuses a non-loopback Host with 403", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
    // A device on the LAN reaching a `-H 0.0.0.0` bind under its address.
    const res = await route.POST(
      new Request("http://192.168.1.20:2999/api/mcp", {
        method: "POST",
        headers: {
          host: "192.168.1.20:2999",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(res.status).toBe(403);
  });

  it("boundary: still refuses a non-loopback Origin with 403", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
    const res = await route.POST(
      rpc("ping", { origin: "https://attacker.example" }),
    );
    expect(res.status).toBe(403);
  });

  it("boundary: still refuses an unsupported MCP-Protocol-Version with 400", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
    const res = await route.POST(
      rpc("ping", { "mcp-protocol-version": "2024-11-05" }),
    );
    expect(res.status).toBe(400);
  });

  it("boundary: the toolbar's toggle writes nothing and reports the endpoint on", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
    await expect(toggleMcp(false)).resolves.toBe(true);
    await expect(toggleMcp(true)).resolves.toBe(true);
    expect(await storedFlag()).toBe("false");
    expect((await route.POST(rpc("ping"))).status).toBe(200);
  });

  it("boundary: once unset, the endpoint follows the stored flag again", async () => {
    vi.stubEnv("PAYPAL_EMULATOR_MCP", "1");
    expect((await route.POST(rpc("ping"))).status).toBe(200);

    vi.stubEnv("PAYPAL_EMULATOR_MCP", undefined);
    expect((await route.POST(rpc("ping"))).status).toBe(404);
    await setMcpEnabled(true);
    expect((await route.POST(rpc("ping"))).status).toBe(200);
  });
});

describe("without the pin", () => {
  it.each(["true", "0", "yes", ""])(
    "boundary: PAYPAL_EMULATOR_MCP=%j is not a pin: every verb answers a bare 404 while nothing is stored",
    async (value) => {
      vi.stubEnv("PAYPAL_EMULATOR_MCP", value);
      expect(await everyVerb()).toEqual([404, 404, 404, 404, 404, 404]);
    },
  );

  it("boundary: unset and never toggled, every verb answers a bare 404", async () => {
    expect(await everyVerb()).toEqual([404, 404, 404, 404, 404, 404]);
    const res = await route.POST(rpc("initialize"));
    expect(await res.text()).toBe("");
  });

  it("the toggle still stores the flag the endpoint follows", async () => {
    await expect(toggleMcp(true)).resolves.toBe(true);
    expect(await storedFlag()).toBe("true");
    expect((await route.POST(rpc("ping"))).status).toBe(200);
  });
});
