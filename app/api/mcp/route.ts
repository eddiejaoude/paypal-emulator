/**
 * MCP endpoint — Streamable HTTP transport for the Model Context Protocol.
 *
 * An agent (Claude Code, Cursor, …) POSTs JSON-RPC 2.0 messages here to list
 * and call Studio's tools. Wire it up with:
 *
 *   claude mcp add --transport http studio http://127.0.0.1:2999/api/mcp
 *
 * Off by default: while disabled the endpoint answers a bare 404 to every verb,
 * so it reads as "not here" to anything probing it. The developer enables it
 * from the toolbar (lib/mcp/enabled). The tools drive real sandbox state, so
 * exposure is opt-in — and live mutations stay blocked regardless (lib/mcp/tools).
 *
 * Three request gates before dispatch:
 *   • Host must be loopback — the npm scripts bind -H 127.0.0.1, but a custom
 *     start (-H 0.0.0.0, Docker) would otherwise expose the tools to the LAN,
 *     since non-browser clients send no Origin for the Origin gate to catch.
 *   • Origin, when present, must be loopback — rejects drive-by browser pages
 *     via a fixed allowlist (resistant to DNS rebinding).
 *   • MCP-Protocol-Version, when present, must be a revision Studio speaks —
 *     the transport spec requires HTTP 400 otherwise. Absent means a client
 *     written before the header existed; the spec says to assume 2025-03-26
 *     and serve it, not to reject.
 *
 * The protocol logic lives in lib/mcp/server (pure, unit-tested); this file is
 * just the HTTP shell: gate, guard, parse, dispatch, reply.
 */

import { isMcpEnabled } from "@/lib/mcp/enabled";
import { isCrossOriginBlocked, isLocalHostHeader } from "@/lib/request-origin";
import {
  handleMessage,
  checkProtocolVersion,
  fail,
  RPC,
} from "@/lib/mcp/server";
import { TOOLS } from "@/lib/mcp/tools";

const NOT_FOUND = () => new Response(null, { status: 404 });

/** Non-POST verbs: bare 404 while disabled, 405 once enabled. Exported for
 * every verb Next would otherwise auto-answer with a 405 that leaks the
 * endpoint's existence to a prober. */
async function methodNotAllowed(): Promise<Response> {
  if (!(await isMcpEnabled())) return NOT_FOUND();
  return new Response("Method Not Allowed — POST JSON-RPC to this endpoint.", {
    status: 405,
    headers: { Allow: "POST" },
  });
}

/** MCP advertises the Streamable HTTP endpoint over POST; GET has no SSE here. */
export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;

export async function OPTIONS(): Promise<Response> {
  if (!(await isMcpEnabled())) return NOT_FOUND();
  return new Response(null, { status: 204, headers: { Allow: "POST" } });
}

export async function POST(req: Request): Promise<Response> {
  if (!(await isMcpEnabled())) return NOT_FOUND();

  const host = req.headers.get("host");
  if (!host || !isLocalHostHeader(host)) {
    return Response.json(
      {
        error: "The MCP endpoint only accepts requests addressed to localhost.",
      },
      { status: 403 },
    );
  }

  if (isCrossOriginBlocked(req)) {
    return Response.json(
      { error: "Cross-origin requests to the MCP endpoint are not allowed." },
      { status: 403 },
    );
  }

  // Version check before the body is read: a client on a revision Studio
  // can't serve gets one clear 400 (with the supported list in `data`) rather
  // than a reply that silently means something else in its dialect.
  const versionError = checkProtocolVersion(
    req.headers.get("mcp-protocol-version"),
  );
  if (versionError) return Response.json(versionError, { status: 400 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(fail(null, RPC.PARSE_ERROR, "Parse error."), {
      status: 400,
    });
  }

  // JSON-RPC batching is intentionally unsupported: no mainstream MCP client
  // batches, the 2025-06-18 spec revision removed it, and running an array of
  // messages through Promise.all would race mutations against one SQLite file.
  if (Array.isArray(body)) {
    return Response.json(
      fail(null, RPC.INVALID_REQUEST, "JSON-RPC batching is not supported."),
      { status: 400 },
    );
  }

  const reply = await handleMessage(body, TOOLS);
  if (reply === null) return new Response(null, { status: 202 });
  // A malformed message gets HTTP 400 like the parse/batch faults above; a
  // well-formed request whose reply happens to be an error stays HTTP 200.
  const status = reply.error?.code === RPC.INVALID_REQUEST ? 400 : 200;
  return Response.json(reply, { status });
}
