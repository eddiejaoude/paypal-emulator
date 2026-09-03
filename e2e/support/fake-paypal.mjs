/**
 * A stand-in for PayPal's REST API, for tests that need to control what
 * verify-webhook-signature answers.
 *
 * Studio's whole fail-closed design turns on three different answers to one
 * question — SUCCESS, FAILURE, and "no answer at all" — and the last one is
 * unreachable in a test suite that can only talk to the real PayPal. This
 * serves the two endpoints Studio calls on that path and lets a spec choose
 * the reply:
 *
 *   POST /v1/oauth2/token                            → an access token
 *   POST /v1/notifications/verify-webhook-signature  → the configured answer
 *   GET  /v1/notifications/webhooks-events           → events for poll mode,
 *                                                      paginated the way
 *                                                      PayPal paginates it
 *   POST /_mode  {"mode":"SUCCESS"}                  → set the answer
 *   POST /_events {"events":[…]}                     → queue polled events
 *                 {"failWith":{"status":429,…}}      → make the list fail
 *   GET  /_polls                                     → the webhooks-events
 *                                                      requests received, in
 *                                                      order, with their query
 *   GET  /_mode                                      → read it (readiness probe)
 *
 * Modes: SUCCESS · FAILURE · ERROR (HTTP 500, i.e. an outage) ·
 *        GARBAGE (200 with an unreadable body) · TOKEN_ERROR (the token
 *        exchange itself fails) · INVALID (HTTP 400 — the verification
 *        REQUEST is rejected) · HANG (never answers, so the caller's own
 *        timeout is the only thing that ends the call).
 *
 * Studio only ever talks to this because a test set STUDIO_PAYPAL_API_BASE,
 * which is loopback-only and refused in live mode (see lib/env.ts).
 */
import { createServer } from "node:http";

const PORT = Number(process.env.FAKE_PAYPAL_PORT ?? 3993);
let mode = "SUCCESS";
/** What GET /v1/notifications/webhooks-events returns (poll mode). */
let pollEvents = [];
/** When set, that endpoint fails instead: {status, retryAfter}. */
let pollFailure = null;
/** Every webhooks-events request, so specs can assert the window and paging. */
let pollRequests = [];
/** Every verification request received, so specs can assert Studio asked. */
const verifications = [];

/**
 * One page of webhooks-events. PayPal paginates this list by HATEOAS only —
 * no page/total_pages — so the next page is reachable solely through an
 * ABSOLUTE links[rel="next"] href carrying move_to/index_id, exactly as
 * served here.
 */
function webhookEventsPage(query) {
  const pageSize = Math.max(1, Number(query.get("page_size") ?? 10));
  const from = Number(query.get("index_id") ?? 0);
  const events = pollEvents.slice(from, from + pageSize);
  const nextFrom = from + pageSize;
  // Real hrefs repeat the window, so the follow-up request carries it too.
  const window = query.get("start_time")
    ? `&start_time=${encodeURIComponent(query.get("start_time"))}`
    : "";
  const base = "https://api-m.paypal.com/v1/notifications/webhooks-events";
  const links = [
    {
      href: `${base}?page_size=${pageSize}&index_id=${from}${window}`,
      rel: "self",
      method: "GET",
    },
  ];
  if (nextFrom < pollEvents.length) {
    links.push({
      href: `${base}?page_size=${pageSize}&move_to=next&index_id=${nextFrom}${window}`,
      rel: "next",
      method: "GET",
    });
  }
  return { events, count: events.length, links };
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => resolve(raw));
  });
}

createServer((req, res) => {
  const url = (req.url ?? "/").split("?")[0];

  if (req.method === "GET" && url === "/_mode") {
    return json(res, 200, { mode, verifications: verifications.length });
  }
  if (req.method === "GET" && url === "/_verifications") {
    return json(res, 200, verifications);
  }
  if (req.method === "GET" && url === "/_polls") {
    return json(res, 200, pollRequests);
  }
  if (req.method === "GET" && url === "/v1/notifications/webhooks-events") {
    const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
    pollRequests.push({
      startTime: query.get("start_time"),
      pageSize: query.get("page_size"),
      indexId: query.get("index_id"),
      moveTo: query.get("move_to"),
    });
    if (pollFailure) {
      const headers = { "content-type": "application/json" };
      if (pollFailure.retryAfter) {
        headers["retry-after"] = String(pollFailure.retryAfter);
      }
      res.writeHead(pollFailure.status ?? 500, headers);
      return res.end(
        JSON.stringify({ name: "RATE_LIMIT_REACHED", message: "Too many" }),
      );
    }
    return json(res, 200, webhookEventsPage(query));
  }

  void readBody(req).then((raw) => {
    if (req.method === "POST" && url === "/_mode") {
      const next = JSON.parse(raw || "{}");
      mode = String(next.mode ?? "SUCCESS");
      if (next.reset) verifications.length = 0;
      return json(res, 200, { mode });
    }

    if (req.method === "POST" && url === "/_events") {
      const next = JSON.parse(raw || "{}");
      pollEvents = Array.isArray(next.events) ? next.events : [];
      pollFailure = next.failWith ?? null;
      // Each queue-up starts a fresh recording, so a spec reads only its own
      // requests.
      pollRequests = [];
      return json(res, 200, { events: pollEvents.length });
    }

    if (req.method === "POST" && url === "/v1/oauth2/token") {
      if (mode === "TOKEN_ERROR") {
        return json(res, 500, { error: "server_error" });
      }
      // Short-lived on purpose: Studio caches tokens per API base, and a long
      // TTL would let one spec's token outlive the mode it was minted under.
      return json(res, 200, { access_token: "FAKE-TOKEN", expires_in: 60 });
    }

    if (
      req.method === "POST" &&
      url === "/v1/notifications/verify-webhook-signature"
    ) {
      let payload = {};
      try {
        payload = JSON.parse(raw || "{}");
      } catch {
        // recorded as-is below
      }
      verifications.push({
        webhook_id: payload.webhook_id,
        transmission_id: payload.transmission_id,
        transmission_time: payload.transmission_time,
        eventId: payload.webhook_event?.id,
        // The request BYTES, so a spec can prove Studio spliced the delivery
        // it received in verbatim rather than re-serialising it.
        raw,
        mode,
      });

      if (mode === "ERROR") return json(res, 500, { name: "INTERNAL" });
      if (mode === "GARBAGE") return json(res, 200, { unexpected: true });
      // What real PayPal answers when the verification request itself is
      // invalid — junk cert_url, malformed fields. A verdict on the QUESTION,
      // not the signature: Studio must settle these, never hold them.
      if (mode === "INVALID") {
        return json(res, 400, {
          name: "VALIDATION_ERROR",
          message: "Invalid data provided",
          debug_id: "fake-debug-id",
        });
      }
      // A PayPal that accepts the request and then says nothing — the case
      // that used to cost Studio 15s × 3 attempts plus backoff, i.e. far
      // more than PayPal's own ~30s acknowledgement window. The socket is
      // simply left open; whatever ends this call is the CALLER's budget.
      if (mode === "HANG") return;
      return json(res, 200, {
        verification_status: mode === "FAILURE" ? "FAILURE" : "SUCCESS",
      });
    }

    // Anything else Studio might call while these specs run.
    return json(res, 404, { name: "RESOURCE_NOT_FOUND" });
  });
}).listen(PORT, "127.0.0.1");
