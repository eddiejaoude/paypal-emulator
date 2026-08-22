/**
 * Contract tests for the MCP tool registry. These assert the advertised shape
 * of every tool (what an agent sees via tools/list) without invoking handlers —
 * so no database or PayPal is touched. The registry loads with zero heavy
 * imports because every handler defers its dependencies with `await import`.
 */
import { describe, expect, it } from "vitest";
import { TOOLS } from "@/lib/mcp/tools";

describe("MCP tool registry", () => {
  it("exposes tools with unique names", () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives every tool a description and an object input schema", () => {
    for (const tool of TOOLS) {
      expect(tool.name).toMatch(/^[a-z_]+$/);
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(tool.inputSchema).toHaveProperty("properties");
      expect(typeof tool.handler).toBe("function");
    }
  });

  it("lists every required arg among the schema's declared properties", () => {
    for (const tool of TOOLS) {
      const schema = tool.inputSchema as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      for (const key of schema.required ?? []) {
        expect(schema.properties).toHaveProperty(key);
      }
    }
  });

  it("covers the full UI surface: reads, sync, mode, relay, mutations, catalog", () => {
    const names = new Set(TOOLS.map((t) => t.name));
    for (const expected of [
      "get_status",
      "list_payments",
      "list_subscriptions",
      "list_plans",
      "list_webhook_events",
      "list_webhook_endpoints",
      "get_health",
      "get_dashboard_stats",
      "sync",
      "set_mode",
      "start_tunnel",
      "stop_tunnel",
      "start_polling",
      "stop_polling",
      "create_order",
      "capture_order",
      "authorize_order",
      "capture_authorization",
      "void_authorization",
      "refund_order",
      "create_subscription",
      "subscription_action",
      "simulate_webhook",
      "fire_mock_webhook",
      "catalog_status",
      "catalog_apply",
    ]) {
      expect(names).toContain(expected);
    }
  });
});
