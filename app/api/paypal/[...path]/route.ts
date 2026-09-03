import { NextResponse } from "next/server";
import {
  assertLiveMutationAllowed,
  getApiBase,
  getEnvironment,
  isOffline,
} from "@/lib/env";
import { addApiLog } from "@/lib/api-log-store";
import {
  verifyWebhookDelivery,
  POLL_TRANSMISSION_PREFIX,
} from "@/lib/emulator/signature";
import { eventBus, REFRESH_UI } from "@/lib/event-bus";
import { isCrossOriginBlocked } from "@/lib/request-origin";

/**
 * Recording API proxy — point your app here instead of directly at PayPal:
 *
 *   PAYPAL_API_BASE=http://localhost:2999/api/paypal
 *
 * Every request is forwarded to the current target (the emulator offline,
 * real PayPal sandbox/live otherwise) and recorded — method, path, status,
 * latency, bodies, and PayPal's debug_id — on the API Requests page. One
 * base URL works in every mode, so switching offline ↔ sandbox never
 * changes your app's config again.
 *
 * The caller's own Authorization header is forwarded but NEVER stored —
 * recorded headers redact credential values. Local-only like everything
 * else: the tunnel host gate 404s this route, and a request carrying a
 * non-loopback `Origin` is refused — that Origin means a browser page sent
 * it, and CORS gates reading the answer, not making the call. Server-side
 * clients send no Origin at all.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_REQUEST_BODY_STORED = 10_000;
const MAX_RESPONSE_BODY_STORED = 20_000;

/** Request headers worth forwarding to the target. */
const FORWARD_REQUEST_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "prefer",
  "paypal-request-id",
  "paypal-partner-attribution-id",
];

/** Response headers worth passing back to the caller. */
const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "paypal-debug-id",
  "retry-after",
  "x-studio-idempotent-replay",
];

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

/** The interesting request headers, with credential values redacted. */
function redactedHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (!value) continue;
    out[name] =
      name === "authorization"
        ? `${value.split(" ")[0] ?? "Bearer"} ••••••••`
        : value;
  }
  return out;
}

function extractDebugId(
  responseBody: string,
  res: Response,
): string | undefined {
  const headerId = res.headers.get("paypal-debug-id");
  if (headerId) return headerId;
  try {
    const parsed = JSON.parse(responseBody) as { debug_id?: string };
    return typeof parsed.debug_id === "string" ? parsed.debug_id : undefined;
  } catch {
    return undefined;
  }
}

async function handle(req: Request): Promise<NextResponse> {
  // A browser page the developer visited must not be able to drive PayPal (or
  // the emulator) through the proxy. The Origin header is not forwarded to the
  // target, so this is the only place the check can happen.
  if (isCrossOriginBlocked(req)) {
    return NextResponse.json(
      {
        name: "STUDIO_FORBIDDEN_ORIGIN",
        message:
          "Cross-origin requests to the API proxy are not allowed. The " +
          "proxy serves server-side integrations, which send no Origin " +
          "header.",
      },
      { status: 403 },
    );
  }

  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/paypal\/?/, "");
  const pathWithQuery = `/${path}${url.search}`;

  const target = (await isOffline()) ? "emulator" : getEnvironment();
  const targetUrl = `${await getApiBase()}/${path}${url.search}`;

  // Live-mode mutations require the server-side STUDIO_ALLOW_LIVE opt-in.
  // The OAuth token exchange stays available — it's how reads authenticate.
  if (path !== "v1/oauth2/token") {
    try {
      await assertLiveMutationAllowed(req.method);
    } catch (err) {
      return NextResponse.json(
        {
          name: "STUDIO_LIVE_MUTATIONS_DISABLED",
          message:
            err instanceof Error ? err.message : "Live mutations disabled",
        },
        { status: 403 },
      );
    }
  }

  // Forward the request as-is (selected headers only, no hop-by-hop noise)
  const forwardHeaders: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) forwardHeaders[name] = value;
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const requestBody = hasBody ? await req.text() : "";

  // Poll-mode verification: PayPal never delivered a polled event, so PayPal
  // cannot verify it — but Studio signed the forward, so Studio can. When a
  // verify-webhook-signature call carries a STUDIO-POLL- transmission id,
  // answer it locally (real HMAC check — tampering still FAILs) instead of
  // forwarding a doomed request to PayPal. Every other verification passes
  // through untouched. The x-studio-verified-by header makes this explicit.
  if (
    req.method === "POST" &&
    path === "v1/notifications/verify-webhook-signature"
  ) {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(requestBody) as Record<string, unknown>;
    } catch {
      // not JSON — let the real target reject it
    }
    const transmissionId = String(parsed?.transmission_id ?? "");
    if (parsed && transmissionId.startsWith(POLL_TRANSMISSION_PREFIX)) {
      const ok = verifyWebhookDelivery({
        transmissionId,
        transmissionTime: String(parsed.transmission_time ?? ""),
        transmissionSig: String(parsed.transmission_sig ?? ""),
        webhookEvent: parsed.webhook_event,
      });
      const responseBody = JSON.stringify({
        verification_status: ok ? "SUCCESS" : "FAILURE",
      });
      await addApiLog({
        id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        method: req.method,
        path: pathWithQuery,
        status: 200,
        durationMs: 0,
        // Verified by Studio's signing contract, not by the mode's target
        target: "emulator",
        requestHeaders: redactedHeaders(req),
        requestBody: truncate(requestBody, MAX_REQUEST_BODY_STORED),
        responseBody,
        createdAt: new Date().toISOString(),
      }).catch(() => undefined);
      eventBus.emit(REFRESH_UI);
      return new NextResponse(responseBody, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-studio-verified-by": "studio-poll-signature",
        },
      });
    }
  }

  const start = Date.now();
  let res: Response;
  let responseBody: string;
  try {
    res = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      ...(hasBody && requestBody ? { body: requestBody } : {}),
      cache: "no-store",
    });
    responseBody = await res.text();
  } catch (err) {
    // Network failure reaching the target — record it and surface a 502
    const message = err instanceof Error ? err.message : "Network error";
    await addApiLog({
      id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      method: req.method,
      path: pathWithQuery,
      status: 0,
      durationMs: Date.now() - start,
      target,
      requestHeaders: redactedHeaders(req),
      requestBody: truncate(requestBody, MAX_REQUEST_BODY_STORED),
      responseBody: truncate(message, MAX_RESPONSE_BODY_STORED),
      createdAt: new Date().toISOString(),
    }).catch(() => undefined);
    eventBus.emit(REFRESH_UI);
    return NextResponse.json(
      { name: "STUDIO_PROXY_ERROR", message },
      { status: 502 },
    );
  }
  const durationMs = Date.now() - start;

  await addApiLog({
    id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    method: req.method,
    path: pathWithQuery,
    status: res.status,
    durationMs,
    target,
    debugId: extractDebugId(responseBody, res),
    requestHeaders: redactedHeaders(req),
    requestBody: truncate(requestBody, MAX_REQUEST_BODY_STORED),
    responseBody: truncate(responseBody, MAX_RESPONSE_BODY_STORED),
    createdAt: new Date().toISOString(),
  }).catch(() => undefined);
  eventBus.emit(REFRESH_UI);

  const responseHeaders: Record<string, string> = {};
  for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
    const value = res.headers.get(name);
    if (value) responseHeaders[name] = value;
  }

  if (res.status === 204 || responseBody.length === 0) {
    return new NextResponse(null, {
      status: res.status,
      headers: responseHeaders,
    });
  }
  return new NextResponse(responseBody, {
    status: res.status,
    headers: responseHeaders,
  });
}

export async function GET(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function POST(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function PUT(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function PATCH(req: Request): Promise<NextResponse> {
  return handle(req);
}
export async function DELETE(req: Request): Promise<NextResponse> {
  return handle(req);
}
