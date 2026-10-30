/**
 * Unit tests for the pure JSON-RPC MCP server layer — dispatch, framing, and
 * the tool-call / error contracts. Uses a fake tool registry so there's no
 * server, no database, and no PayPal: this exercises the protocol only.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  handleMessage,
  checkProtocolVersion,
  PROTOCOL_VERSION,
  SUPPORTED_VERSIONS,
  ASSUMED_PROTOCOL_VERSION,
  SERVER_INFO,
  RPC,
  type McpTool,
  type JsonRpcResponse,
} from "@/lib/mcp/server";
import { at } from "../support/at";
import { currentCallOrigin } from "@/lib/call-origin";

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
  {
    name: "strict",
    description: "Advertises additionalProperties:false, like every real tool.",
    inputSchema: {
      type: "object",
      properties: { keep: { type: "string" } },
      additionalProperties: false,
    },
    handler: async (args) => ({ seen: Object.keys(args) }),
  },
  {
    name: "origin",
    description: "Reports the call origin its handler runs under.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({ origin: currentCallOrigin() }),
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
  return { text: at(result.content, 0).text, isError: !!result.isError };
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

  it("advertises exactly one revision — the one whose transport is implemented", () => {
    // The retired revisions require JSON-RPC batching, which the route
    // refuses; claiming them would be a promise this server can't keep.
    expect(SUPPORTED_VERSIONS).toEqual([PROTOCOL_VERSION]);
  });

  it("negotiates a retired revision down to its own instead of echoing it", async () => {
    for (const retired of ["2025-03-26", "2024-11-05"]) {
      const res = await call({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: retired },
      });
      expect(resultOf(res).protocolVersion).toBe(PROTOCOL_VERSION);
    }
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

  it("answers the transport's instructions on initialize (#1185)", async () => {
    const instructions = vi.fn(async () => "Call get_status first.");
    const res = await handleMessage(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      TOOLS,
      { instructions },
    );
    expect(resultOf(res).instructions).toBe("Call get_status first.");
    expect(instructions).toHaveBeenCalledTimes(1);
  });

  it("boundary: leaves instructions out when the transport has none to give", async () => {
    for (const context of [undefined, {}, { instructions: async () => "" }]) {
      const res = await handleMessage(
        { jsonrpc: "2.0", id: 1, method: "initialize" },
        TOOLS,
        context,
      );
      // Absent, not undefined or empty: the spec's member is optional.
      expect(resultOf(res)).not.toHaveProperty("instructions");
    }
  });

  it("boundary: no other method reads the instructions", async () => {
    const instructions = vi.fn(async () => "never read");
    for (const message of [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "echo", arguments: { msg: "hi" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 4, method: "does/not/exist" },
    ]) {
      await handleMessage(message, TOOLS, { instructions });
    }
    expect(instructions).not.toHaveBeenCalled();
  });
});

describe("MCP-Protocol-Version header", () => {
  it("passes a request on the supported revision", () => {
    expect(checkProtocolVersion(PROTOCOL_VERSION)).toBeNull();
    // Header values may arrive padded; the revision is what matters.
    expect(checkProtocolVersion(` ${PROTOCOL_VERSION} `)).toBeNull();
  });

  it("refuses an unsupported revision and says what it does support", () => {
    const res = checkProtocolVersion("2024-11-05");
    expect(res).not.toBeNull();
    expect(res!.id).toBeNull();
    expect(res!.error?.code).toBe(RPC.INVALID_REQUEST);
    expect(res!.error?.message).toContain("2024-11-05");
    // The client can retry on a revision that exists instead of guessing.
    expect(res!.error?.data).toEqual({ supported: [PROTOCOL_VERSION] });
  });

  it("refuses a garbage or empty header value", () => {
    for (const bad of ["not-a-version", "", "   "]) {
      expect(checkProtocolVersion(bad)?.error?.code).toBe(RPC.INVALID_REQUEST);
    }
  });

  it("passes a request with no header — the spec assumes an older revision, not an error", () => {
    // The assumed revision is deliberately NOT in SUPPORTED_VERSIONS: a
    // header-less client is served for backwards compatibility, while a
    // client that explicitly names that revision is refused.
    expect(SUPPORTED_VERSIONS).not.toContain(ASSUMED_PROTOCOL_VERSION);
    expect(checkProtocolVersion(null)).toBeNull();
    expect(checkProtocolVersion(undefined)).toBeNull();
    expect(checkProtocolVersion(ASSUMED_PROTOCOL_VERSION)).not.toBeNull();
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
      description: at(TOOLS, 0).description,
      inputSchema: at(TOOLS, 0).inputSchema,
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

  it("enforces the schema's additionalProperties:false before the handler runs", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "strict", arguments: { keep: "yes", extra: 1 } },
    });
    const { text, isError } = toolText(res);
    expect(isError).toBe(true);
    expect(text).toContain("extra");
    // Refused, not partially run: the handler reports the keys it saw.
    expect(text).not.toContain("seen");
  });

  it("still runs a strict tool when every argument is declared", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "strict", arguments: { keep: "yes" } },
    });
    const { text, isError } = toolText(res);
    expect(isError).toBe(false);
    expect(JSON.parse(text)).toEqual({ seen: ["keep"] });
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

  it("runs the handler as an MCP tool's call, and leaves code outside it the dashboard's (#1239)", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "origin", arguments: {} },
    });
    expect(JSON.parse(toolText(res).text)).toEqual({ origin: "mcp" });
    expect(currentCallOrigin()).toBe("dashboard");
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
