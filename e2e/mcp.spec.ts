import { test, expect } from "./support/coverage-fixture";
import type { APIRequestContext } from "@playwright/test";

/**
 * The MCP endpoint + its toolbar toggle.
 *
 * Runs against the offline e2e server, so tool calls hit the emulator/sample
 * data — no PayPal, no credentials. Asserts the real contract an agent sees:
 * the endpoint is inert until enabled from the UI, then speaks JSON-RPC
 * (initialize → tools/list → tools/call). The `request` fixture posts with no
 * Origin header, exactly like a real MCP client.
 *
 * afterEach restores the persisted flag to disabled no matter how a test ends,
 * so a failure can't leave mcp_enabled=true and poison later runs.
 *
 * @route /api/mcp
 */

const MCP = "/api/mcp";

async function rpc(
  request: APIRequestContext,
  method: string,
  params?: unknown,
  headers?: Record<string, string>,
) {
  return request.post(MCP, {
    data: { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
    ...(headers ? { headers } : {}),
  });
}

test.afterEach(async ({ page, request }) => {
  // Cheap API probe first: while disabled the endpoint answers 404, so tests
  // that never enabled MCP skip the UI dance (and the navigation) entirely.
  const probe = await rpc(request, "ping");
  if (probe.status() === 404) return;

  await page.goto("/dashboard");
  // waitFor, not count(): the chip appears only after hydration, and count()
  // doesn't retry — racing it here is what silently skips the reset. The chip
  // keeps one name ("MCP endpoint") and carries its state in aria-pressed.
  const onChip = page.getByRole("button", {
    name: "MCP endpoint",
    pressed: true,
  });
  await onChip.waitFor();
  // Fresh navigation → popover starts closed; this click opens it.
  await onChip.click();
  await page.getByRole("button", { name: "Disable MCP endpoint" }).click();
  await expect(
    page.getByRole("button", { name: "MCP endpoint", pressed: false }),
  ).toBeVisible();
});

test.describe("MCP endpoint", () => {
  test("is disabled (404) until turned on from the toolbar", async ({
    request,
  }) => {
    const res = await rpc(request, "initialize");
    expect(res.status()).toBe(404);

    // Every verb reads as "not here" while disabled — no 405 existence leak.
    const put = await request.put(MCP, { data: {} });
    expect(put.status()).toBe(404);
    const get = await request.get(MCP);
    expect(get.status()).toBe(404);
  });

  test("enables from the toolbar, then serves the JSON-RPC tool protocol", async ({
    page,
    request,
  }) => {
    await page.goto("/dashboard");

    // Toggle on from the header chip. Enabling auto-opens the details popover.
    await page
      .getByRole("button", { name: "MCP endpoint", pressed: false })
      .click();
    await expect(
      page.getByRole("button", { name: "MCP endpoint", pressed: true }),
    ).toBeVisible();

    // initialize → server identifies itself and negotiates the revision it
    // implements. A client asking for a retired revision (whose transport
    // requires the batching this endpoint refuses) is answered 2025-06-18,
    // not echoed back its own.
    const init = await rpc(request, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    });
    expect(init.status()).toBe(200);
    const initBody = await init.json();
    expect(initBody.result.serverInfo.name).toBe("paypal-studio");
    expect(initBody.result.protocolVersion).toBe("2025-06-18");

    // The negotiated revision is then accepted as the request header.
    const withHeader = await rpc(request, "ping", undefined, {
      "MCP-Protocol-Version": "2025-06-18",
    });
    expect(withHeader.status()).toBe(200);

    // A header naming an unsupported revision is a 400, and the error says
    // what to retry with — the transport spec's rule.
    const staleHeader = await rpc(request, "ping", undefined, {
      "MCP-Protocol-Version": "2025-03-26",
    });
    expect(staleHeader.status()).toBe(400);
    const staleBody = await staleHeader.json();
    expect(staleBody.error.code).toBe(-32600);
    expect(staleBody.error.data.supported).toEqual(["2025-06-18"]);

    // tools/list → the catalogue is advertised.
    const list = await rpc(request, "tools/list");
    const listBody = await list.json();
    const names = (listBody.result.tools as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(names).toContain("get_status");
    expect(names).toContain("list_payments");

    // tools/call get_status → reflects Studio's current (offline) mode.
    const called = await rpc(request, "tools/call", {
      name: "get_status",
      arguments: {},
    });
    const calledBody = await called.json();
    expect(calledBody.result.isError).toBeFalsy();
    const status = JSON.parse(calledBody.result.content[0].text);
    expect(status.mode).toBe("offline");
    expect(status.offline).toBe(true);

    // A read tool returns the sample dataset offline.
    // A generous limit: earlier specs create emulator orders on this shared
    // database, and the seeded reporting rows must still be inside the page.
    const payments = await rpc(request, "tools/call", {
      name: "list_payments",
      arguments: { limit: 200 },
    });
    const paymentsBody = await payments.json();
    const rows = JSON.parse(paymentsBody.result.content[0].text);
    expect(Array.isArray(rows)).toBe(true);
    // Every row carries the kind split: an order always has a real intent, a
    // Transaction Search reporting record never has one (the sample set
    // seeds both kinds, so both appear).
    const kinds = new Set<string>();
    for (const row of rows as Array<Record<string, unknown>>) {
      expect(["order", "transaction"]).toContain(row.kind);
      kinds.add(String(row.kind));
      if (row.kind === "order") {
        expect(["CAPTURE", "AUTHORIZE"]).toContain(row.intent);
      } else {
        expect(row).not.toHaveProperty("intent");
      }
    }
    expect(kinds).toEqual(new Set(["order", "transaction"]));

    // An unknown tool is a protocol error, not a success.
    const bad = await rpc(request, "tools/call", {
      name: "does_not_exist",
      arguments: {},
    });
    const badBody = await bad.json();
    expect(badBody.error.code).toBe(-32602);

    // An undeclared argument is refused, not silently dropped — the schemas
    // advertise additionalProperties:false and tools/call enforces it.
    const typo = await rpc(request, "tools/call", {
      name: "list_payments",
      arguments: { limit: 5, limitt: 200 },
    });
    const typoBody = await typo.json();
    expect(typoBody.result.isError).toBe(true);
    expect(typoBody.result.content[0].text).toContain("limitt");

    // JSON-RPC batching is rejected outright.
    const batch = await request.post(MCP, {
      data: [{ jsonrpc: "2.0", id: 1, method: "ping" }],
    });
    expect(batch.status()).toBe(400);
    expect((await batch.json()).error.code).toBe(-32600);

    // Malformed JSON → the spec's -32700 parse error. Raw bytes via Buffer —
    // a plain string would be re-serialised into a VALID JSON string literal.
    const malformed = await request.post(MCP, {
      headers: { "content-type": "application/json" },
      data: Buffer.from("{not json"),
    });
    expect(malformed.status()).toBe(400);
    expect((await malformed.json()).error.code).toBe(-32700);
  });

  test.describe("under prefers-reduced-motion", () => {
    test.use({ contextOptions: { reducedMotion: "reduce" } });

    test("the enabled chip's dot does not ping forever", async ({ page }) => {
      await page.goto("/dashboard");
      await page
        .getByRole("button", { name: "MCP endpoint", pressed: false })
        .click();
      const chip = page.getByRole("button", {
        name: "MCP endpoint",
        pressed: true,
      });
      await expect(chip).toBeVisible();

      // The ping ring is the animation that never stops while MCP is on.
      // Measure the engine's resolved value, not the class list: the whole
      // point is that the reduced-motion rule wins over the utility.
      const pinged = chip.locator(".animate-ping");
      await expect(pinged).toHaveCount(1);
      expect(
        await pinged.evaluate((el) => getComputedStyle(el).animationName),
      ).toBe("none");

      // Same rule, same media query, for the utilities the sync chip's
      // spinner and the tunnel chip's "Connecting…" dot use — both of which
      // need server state this offline suite cannot produce on demand.
      const others = await page.evaluate(() =>
        ["animate-pulse", "animate-spin"].map((cls) => {
          const probe = document.createElement("span");
          probe.className = cls;
          document.body.append(probe);
          const name = getComputedStyle(probe).animationName;
          probe.remove();
          return name;
        }),
      );
      expect(others).toEqual(["none", "none"]);
    });
  });
});
