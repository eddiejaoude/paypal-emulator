import { test, expect } from "./support/coverage-fixture";
import type { APIRequestContext, Page } from "@playwright/test";
import type { DashboardStats, HealthCheck } from "@/types";
import { OFFLINE_PIN_HINT } from "@/lib/mode-copy";
import { SAMPLE_EVENTS } from "@/lib/sample-ids";
import { expectNoSeriousA11yViolations } from "./support/axe";
import pkg from "@/package.json";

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

/**
 * Turn the endpoint on the way a developer does, from the header chip, and
 * wait for the state the chip reports rather than for a navigation: every
 * test below needs MCP enabled, and a tool call fired before the flag is
 * persisted is answered 404 by a server that is working correctly.
 */
async function enableMcp(page: Page): Promise<void> {
  await page.goto("/dashboard");
  // Enabling auto-opens the details popover. The chip is named by its
  // visible text and carries its state in aria-pressed as well, so the click
  // target and the post-condition are the same control.
  await page.getByRole("button", { name: "MCP off", pressed: false }).click();
  await expect(
    page.getByRole("button", { name: "MCP on", pressed: true }),
  ).toBeVisible();
}

/** The envelope a successful tools/call answers with. */
interface ToolCallResponse {
  result: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
}

/**
 * Call a tool and hand back the only thing an agent consumes: the JSON text
 * of the single content block, parsed into the shape the handler returns.
 * Typed, so the assertions below read the agent's view of a field rather
 * than whatever `JSON.parse` felt like returning.
 */
async function callTool<T>(
  request: APIRequestContext,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await rpc(request, "tools/call", { name, arguments: args });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as ToolCallResponse;
  expect(body.result.isError).toBeFalsy();
  const [content] = body.result.content;
  if (!content) throw new Error(`${name} answered with no content block`);
  return JSON.parse(content.text) as T;
}

test.afterEach(async ({ page, request }) => {
  // Cheap API probe first: while disabled the endpoint answers 404, so tests
  // that never enabled MCP skip the UI dance (and the navigation) entirely.
  const probe = await rpc(request, "ping");
  if (probe.status() === 404) return;

  await page.goto("/dashboard");
  // waitFor, not count(): the chip appears only after hydration, and count()
  // doesn't retry — racing it here is what silently skips the reset. The chip
  // is named by its visible text ("MCP on") and carries its state in
  // aria-pressed.
  const onChip = page.getByRole("button", {
    name: "MCP on",
    pressed: true,
  });
  await onChip.waitFor();
  // Fresh navigation → popover starts closed; this click opens it.
  await onChip.click();
  await page.getByRole("button", { name: "Disable MCP endpoint" }).click();
  await expect(
    page.getByRole("button", { name: "MCP off", pressed: false }),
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
    await enableMcp(page);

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
    expect(initBody.result.serverInfo.name).toBe("paypal-emulator");
    // #1361: the release a client is talking to, read from package.json the
    // way the server reads it, so a bump cannot leave the reply behind.
    expect(initBody.result.serverInfo.version).toBe(pkg.version);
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

    // tools/call get_status → reflects PayPal Emulator's current (offline) mode.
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

  test("get_health: offline with no stored profile, the operator pin is the reason reported and no check claims sandbox API reachability", async ({
    page,
    request,
  }) => {
    await enableMcp(page);

    const checks = await callTool<HealthCheck[]>(request, "get_health");
    // Keyed by id, because every claim below is about one named check and
    // the ids an offline server does NOT build are half the contract.
    const byId: Record<string, HealthCheck | undefined> = Object.fromEntries(
      checks.map((c) => [c.id, c]),
    );

    // Precedence, not copy. This server is BOTH pinned offline
    // (PAYPAL_EMULATOR_OFFLINE=1) and profile-free, so the mode check has two true
    // things it could say and only one of them is useful: a developer told
    // "no sandbox app saved" saves one, and the pin keeps PayPal Emulator offline
    // anyway. Compared against the exported constant, so this holds the
    // decision rather than the sentence. The third rung — a profile saved,
    // which loses to the pin too — needs a credentialed offline server, and
    // this one has no way to store a profile (saving verifies with PayPal).
    expect(byId.environment?.status).toBe("pass");
    expect(byId.environment?.detail).toBe(OFFLINE_PIN_HINT);

    // Offline, an absent sandbox app passes: the emulator authenticates
    // nothing, so it is a supported state, not a warning (#1018). Online the
    // same id fails instead.
    expect(byId.credentials?.status).toBe("pass");

    // The one reachability claim offline is measured for real — the check
    // POSTs to the emulator's token endpoint, the call a developer's app
    // makes — so on a running server it passes or the emulator is down.
    expect(byId.emulator?.status).toBe("pass");

    // ...and nothing pretends to have reached PayPal. Asserted as an
    // allow-list rather than as three absent ids: `expect(byId["api-auth"])
    // .toBeUndefined()` also passes when that check is renamed or a fourth
    // online-only one is added, which is the edit it exists to catch. These
    // six are every id the offline branch can author (lib/paypal.ts:1335-
    // 1421, the last three shared with online mode), so a row the offline
    // branch did not write fails here whatever it is called. A "pass" row
    // labelled "PayPal API authentication" while every call is answered by
    // the emulator is the false claim the offline set exists to stop.
    const OFFLINE_CHECK_IDS = [
      "environment",
      "emulator",
      "credentials",
      // Only when the shared database has deliveries, hence an allow-list
      // and not an equality assertion on the set.
      "webhook-delivery",
      "forward-url",
      "webhook-forward-policy",
    ];
    for (const id of Object.keys(byId)) {
      expect(OFFLINE_CHECK_IDS).toContain(id);
    }

    // The local checks are mode-independent, and this server genuinely has
    // no forward target, so the agent is told so instead of shown a pass.
    expect(byId["forward-url"]?.status).toBe("warn");
  });

  test("get_dashboard_stats and list_webhook_events: revenue stays split per currency and a delivery keeps its own outcome, neither rolled up into one number", async ({
    page,
    request,
  }) => {
    await enableMcp(page);

    const stats = await callTool<DashboardStats>(
      request,
      "get_dashboard_stats",
    );

    // The sample set seeds a EUR order beside the USD ones, so an agent has
    // to see both rows: there is no rate here to convert them with, and one
    // "revenue" figure spanning currencies is a number nobody can act on.
    const currencies = stats.revenue.map((r) => r.currency);
    expect(currencies).toContain("USD");
    expect(currencies).toContain("EUR");
    // One row per currency, so a rolled-up total appended as a row would
    // repeat a code here.
    expect(new Set(currencies).size).toBe(currencies.length);

    // No assertion on each row's `net` or on its gross against a
    // cross-currency sum: both restate lib/sync-store's own arithmetic
    // (`net: roundMinorUnits(gross - refunded - fees)`), and
    // tests/unit/aggregates.test.ts holds the per-currency split exactly,
    // against a store this layer cannot see. What is left here is the part
    // only a running server proves: the tool really hands an agent one row
    // per currency.

    // What list_webhook_events tells an agent about the seeded deliveries'
    // outcomes (DELIVERED with no retry, a handler 500 as FAILED with no
    // block reason, 503 then 200 as one retry) is held at the tool boundary
    // in tests/unit/mcp-tool-contracts.test.ts, on a data dir no other spec
    // writes to (#1267): this shared database's newer deliveries push the
    // seeded rows (the oldest) off the tool's newest-200 page. The running
    // server's half is the same outcomes read by id from the Webhooks
    // page's drawer: forwarded and answered 2xx once; refused by the handler
    // with a 500; 503 then 200, two attempts.
    for (const [id, attempts] of [
      [SAMPLE_EVENTS.captureCompleted, ["HTTP 200"]],
      [SAMPLE_EVENTS.captureDenied, ["HTTP 500"]],
      [SAMPLE_EVENTS.subscriptionCancelled, ["HTTP 503", "HTTP 200"]],
    ] as const) {
      await page.goto(`/dashboard/webhooks?event=${encodeURIComponent(id)}`);
      const drawer = page.getByRole("dialog");
      await expect(drawer).toContainText(id);
      await expect(drawer).toContainText(
        `Delivery attempts (${attempts.length})`,
      );
      for (const status of attempts) {
        await expect(drawer.getByText(status, { exact: true })).toHaveCount(
          attempts.filter((s) => s === status).length,
        );
      }
    }
  });

  test("an MCP tool's write is listed on API Requests as sent by an MCP tool (#1239)", async ({
    page,
    request,
  }) => {
    await enableMcp(page);
    const created = await callTool<{ meta: { orderId: string } }>(
      request,
      "create_order",
      { amount: "73.19" },
    );
    const orderId = created.meta.orderId;

    // The order's own create, found by the id its answer carries: the MCP
    // tool sends no HTTP through the proxy, so this row exists only because
    // the call was recorded where PayPal Emulator sent it. Reduced motion,
    // so the trace panel is audited at rest rather than mid-fade (its enter
    // transition is motion-safe gated, requests-client.tsx), as a11y.spec.ts
    // audits an open row.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`/dashboard/requests?q=${encodeURIComponent(orderId)}`);
    const row = page
      .locator("tbody tr")
      .filter({ hasText: "/v2/checkout/orders" })
      .filter({ hasText: "POST" })
      .first();
    await expect(row.getByText("201", { exact: true })).toBeVisible();
    await row.getByRole("button", { name: /Expand request POST/ }).click();
    await expect(
      page.getByText(
        "Sent by PayPal Emulator (MCP tool), not by your app, so Health and the Overview's first session card do not count it.",
      ),
    ).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard/requests with an MCP tool's row expanded",
    );
  });

  test("an agent creates, approves and captures an order with no browser, told how by initialize (#1185)", async ({
    page,
    request,
  }) => {
    await enableMcp(page);

    // What the agent is told on connecting: the order of operations and
    // where to point the app under test.
    const init = await rpc(request, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    });
    const { instructions } = (await init.json()).result as {
      instructions: string;
    };
    expect(instructions).toContain("Call get_status first");
    expect(instructions).toMatch(/PAYPAL_API_BASE=http:\/\/\S+\/api\/paypal/);
    expect(instructions).toContain("approve_order");
    expect(instructions).toContain("/docs/mcp");

    const created = await callTool<{ meta: { orderId: string } }>(
      request,
      "create_order",
      { amount: "24.00" },
    );
    const orderId = created.meta.orderId;

    // A buyer has not approved it yet, so the cancel leg is open: nothing
    // changes, and there is no cancel_url to send the buyer to.
    const cancelled = await callTool<{ changed: boolean; cancelUrl: unknown }>(
      request,
      "cancel_approval",
      { token: orderId },
    );
    expect(cancelled).toMatchObject({ changed: false, cancelUrl: null });

    const approved = await callTool<{ message: string; returnUrl: unknown }>(
      request,
      "approve_order",
      { orderId },
    );
    expect(approved.message).toContain(`order ${orderId} is APPROVED`);
    expect(approved.returnUrl).toBeNull();

    const captured = await callTool<{ responseBody: { status: string } }>(
      request,
      "capture_order",
      { orderId },
    );
    expect(captured.responseBody.status).toBe("COMPLETED");
  });

  test.describe("under prefers-reduced-motion", () => {
    test.use({ contextOptions: { reducedMotion: "reduce" } });

    test("the enabled chip's dot does not ping forever", async ({ page }) => {
      await enableMcp(page);
      const chip = page.getByRole("button", {
        name: "MCP on",
        pressed: true,
      });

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
