/**
 * Minimal MCP (Model Context Protocol) server over JSON-RPC 2.0.
 *
 * PayPal Emulator speaks the Streamable HTTP transport: a client POSTs JSON-RPC messages
 * to /api/mcp and reads a JSON-RPC reply back. That's the whole surface an
 * agent (Claude Code, Cursor, …) needs to list and call tools — so rather than
 * pull in the full @modelcontextprotocol SDK (and its transport/stdio machinery
 * this template would never use), the request/response half is hand-rolled here.
 *
 * This module is intentionally pure and transport-agnostic: it takes one parsed
 * JSON-RPC message plus the tool list and returns the reply (or null for a
 * notification). Its static imports are lib/mcp/validate, which is pure too,
 * and package.json, which is data. All the Next.js/HTTP wiring lives in
 * app/api/mcp/route.ts, and all the PayPal wiring lives in lib/mcp/tools.ts —
 * so the protocol logic can be unit-tested against a fake registry with no
 * server and no database.
 */

import { rejectUnknownArgs } from "@/lib/mcp/validate";
import pkg from "@/package.json";

/**
 * The MCP protocol revision PayPal Emulator implements. 2025-06-18 matches the behavior
 * actually implemented here: Streamable HTTP (single POST, no SSE GET stream)
 * with JSON-RPC batching rejected — and 2025-06-18 is precisely the revision
 * that REMOVED batching, so it is the only one this server can honestly claim.
 */
export const PROTOCOL_VERSION = "2025-06-18";

/**
 * Every protocol revision PayPal Emulator can speak — just the one. Advertising
 * 2025-03-26 or 2024-11-05 would promise the batching their transports
 * require, which app/api/mcp/route.ts refuses; a client offering one is
 * negotiated onto 2025-06-18 on `initialize`, and a request whose
 * MCP-Protocol-Version header names one is refused with HTTP 400
 * (checkProtocolVersion), as the transport spec mandates.
 */
export const SUPPORTED_VERSIONS: readonly string[] = [PROTOCOL_VERSION];

/**
 * The revision to assume when a request carries NO MCP-Protocol-Version
 * header. Fixed by the spec at 2025-03-26, for clients written before the
 * header existed — so an absent header is explicitly not an error. PayPal Emulator's
 * replies are identical across revisions (nothing is version-gated apart from
 * batching, refused for every version), so the assumption costs nothing.
 */
export const ASSUMED_PROTOCOL_VERSION = "2025-03-26";

/**
 * The version is package.json's, read the way lib/diagnostics.ts and
 * app/actions/debug-session.ts read it, so `serverInfo.version` cannot drift
 * from the release a client is talking to (#1361).
 */
export const SERVER_INFO = {
  name: "paypal-emulator",
  version: pkg.version,
} as const;

// ─── JSON-RPC shapes ──────────────────────────────────────────────────────────

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

/** Standard JSON-RPC 2.0 error codes. */
export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

// ─── Tool registry ────────────────────────────────────────────────────────────

/** One MCP tool: its advertised schema plus the function that runs it. */
export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema for the tool's arguments (advertised via tools/list). */
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * What the transport hands the dispatcher besides the message and the tools.
 *
 * `instructions` is the `InitializeResult.instructions` text (MCP 2025-06-18
 * lifecycle), a thunk so this module stays pure: the route builds it from
 * PayPal Emulator's wiring (lib/startup-wiring.ts formatMcpInstructions), and
 * only `initialize` calls it, so no other method pays for the state read.
 * Absent, `initialize` answers without the member, as the spec allows.
 */
export interface McpContext {
  instructions?: () => Promise<string>;
}

// ─── Reply builders ────────────────────────────────────────────────────────────

function ok(id: JsonRpcResponse["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

/** Build a JSON-RPC error response. Exported for the route's transport-level
 * faults (parse error, batch rejection, bad protocol header) so the envelope
 * has one author. `data` carries machine-readable detail when there is any;
 * it is omitted rather than set to undefined so the member is absent, as
 * JSON-RPC specifies for an error without data. */
export function fail(
  id: JsonRpcResponse["id"],
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  const error: JsonRpcError =
    data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: "2.0", id, error };
}

// ─── Protocol version header ───────────────────────────────────────────────────

/**
 * Vet the `MCP-Protocol-Version` header of an HTTP request.
 *
 * Returns null when the request may proceed, or the JSON-RPC error body to
 * send with HTTP 400 — which the Streamable HTTP spec *mandates* for a header
 * naming a revision the server doesn't support. `data.supported` lists what
 * PayPal Emulator actually speaks, so the client can retry on a real revision instead
 * of guessing (the error alone doesn't tell it what to do).
 *
 * An absent header is accepted, not rejected: the spec says to assume
 * ASSUMED_PROTOCOL_VERSION for clients that predate the header. The id is null
 * because this fault is decided before the body is parsed — there is no
 * request id to correlate with yet.
 *
 * Lives here rather than in the route so the rule is unit-testable without a
 * server, like the rest of the protocol layer.
 */
export function checkProtocolVersion(
  header: string | null | undefined,
): JsonRpcResponse | null {
  if (header === null || header === undefined) return null;
  const requested = header.trim();
  if (SUPPORTED_VERSIONS.includes(requested)) return null;
  return fail(
    null,
    RPC.INVALID_REQUEST,
    `Unsupported MCP-Protocol-Version: '${requested}'.`,
    { supported: SUPPORTED_VERSIONS },
  );
}

/**
 * A tool result in MCP's shape. Tool *failures* are reported here with
 * isError:true (not as a JSON-RPC error) so the agent sees the message and can
 * react, exactly as the spec intends — a JSON-RPC error is reserved for
 * protocol-level faults (unknown method, malformed request).
 */
function toolResult(text: string, isError = false): unknown {
  return { content: [{ type: "text", text }], isError };
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  // Compact, not pretty-printed: the consumer is an LLM, and indentation
  // ~doubles the byte count for no benefit. JSON.stringify(undefined) is the
  // JS value `undefined`, which would drop the required `text` key — coalesce
  // it (and any value that serialises to nothing) to "null".
  return JSON.stringify(value) ?? "null";
}

// ─── Dispatch ──────────────────────────────────────────────────────────────────

/**
 * Handle one parsed JSON-RPC message. Returns the response to send, or null
 * when the message is a notification (no id) and therefore takes no reply.
 */
export async function handleMessage(
  message: unknown,
  tools: McpTool[],
  context: McpContext = {},
): Promise<JsonRpcResponse | null> {
  if (
    typeof message !== "object" ||
    message === null ||
    (message as JsonRpcRequest).jsonrpc !== "2.0" ||
    typeof (message as JsonRpcRequest).method !== "string"
  ) {
    // Echo the id when one is detectable so the client can correlate the
    // error with its pending request instead of timing out on it.
    const rawId = (message as JsonRpcRequest | null)?.id;
    const detectedId =
      typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
    return fail(detectedId, RPC.INVALID_REQUEST, "Invalid JSON-RPC request.");
  }

  const req = message as JsonRpcRequest;
  // A request without an id is a notification: it takes NO reply, even for a
  // known method (the handler still runs for its side effects). `reply` folds
  // that in — every branch returns through it so the rule is enforced once.
  const isNotification = req.id === undefined;
  const id = req.id ?? null;
  const reply = (res: JsonRpcResponse): JsonRpcResponse | null =>
    isNotification ? null : res;

  switch (req.method) {
    case "initialize": {
      const params = (req.params ?? {}) as { protocolVersion?: unknown };
      const requested =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : PROTOCOL_VERSION;
      // Negotiate per the lifecycle spec: echo the client's version when we
      // implement it, otherwise answer with the revision we do implement so
      // the client can decide whether to continue or disconnect. PayPal Emulator
      // implements exactly one, so an older client is always answered
      // 2025-06-18 rather than told "yes" to batching it can't have.
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
        ? requested
        : PROTOCOL_VERSION;
      const instructions = context.instructions
        ? await context.instructions()
        : undefined;
      return reply(
        ok(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          ...(instructions ? { instructions } : {}),
        }),
      );
    }

    case "ping":
      return reply(ok(id, {}));

    case "tools/list":
      return reply(
        ok(id, {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        }),
      );

    case "tools/call": {
      const params = (req.params ?? {}) as {
        name?: unknown;
        arguments?: unknown;
      };
      if (typeof params.name !== "string") {
        return reply(
          fail(id, RPC.INVALID_PARAMS, "tools/call requires a string 'name'."),
        );
      }
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) {
        // An unknown tool is a caller mistake, not a tool outcome — a protocol
        // error (invalid params), not an isError result.
        return reply(
          fail(id, RPC.INVALID_PARAMS, `Unknown tool: ${params.name}`),
        );
      }
      // `arguments` must be an object when present — an array (typeof
      // "object"!) or a scalar is a malformed call, not an empty-args call.
      if (
        params.arguments !== undefined &&
        (typeof params.arguments !== "object" ||
          params.arguments === null ||
          Array.isArray(params.arguments))
      ) {
        return reply(
          fail(id, RPC.INVALID_PARAMS, "'arguments' must be an object."),
        );
      }
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        // Honour the schema's own `additionalProperties: false` before the
        // handler runs: an unrecognised argument is a caller mistake, and
        // dropping it silently would let a typo change what a tool DOES (a
        // mistyped optional `amount` turns a partial refund into a full one).
        // Inside the try, so it surfaces as an isError result like every other
        // argument-validation failure rather than as a protocol error.
        rejectUnknownArgs(args, tool.inputSchema);
        // The one place an MCP tool runs, so the one place its origin is
        // set: every write a tool causes, through a Server Action or an
        // emulator handler, is recorded on the API Requests page as an MCP
        // tool's rather than as the dashboard's (lib/call-origin.ts, #1239).
        // Imported lazily like every non-MCP module here (eslint.config.mjs),
        // though it holds no database: one AsyncLocalStorage and nothing else.
        const { withCallOrigin } = await import("@/lib/call-origin");
        const result = await withCallOrigin("mcp", () => tool.handler(args));
        return reply(ok(id, toolResult(asText(result))));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return reply(ok(id, toolResult(msg, true)));
      }
    }

    default:
      // Unknown notifications are ignored; unknown requests get an error.
      if (isNotification) return null;
      return fail(id, RPC.METHOD_NOT_FOUND, `Unknown method: ${req.method}`);
  }
}
