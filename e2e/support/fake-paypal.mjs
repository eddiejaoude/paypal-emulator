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
 * A second instance of this server (a different FAKE_PAYPAL_PORT) stands in
 * for PayPal in the "sandbox" project, where the point is a REAL sync rather
 * than a verification verdict. Those calls answer canned, deterministic data:
 *
 *   GET  /v1/reporting/transactions                  → two Transaction Search
 *                                                      rows, dated now
 *   GET  /v1/billing/plans                           → one ACTIVE plan (plus
 *                                                      one INACTIVE, which
 *                                                      the dashboard filters)
 *   GET  /v1/notifications/webhooks                  → one registered endpoint
 *   POST /v2/checkout/orders                         → a created order
 *   POST /v2/checkout/orders/{id}/authorize          → an authorization
 *   POST /v2/payments/authorizations/{id}/void       → 204, then 422 on a
 *                                                      second void
 *   POST /v1/billing/subscriptions                   → APPROVAL_PENDING
 *   POST /v1/notifications/simulate-event            → 202
 *   GET  /_simulations                               → the simulate-event
 *                                                      bodies received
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
/** Every simulate-event request, so specs can assert what Studio asked for. */
const simulations = [];
/** Authorizations handed out by /authorize, and which of them are voided. */
const authorizations = new Map();
/** Captures handed out by /capture, and which of them are refunded. */
const captures = new Map();
/** Monotonic suffix so every created resource is distinguishable. */
let seq = 0;

/**
 * The canned Transaction Search response. Dated relative to NOW so it always
 * falls inside whatever sync window the test set, and shaped as the real
 * report is: two rows, one of them the fee row that shares its
 * transaction_id (`balance_affecting_records_only=N` is what asks for it),
 * which is exactly the pair Studio's row keys exist for.
 */
function transactionsPage() {
  const at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return {
    total_pages: 1,
    transaction_details: [
      {
        transaction_info: {
          transaction_id: "FAKE-TXN-0001",
          transaction_event_code: "T0006",
          transaction_status: "S",
          transaction_amount: { value: "41.00", currency_code: "USD" },
          fee_amount: { value: "-1.49", currency_code: "USD" },
          paypal_reference_id: "FAKE-ODR-0001",
          paypal_reference_id_type: "ODR",
          transaction_initiation_date: at,
          transaction_updated_date: at,
        },
        payer_info: {
          email_address: "fake-buyer@sandbox.example.com",
          payer_name: { given_name: "Fake", surname: "Buyer" },
        },
      },
      {
        transaction_info: {
          transaction_id: "FAKE-TXN-0002",
          transaction_event_code: "T0107",
          transaction_status: "S",
          transaction_amount: { value: "-1.49", currency_code: "USD" },
          transaction_initiation_date: at,
        },
        payer_info: { email_address: "fake-buyer@sandbox.example.com" },
      },
    ],
  };
}

/**
 * The canned plans list. The INACTIVE plan is here on purpose: the dashboard
 * sync filters by status itself (fetchPayPalPlans), so a fixture with only
 * ACTIVE plans would leave that filter unproven.
 */
function plansPage() {
  const cycles = (value) => [
    {
      tenure_type: "REGULAR",
      pricing_scheme: { fixed_price: { value, currency_code: "USD" } },
      frequency: { interval_unit: "MONTH", interval_count: 1 },
    },
  ];
  return {
    total_pages: 1,
    plans: [
      {
        id: "P-FAKE-ACTIVE",
        name: "Fake Sandbox Plan",
        description: "Canned plan served by the fake PayPal.",
        status: "ACTIVE",
        product_id: "PROD-FAKE",
        billing_cycles: cycles("31.00"),
        create_time: new Date().toISOString(),
      },
      {
        id: "P-FAKE-INACTIVE",
        name: "Fake Retired Plan",
        status: "INACTIVE",
        product_id: "PROD-FAKE",
        billing_cycles: cycles("9.00"),
        create_time: new Date().toISOString(),
      },
    ],
  };
}

/** The canned registered-webhook list. */
function webhooksList() {
  return {
    webhooks: [
      {
        id: "WH-FAKE-ENDPOINT",
        url: "https://fake-app.example.com/api/webhooks/paypal",
        event_types: [
          { name: "PAYMENT.CAPTURE.COMPLETED" },
          { name: "BILLING.SUBSCRIPTION.ACTIVATED" },
        ],
        create_time: new Date().toISOString(),
      },
    ],
  };
}

/**
 * A GET /v2/checkout/orders/{id} answer for the buyer-approval real-return
 * flow (#68): an APPROVED, CAPTURE-intent order ready for the merchant to
 * capture. The id is echoed from the path so the page shows the real id.
 */
function approvedOrder(id) {
  return {
    id,
    status: "APPROVED",
    intent: "CAPTURE",
    purchase_units: [{ amount: { currency_code: "USD", value: "42.00" } }],
    payer: {
      email_address: "real.buyer@example.com",
      name: { given_name: "Real", surname: "Buyer" },
    },
    create_time: new Date().toISOString(),
  };
}

/**
 * A GET /v1/billing/subscriptions/{id} answer for the real-return flow (#68):
 * an ACTIVE subscription, as PayPal reports one the buyer just approved.
 */
function activeSubscription(id) {
  return {
    id,
    status: "ACTIVE",
    plan_id: "P-REAL-PLAN",
    plan: { name: "Real Pro Monthly" },
    subscriber: {
      email_address: "real.subscriber@example.com",
      name: { given_name: "Real", surname: "Subscriber" },
    },
    billing_info: {
      next_billing_time: "2099-01-01T00:00:00Z",
      last_payment: { amount: { currency_code: "USD", value: "29.00" } },
    },
    create_time: new Date().toISOString(),
  };
}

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
  if (req.method === "GET" && url === "/_simulations") {
    return json(res, 200, simulations);
  }
  // ── Canned sync answers (the "sandbox" project) ──────────────────────────
  if (req.method === "GET" && url === "/v1/reporting/transactions") {
    return json(res, 200, transactionsPage());
  }
  if (req.method === "GET" && url === "/v1/billing/plans") {
    return json(res, 200, plansPage());
  }
  if (req.method === "GET" && url === "/v1/notifications/webhooks") {
    return json(res, 200, webhooksList());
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
  // ── Single-resource reads (the buyer-approval real-return flow, #68) ───────
  if (req.method === "GET" && /^\/v2\/checkout\/orders\/[^/]+$/.test(url)) {
    return json(res, 200, approvedOrder(decodeURIComponent(url.split("/")[4])));
  }
  if (
    req.method === "GET" &&
    /^\/v1\/billing\/subscriptions\/[^/]+$/.test(url)
  ) {
    return json(
      res,
      200,
      activeSubscription(decodeURIComponent(url.split("/")[4])),
    );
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

    // ── Canned mutation answers (the "sandbox" project) ────────────────────

    if (req.method === "POST" && url === "/v2/checkout/orders") {
      const id = `ORD-FAKE-${++seq}`;
      return json(res, 201, {
        id,
        status: "CREATED",
        links: [
          {
            rel: "approve",
            href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}`,
            method: "GET",
          },
        ],
      });
    }

    // Capture + refund complete the one money path the cassette spec records
    // (create → capture → refund) and replays offline.
    if (
      req.method === "POST" &&
      /^\/v2\/checkout\/orders\/[^/]+\/capture$/.test(url)
    ) {
      const orderId = url.split("/")[4];
      const captureId = `CAP-FAKE-${++seq}`;
      captures.set(captureId, { orderId, refunded: false });
      return json(res, 201, {
        id: orderId,
        status: "COMPLETED",
        purchase_units: [
          {
            payments: {
              captures: [
                {
                  id: captureId,
                  status: "COMPLETED",
                  amount: { currency_code: "USD", value: "42.00" },
                },
              ],
            },
          },
        ],
      });
    }

    if (
      req.method === "POST" &&
      /^\/v2\/payments\/captures\/[^/]+\/refund$/.test(url)
    ) {
      const captureId = url.split("/")[4];
      const known = captures.get(captureId);
      if (!known) {
        return json(res, 404, {
          name: "RESOURCE_NOT_FOUND",
          message: "Specified resource ID does not exist.",
        });
      }
      known.refunded = true;
      return json(res, 201, {
        id: `REF-FAKE-${++seq}`,
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "42.00" },
      });
    }

    if (
      req.method === "POST" &&
      /^\/v2\/checkout\/orders\/[^/]+\/authorize$/.test(url)
    ) {
      const orderId = url.split("/")[4];
      const authorizationId = `AUTH-FAKE-${++seq}`;
      authorizations.set(authorizationId, { orderId, voided: false });
      return json(res, 201, {
        id: orderId,
        status: "COMPLETED",
        purchase_units: [
          {
            payments: {
              authorizations: [{ id: authorizationId, status: "CREATED" }],
            },
          },
        ],
      });
    }

    if (
      req.method === "POST" &&
      /^\/v2\/payments\/authorizations\/[^/]+\/void$/.test(url)
    ) {
      const authorizationId = url.split("/")[4];
      const known = authorizations.get(authorizationId);
      if (!known) {
        return json(res, 404, {
          name: "RESOURCE_NOT_FOUND",
          message: "Specified resource ID does not exist.",
        });
      }
      // Voiding twice is what PayPal refuses, and the second attempt is the
      // only way a spec can tell a real void from a no-op that answered 204.
      if (known.voided) {
        return json(res, 422, {
          name: "UNPROCESSABLE_ENTITY",
          details: [{ issue: "AUTHORIZATION_ALREADY_VOIDED" }],
        });
      }
      known.voided = true;
      res.writeHead(204);
      return res.end();
    }

    if (req.method === "POST" && url === "/v1/billing/subscriptions") {
      const id = `I-FAKE${++seq}`;
      return json(res, 201, {
        id,
        status: "APPROVAL_PENDING",
        links: [
          {
            rel: "approve",
            href: `https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=${id}`,
            method: "GET",
          },
        ],
      });
    }

    if (req.method === "POST" && url === "/v1/notifications/simulate-event") {
      let payload = {};
      try {
        payload = JSON.parse(raw || "{}");
      } catch {
        // recorded as-is below
      }
      simulations.push({
        webhook_id: payload.webhook_id,
        event_type: payload.event_type,
        resource_version: payload.resource_version,
        raw,
      });
      return json(res, 202, {
        id: `WH-SIM-${simulations.length}`,
        event_type: payload.event_type,
        event_version: "1.0",
        resource_type: "capture",
      });
    }

    // Anything else Studio might call while these specs run.
    return json(res, 404, { name: "RESOURCE_NOT_FOUND" });
  });
}).listen(PORT, "127.0.0.1");
