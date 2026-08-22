/**
 * Unit tests for the pure JSON-RPC MCP server layer — dispatch, framing, and
 * the tool-call / error contracts. Uses a fake tool registry so there's no
 * server, no database, and no PayPal: this exercises the protocol only.
 */
import { describe, expect, it, beforeEach } from "vitest";
import {
  handleMessage,
  PROTOCOL_VERSION,
  SERVER_INFO,
  RPC,
  type McpTool,
  type JsonRpcResponse,
} from "@/lib/mcp/server";

let sideEffectRan = false;

const TOOLS: McpTool[] = [
  {
    name: "echo",
    description: "Echoes its argument back.",
    inputSchema: {
      type: "object",
      properties: { msg: { type: "string" } },
      required: ["msg"],
    },
    handler: async (args) => ({ echoed: args.msg }),
  },
  {
    name: "boom",
    description: "Always throws.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      throw new Error("kaboom");
    },
  },
  {
    name: "mark",
    description: "Records a side effect and returns.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      sideEffectRan = true;
      return { ok: true };
    },
  },
  {
    name: "nothing",
    description: "Returns undefined.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => undefined,
  },
];

const call = (message: unknown) => handleMessage(message, TOOLS);

beforeEach(() => {
  sideEffectRan = false;
});

/** Narrow a non-null response and return its result object. */
function resultOf(res: JsonRpcResponse | null): Record<string, unknown> {
  expect(res).not.toBeNull();
  expect(res!.error).toBeUndefined();
  return res!.result as Record<string, unknown>;
}

/** Parse the text payload of a tools/call result. */
function toolText(res: JsonRpcResponse | null): {
  text: string;
  isError: boolean;
} {
  const result = resultOf(res) as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  return { text: result.content[0].text, isError: !!result.isError };
}

describe("initialize", () => {
  it("echoes a supported protocol version", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION },
    });
    const result = resultOf(res);
    expect(result.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.capabilities).toEqual({ tools: {} });
    expect(result.serverInfo).toEqual(SERVER_INFO);
    expect(res!.id).toBe(1);
  });

  it("echoes an older supported revision when the client requests it", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    expect(resultOf(res).protocolVersion).toBe("2024-11-05");
  });

  it("falls back to its own version when the client asks for an unsupported one", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(resultOf(res).protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("falls back when the client omits a version", async () => {
    const res = await call({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(resultOf(res).protocolVersion).toBe(PROTOCOL_VERSION);
  });
});

describe("tools/list", () => {
  it("returns each tool's public schema and never leaks the handler", async () => {
    const res = await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const { tools } = resultOf(res) as {
      tools: Array<Record<string, unknown>>;
    };
    expect(tools).toHaveLength(TOOLS.length);
    expect(tools[0]).toEqual({
      name: "echo",
      description: TOOLS[0].description,
      inputSchema: TOOLS[0].inputSchema,
    });
    expect(tools[0]).not.toHaveProperty("handler");
  });
});

describe("tools/call", () => {
  it("runs the handler and wraps its return value as compact text content", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { msg: "hi" } },
    });
    const { text, isError } = toolText(res);
    expect(isError).toBe(false);
    expect(text).toBe('{"echoed":"hi"}'); // compact, not pretty-printed
    expect(JSON.parse(text)).toEqual({ echoed: "hi" });
  });

  it('serialises an undefined tool return as the string "null"', async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "nothing", arguments: {} },
    });
    const { text } = toolText(res);
    expect(text).toBe("null");
  });

  it("reports a thrown handler as isError, not a protocol error", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "boom", arguments: {} },
    });
    const { text, isError } = toolText(res);
    expect(isError).toBe(true);
    expect(text).toContain("kaboom");
    expect(res!.error).toBeUndefined();
  });

  it("rejects an unknown tool as a protocol error (invalid params)", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    expect(res!.result).toBeUndefined();
    expect(res!.error?.code).toBe(RPC.INVALID_PARAMS);
    expect(res!.error?.message).toContain("Unknown tool");
  });

  it("rejects a call with no tool name as invalid params", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { arguments: {} },
    });
    expect(res!.error?.code).toBe(RPC.INVALID_PARAMS);
  });

  it("rejects non-object arguments (including arrays) as invalid params", async () => {
    for (const bad of [["x"], "x", 42]) {
      const res = await call({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "echo", arguments: bad },
      });
      expect(res!.error?.code).toBe(RPC.INVALID_PARAMS);
      expect(res!.error?.message).toContain("arguments");
    }
  });
});

describe("framing", () => {
  it("treats an id-less message as a notification and sends no reply", async () => {
    const res = await call({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(res).toBeNull();
  });

  it("runs a notification-form tools/call for side effects but sends no reply", async () => {
    const res = await call({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "mark", arguments: {} },
    });
    expect(res).toBeNull();
    expect(sideEffectRan).toBe(true);
  });

  it("returns method-not-found for an unknown request method", async () => {
    const res = await call({ jsonrpc: "2.0", id: 7, method: "does/not/exist" });
    expect(res!.error?.code).toBe(RPC.METHOD_NOT_FOUND);
  });

  it("returns invalid-request for a malformed message, echoing a detectable id", async () => {
    // The message is malformed (no jsonrpc field) but its id is detectable —
    // echo it so the client can correlate the error with its pending request.
    const res = await call({ id: 8, method: "initialize" });
    expect(res!.id).toBe(8);
    expect(res!.error?.code).toBe(RPC.INVALID_REQUEST);
  });

  it("returns invalid-request with a null id when none is detectable", async () => {
    const res = await call("not an object");
    expect(res!.id).toBeNull();
    expect(res!.error?.code).toBe(RPC.INVALID_REQUEST);
  });

  it("answers ping with an empty result", async () => {
    const res = await call({ jsonrpc: "2.0", id: 9, method: "ping" });
    expect(resultOf(res)).toEqual({});
  });
});
