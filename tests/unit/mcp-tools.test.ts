/**
 * Contract tests for the MCP tool registry. These assert the advertised shape
 * of every tool (what an agent sees via tools/list) without invoking handlers —
 * so no database or PayPal is touched. The registry loads with zero heavy
 * imports because every handler defers its dependencies with `await import`.
 */
import { describe, expect, it } from "vitest";
import { TOOLS } from "@/lib/mcp/tools";
import { MONEY_RE, limitArg, rejectUnknownArgs } from "@/lib/mcp/validate";
import { CURRENCY_CODE } from "@/lib/money";

/** The advertised schema of one tool, by name. */
function schemaOf(name: string): Record<string, unknown> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`No such tool: ${name}`);
  return tool.inputSchema;
}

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
      "get_diagnostics",
      "sync",
      "set_mode",
      "reset_data",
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
      "approve_order",
      "approve_subscription",
      "cancel_approval",
    ]) {
      expect(names).toContain(expected);
    }
  });
});

/**
 * Every constraint a tool advertises must be one the tools/call path really
 * applies — an agent builds its call from this schema, so a decorative
 * keyword is a bug that only shows up as a confusing failure at PayPal.
 */
describe("advertised constraints match what the validators enforce", () => {
  it("stamps additionalProperties:false only where it is enforceable", () => {
    for (const tool of TOOLS) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      // Proof the keyword is not decoration: the shared guard the tools/call
      // path runs refuses an undeclared argument for this very schema.
      expect(() => rejectUnknownArgs({ nope: 1 }, tool.inputSchema)).toThrow(
        /Unknown argument/,
      );
    }
  });

  it("advertises the limit bounds limitArg applies", () => {
    // max per tool, mirroring the limitArg(args, 50, max) each handler calls.
    const maxByTool: Record<string, number> = {
      list_payments: 500,
      list_subscriptions: 500,
      list_plans: 500,
      list_webhook_events: 200,
    };
    for (const [name, max] of Object.entries(maxByTool)) {
      expect(schemaOf(name)).toMatchObject({
        properties: {
          limit: { type: "number", minimum: 1, maximum: max, default: 50 },
        },
      });
      expect(limitArg({}, 50, max)).toBe(50);
      expect(limitArg({ limit: 0 }, 50, max)).toBe(50);
      expect(limitArg({ limit: max + 1 }, 50, max)).toBe(max);
    }
  });

  it("advertises the money and currency patterns reqMoney/optCurrency use", () => {
    expect(schemaOf("create_order")).toMatchObject({
      properties: {
        amount: { type: "string", pattern: MONEY_RE.source },
        currency: {
          type: "string",
          pattern: CURRENCY_CODE.source,
          default: "USD",
        },
        intent: { enum: ["CAPTURE", "AUTHORIZE"], default: "CAPTURE" },
      },
      required: ["amount"],
    });
  });

  it("advertises the refund amount as a positive number, as optAmount demands", () => {
    expect(schemaOf("refund_order")).toMatchObject({
      properties: { amount: { type: "number", exclusiveMinimum: 0 } },
      required: ["orderId"],
    });
  });

  it("advertises the subscriber email as an email", () => {
    expect(schemaOf("create_subscription")).toMatchObject({
      properties: { email: { type: "string", format: "email" } },
    });
  });

  it("advertises reset_data's optional seed as the two values the reset accepts", () => {
    expect(schemaOf("reset_data")).toEqual({
      type: "object",
      properties: {
        seed: {
          type: "string",
          enum: ["samples", "none"],
          description: expect.any(String),
        },
      },
      required: [],
      additionalProperties: false,
    });
  });

  it("advertises fire_mock_webhook's optional resource and delivery as closed objects", () => {
    expect(schemaOf("fire_mock_webhook")).toMatchObject({
      type: "object",
      required: ["eventType"],
      additionalProperties: false,
      properties: {
        eventType: { type: "string" },
        resource: {
          type: "object",
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["order", "subscription"] },
          },
          required: ["id", "type"],
          additionalProperties: false,
        },
        delivery: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: [
                "normal",
                "duplicate",
                "out-of-order",
                "delayed",
                "dropped",
                "receiver-timeout",
                "stale-timestamp",
                "tampered-body",
                "invalid-signature",
              ],
            },
            secondEventType: { type: "string" },
            delaySeconds: { type: "number" },
            timeoutSeconds: { type: "number" },
          },
          required: ["mode"],
          additionalProperties: false,
        },
      },
    });
  });

  it.each([
    ["approve_order", "orderId"],
    ["approve_subscription", "subscriptionId"],
    ["cancel_approval", "token"],
  ])(
    "advertises %s as taking exactly one required %s string (#1185)",
    (name, key) => {
      expect(schemaOf(name)).toEqual({
        type: "object",
        properties: { [key]: expect.objectContaining({ type: "string" }) },
        required: [key],
        additionalProperties: false,
      });
    },
  );
});
