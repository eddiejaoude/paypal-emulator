/**
 * A stand-in for PayPal's REST API, for tests that need to control what
 * verify-webhook-signature answers.
 *
 * PayPal Emulator's whole fail-closed design turns on three different answers to one
 * question — SUCCESS, FAILURE, and "no answer at all" — and the last one is
 * unreachable in a test suite that can only talk to the real PayPal. This
 * serves the two endpoints PayPal Emulator calls on that path and lets a spec choose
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
 *                 {"holdNextPage":true}              → park every next-page
 *                                                      request until a list
 *                                                      request with no
 *                                                      start_time arrives,
 *                                                      or for at most
 *                                                      HOLD_CAP_MS, after
 *                                                      which the hold is off
 *                                                      (#1042)
 *   GET  /_polls                                     → the webhooks-events
 *                                                      requests received, in
 *                                                      order, with their query
 *   GET  /_mode                                      → read it (readiness probe)
 *   GET  /_tokens                                    → how many token
 *                                                      exchanges arrived
 *   GET  /_requests                                  → how many PayPal API
 *                                                      requests arrived, of
 *                                                      any kind (#292: the
 *                                                      sandbox snapshot's
 *                                                      "no network calls")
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
 *   POST /v1/notifications/simulate-event          → 202
 *   GET  /v1/reporting/balances                    → two currencies, one of
 *                                                    them with a withheld
 *                                                    amount (#49)
 *   PATCH /v1/notifications/webhooks/{id}          → replaces the endpoint's
 *                                                    event types, keeping the
 *                                                    id (#49)
 *   GET  /_simulations                             → the simulate-event
 *                                                    bodies received
 *   GET  /_searches                                → the Transaction Search
 *                                                    queries received, with
 *                                                    their filter parameters
 *   POST /_searches                                → start a fresh recording
 *   POST /_reported-orders                         → the orders Transaction
 *                                                    Search reports from now
 *                                                    on, each as a settled
 *                                                    'ODR' row (#331)
 *   GET  /_webhook-patches                         → the webhook PATCH bodies
 *   GET  /v1/catalogs/products                     → the products this fake
 *                                                    has created, empty until
 *                                                    an apply makes one (#238)
 *   POST /v1/catalogs/products                     → a product, keeping the
 *                                                    id apply sent (#238)
 *   POST /v1/billing/plans                         → a plan, with an id PayPal
 *                                                    picked, not apply (#238)
 *   GET  /v1/billing/plans/{id}                    → one plan this fake made,
 *                                                    else 404 (#238)
 *   POST /_stale-token {"stale":true}               → PayPal keeps handing
 *                                                    out a token minted
 *                                                    before Transaction
 *                                                    Search was enabled
 *                                                    (#1024): no reporting
 *                                                    scope, and both
 *                                                    reporting reads 403
 *   POST /v1/oauth2/token/terminate                → ends that token, so the
 *                                                    next exchange carries
 *                                                    the scope (#1024)
 *   GET  /_terminations                            → the terminate bodies
 *                                                    received
 *
 * Modes: SUCCESS · FAILURE · ERROR (HTTP 500, i.e. an outage) ·
 *        GARBAGE (200 with an unreadable body) · TOKEN_ERROR (the token
 *        exchange itself fails) · BAD_CREDENTIALS (HTTP 401 invalid_client —
 *        the wrong client id/secret, or a production app's pair sent to the
 *        sandbox host, which is the mistake the credential test has to
 *        name, #49) ·
 *        INVALID (HTTP 400 — the verification REQUEST is rejected) ·
 *        HANG (never answers, so the caller's own timeout is the only thing
 *        that ends the call).
 *
 * The mode a spec never sets is the STARTING one: FAKE_PAYPAL_MODE picks it,
 * so an instance can stand for a PayPal that refuses from the first request.
 * That is how the env-switch server gets its 401 (#229) — no spec on it
 * touches /_mode, and it must not have to.
 *
 * PayPal Emulator only ever talks to this because a test set PAYPAL_EMULATOR_PAYPAL_API_BASE,
 * which is loopback-only (see lib/env.ts) — the only PayPal host PayPal Emulator can
 * resolve without it is the sandbox.
 */
import { createServer } from "node:http";

const PORT = Number(process.env.FAKE_PAYPAL_PORT ?? 3993);
let mode = process.env.FAKE_PAYPAL_MODE ?? "SUCCESS";
/** Optional client id refused at OAuth while every other synthetic app succeeds. */
let refusedClientId = null;
/** What GET /v1/notifications/webhooks-events returns (poll mode). */
let pollEvents = [];
/** When set, that endpoint fails instead: {status, retryAfter}. */
let pollFailure = null;
/** Every webhooks-events request, so specs can assert the window and paging. */
let pollRequests = [];
/**
 * Whether a next-page request waits for a list request with no start_time,
 * and the parked answers. It lets a spec put PayPal Emulator's auto-sync, which lists
 * this endpoint with no window, in the middle of the relay's paging on every
 * run instead of only when the machine is slow enough (#1042).
 */
let holdNextPage = false;
let parkedPages = [];
/**
 * How long a next page is held when no windowless request ever comes. Once it
 * fires, the windowless request is not coming, so the hold ends for every
 * page rather than costing one wait per hop and per tick.
 *
 * Must stay below the transport's per-attempt timeout (DEFAULT_TIMEOUT_MS,
 * 15 s, in lib/paypal-http.ts). At or above it the relay aborts the parked
 * hop and retries it, the retry is logged as one more request, and the
 * paging spec fails on a diff that points at paging instead of at the hold.
 */
const HOLD_CAP_MS = 10_000;

/** Every verification request received, so specs can assert PayPal Emulator asked. */
const verifications = [];
/** Every simulate-event request, so specs can assert what PayPal Emulator asked for. */
const simulations = [];
/** Every Transaction Search query, so specs can assert the filters sent (#49). */
let searches = [];
/**
 * Orders a spec has told Transaction Search to report, as PayPal eventually
 * does: one settled row per order, referencing it with type 'ODR'. Empty
 * until a spec asks (#331), so every other spec's canned pair is unchanged.
 */
let reportedOrders = [];
/** The registered endpoint's event types — PATCH replaces them (#49). */
let webhookEvents = [
  "PAYMENT.CAPTURE.COMPLETED",
  "BILLING.SUBSCRIPTION.ACTIVATED",
];
/** Every webhook PATCH body received, so specs can assert the JSON patch (#49). */
const webhookPatches = [];
/** Token exchanges received, readable at /_tokens — the outbound call COUNT. */
let tokenRequests = 0;
/** Every request to a PayPal path (anything but this fake's own `/_` controls). */
let apiRequests = 0;
/** Authorizations handed out by /authorize, and which of them are voided. */
const authorizations = new Map();
/** Captures handed out by /capture, and which of them are refunded. */
const captures = new Map();
/** Monotonic suffix so every created resource is distinguishable. */
let seq = 0;
/** Catalog products created through POST /v1/catalogs/products, by id (#238). */
const catalogProducts = new Map();
/** Plans created through POST /v1/billing/plans, by the id THIS end picked. */
const catalogPlans = new Map();
/**
 * The token PayPal hands out while Transaction Search was enabled AFTER it
 * was minted (#1024): it lacks the reporting scope until a terminate ends
 * it. Off by default: every token is the scoped FAKE-TOKEN.
 */
const UNSCOPED_TOKEN = "FAKE-TOKEN-UNSCOPED";
let staleToken = false;
/** Every terminate body received, so a spec can assert what PayPal Emulator sent. */
let terminations = [];

/**
 * The canned Transaction Search response. Dated relative to NOW so it always
 * falls inside whatever sync window the test set, and shaped as the real
 * report is: two rows, one of them the fee row that shares its
 * transaction_id (`balance_affecting_records_only=N` is what asks for it),
 * which is exactly the pair PayPal Emulator's row keys exist for.
 *
 * Plus whatever a spec registered at POST /_reported-orders: PayPal publishes
 * an order hours after it happened, and that delay is the whole subject of
 * the provenance work (#331).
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
      ...reportedOrders.map((order) => reportedOrderRow(order, at)),
    ],
  };
}

/**
 * The reporting row PayPal publishes for an order, hours after it was made.
 * `paypal_reference_id` + type 'ODR' is the only thing tying it back to the
 * order id, which is exactly what PayPal Emulator's supersede pass reads.
 */
function reportedOrderRow(order, at) {
  return {
    transaction_info: {
      transaction_id: order.transactionId,
      transaction_event_code: "T0006",
      transaction_status: "S",
      transaction_amount: {
        value: order.value,
        currency_code: order.currency,
      },
      paypal_reference_id: order.id,
      paypal_reference_id_type: "ODR",
      transaction_initiation_date: at,
      transaction_updated_date: at,
    },
    payer_info: {
      email_address: "fake-buyer@sandbox.example.com",
      payer_name: { given_name: "Fake", surname: "Buyer" },
    },
  };
}

/**
 * When the canned plans and the registered endpoint were "created": once, at
 * boot. PayPal's create_time names when a resource was made, not when it was
 * listed, and a value that moved on every GET made every re-sync of an
 * unchanged list a change, so each one refreshed every open tab (#334).
 */
const LISTED_CREATE_TIME = new Date().toISOString();

/**
 * The canned plans list. The INACTIVE plan is here on purpose: the dashboard
 * sync filters by status itself (fetchPayPalPlans), so a fixture with only
 * ACTIVE plans would leave that filter unproven. The tiered plan is too: its
 * REGULAR cycle is the shape sandbox lists for one (measured 2026-10-28,
 * #890), a pricing_scheme with tiers and no fixed_price, which the sync once
 * stored as 0 USD.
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
        create_time: LISTED_CREATE_TIME,
      },
      {
        id: "P-FAKE-INACTIVE",
        name: "Fake Retired Plan",
        status: "INACTIVE",
        product_id: "PROD-FAKE",
        billing_cycles: cycles("9.00"),
        create_time: LISTED_CREATE_TIME,
      },
      {
        id: "P-FAKE-TIERED",
        name: "Fake Tiered Plan",
        description: "Canned tiered plan: no fixed price.",
        status: "ACTIVE",
        product_id: "PROD-FAKE",
        billing_cycles: [
          {
            tenure_type: "REGULAR",
            sequence: 1,
            total_cycles: 0,
            pricing_scheme: {
              version: 1,
              pricing_model: "TIERED",
              tiers: [
                {
                  starting_quantity: "1",
                  ending_quantity: "10",
                  amount: { currency_code: "GBP", value: "5.0" },
                },
                {
                  starting_quantity: "11",
                  amount: { currency_code: "GBP", value: "4.0" },
                },
              ],
            },
            frequency: { interval_unit: "MONTH", interval_count: 1 },
          },
        ],
        create_time: LISTED_CREATE_TIME,
      },
    ],
  };
}

/** The canned registered-webhook list. Its event types are PATCH-able (#49). */
function webhooksList() {
  return {
    webhooks: [
      {
        id: "WH-FAKE-ENDPOINT",
        url: "https://fake-app.example.com/api/webhooks/paypal",
        event_types: webhookEvents.map((name) => ({ name })),
        create_time: LISTED_CREATE_TIME,
      },
    ],
  };
}

/**
 * The canned balances answer (GET /v1/reporting/balances, #49). Two
 * currencies, so the Overview card is proven to render more than one, and
 * with a withheld amount on the primary — the field a card that only read
 * `total_balance` would silently drop.
 */
function balancesPage() {
  return {
    balances: [
      {
        currency: "USD",
        primary: true,
        total_balance: { currency_code: "USD", value: "1750.25" },
        available_balance: { currency_code: "USD", value: "1600.25" },
        withheld_balance: { currency_code: "USD", value: "150.00" },
      },
      {
        currency: "EUR",
        primary: false,
        total_balance: { currency_code: "EUR", value: "42.00" },
        available_balance: { currency_code: "EUR", value: "42.00" },
        withheld_balance: { currency_code: "EUR", value: "0.00" },
      },
    ],
    as_of_time: new Date().toISOString(),
    last_refresh_time: new Date().toISOString(),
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
 * The prefix of a subscription id this fake answers as one in its first
 * cycle: no `billing_info.last_payment`, on a plan PayPal Emulator never synced and
 * this fake does not hold, so nothing states its price (#881).
 */
const UNPRICED_SUBSCRIPTION_PREFIX = "I-TRIAL";

/** A GET /v1/billing/subscriptions/{id} answer for an id, by its prefix. */
function subscriptionById(id) {
  if (!id.startsWith(UNPRICED_SUBSCRIPTION_PREFIX)) {
    return activeSubscription(id);
  }
  const sub = activeSubscription(id);
  return {
    ...sub,
    plan_id: "P-UNSYNCED-PLAN",
    plan: { name: "Real Trial Monthly" },
    billing_info: { next_billing_time: sub.billing_info.next_billing_time },
  };
}

/** Answer every next page the hold parked, ending their cap timers. */
function releaseParkedPages() {
  const parked = parkedPages;
  parkedPages = [];
  for (const page of parked) {
    clearTimeout(page.timer);
    page.answer();
  }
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
  const base =
    "https://api-m.sandbox.paypal.com/v1/notifications/webhooks-events";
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
  if (!url.startsWith("/_")) apiRequests++;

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
  // The Transaction Search queries received, newest last (#49).
  if (req.method === "GET" && url === "/_searches") {
    return json(res, 200, searches);
  }
  // The webhook PATCH bodies received (#49).
  if (req.method === "GET" && url === "/_webhook-patches") {
    return json(res, 200, webhookPatches);
  }
  // How many token exchanges arrived. What PayPal Emulator's PayPal traffic COSTS is a
  // claim the docs make (once per sync attempt, once per uncached /dashboard
  // render), and this is the only place it can be counted (#229).
  if (req.method === "GET" && url === "/_tokens") {
    return json(res, 200, { count: tokenRequests });
  }
  // Every PayPal call of any kind, so a spec can prove a state made none.
  if (req.method === "GET" && url === "/_requests") {
    return json(res, 200, { count: apiRequests });
  }
  if (req.method === "GET" && url === "/_terminations") {
    return json(res, 200, terminations);
  }
  // A reporting read with the scopeless token: PayPal's 403 (#1024).
  if (
    req.method === "GET" &&
    url.startsWith("/v1/reporting/") &&
    req.headers.authorization === `Bearer ${UNSCOPED_TOKEN}`
  ) {
    return json(res, 403, {
      name: "NOT_AUTHORIZED",
      message: "Authorization failed due to insufficient permissions.",
    });
  }
  // ── Canned sync answers (the "sandbox" project) ──────────────────────────
  if (req.method === "GET" && url === "/v1/reporting/transactions") {
    const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
    searches.push({
      status: query.get("transaction_status"),
      type: query.get("transaction_type"),
      currency: query.get("transaction_currency"),
      // Recorded so a spec can prove an unset filter is ABSENT rather than
      // sent as an empty value, which real PayPal answers 400 to.
      keys: [...query.keys()],
    });
    return json(res, 200, transactionsPage());
  }
  if (req.method === "GET" && url === "/v1/reporting/balances") {
    return json(res, 200, balancesPage());
  }
  if (req.method === "GET" && url === "/v1/billing/plans") {
    return json(res, 200, plansPage());
  }
  // The catalog products this fake has been asked to create — empty on boot,
  // so the first apply of a run has a product to create. Page-shaped because
  // fetchPayPalProducts reads pages until total_pages (#238).
  if (req.method === "GET" && url === "/v1/catalogs/products") {
    return json(res, 200, {
      total_pages: 1,
      products: [...catalogProducts.values()],
    });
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
    if (!query.get("start_time")) {
      holdNextPage = false;
      releaseParkedPages();
    }
    const answer = () => json(res, 200, webhookEventsPage(query));
    if (holdNextPage && query.get("move_to") === "next") {
      const page = { answer, timer: null };
      page.timer = setTimeout(() => {
        holdNextPage = false;
        releaseParkedPages();
      }, HOLD_CAP_MS);
      parkedPages.push(page);
      return;
    }
    return answer();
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
      subscriptionById(decodeURIComponent(url.split("/")[4])),
    );
  }
  // A plan this fake created, fetched back by id. Deliberately NOT added to
  // the canned list above: that list is what the sandbox sync spec counts, and
  // "fetchable but unlisted" is a real PayPal shape rather than a dodge — the
  // list truncates at MAX_PAGES, which is exactly why a sandbox apply
  // re-checks a lockfile-recorded id with a direct GET before concluding
  // "create" (lib/catalog/apply.ts reconcileLockedPlans, #238).
  if (req.method === "GET" && /^\/v1\/billing\/plans\/[^/]+$/.test(url)) {
    const plan = catalogPlans.get(decodeURIComponent(url.split("/")[4]));
    if (!plan) {
      return json(res, 404, {
        name: "RESOURCE_NOT_FOUND",
        message: "Specified resource ID does not exist.",
      });
    }
    return json(res, 200, plan);
  }

  void readBody(req).then((raw) => {
    if (req.method === "POST" && url === "/_mode") {
      const next = JSON.parse(raw || "{}");
      mode = String(next.mode ?? "SUCCESS");
      refusedClientId =
        typeof next.refuseClientId === "string" ? next.refuseClientId : null;
      if (next.reset) verifications.length = 0;
      return json(res, 200, { mode, refusedClientId });
    }

    // Start a fresh Transaction Search recording, so a spec reads only its
    // own queries (#49).
    if (req.method === "POST" && url === "/_searches") {
      searches = [];
      return json(res, 200, { searches: 0 });
    }

    // Hand out the scopeless token until it is terminated, or stop (#1024).
    // Each call starts a fresh terminate recording.
    if (req.method === "POST" && url === "/_stale-token") {
      staleToken = JSON.parse(raw || "{}").stale === true;
      terminations = [];
      return json(res, 200, { stale: staleToken });
    }

    // POST /v1/oauth2/token/terminate (#1024): ending the scopeless token
    // is what lets the next exchange carry the scope the app now has.
    if (req.method === "POST" && url === "/v1/oauth2/token/terminate") {
      terminations.push({
        authorization: String(req.headers.authorization ?? "").split(" ")[0],
        body: raw,
      });
      if (new URLSearchParams(raw).get("token") === UNSCOPED_TOKEN) {
        staleToken = false;
      }
      res.writeHead(200);
      return res.end();
    }

    // Which orders Transaction Search now reports, replacing the previous
    // list — an empty array puts the fake back to its canned pair. Each entry
    // is `{ id, value, currency, transactionId }`; only `id` is required,
    // because the order id is the only part a spec has to know (#331).
    if (req.method === "POST" && url === "/_reported-orders") {
      const next = JSON.parse(raw || "{}");
      const orders = Array.isArray(next.orders) ? next.orders : [];
      reportedOrders = orders.map((order) => ({
        id: String(order.id),
        value: String(order.value ?? "42.00"),
        currency: String(order.currency ?? "USD"),
        transactionId: String(order.transactionId ?? `FAKE-TXN-${order.id}`),
      }));
      return json(res, 200, { reportedOrders: reportedOrders.length });
    }

    // PATCH /v1/notifications/webhooks/{id} — answers a `replace` of /url or
    // /event_types with the updated webhook (#49). Refusing every other op is
    // this double's own simplification, not sandbox's answer: sandbox applies
    // `add` too and refuses each mistake its own way (#692). The page only
    // ever sends `replace`, so the shortcut never reaches a test.
    if (
      req.method === "PATCH" &&
      /^\/v1\/notifications\/webhooks\/[^/]+$/.test(url)
    ) {
      const id = decodeURIComponent(url.split("/")[4]);
      let patch = [];
      try {
        patch = JSON.parse(raw || "[]");
      } catch {
        // recorded as-is below
      }
      webhookPatches.push({ id, patch, raw });
      if (!Array.isArray(patch) || patch.some((op) => op?.op !== "replace")) {
        return json(res, 400, {
          name: "INVALID_REQUEST",
          message:
            "Request is not well-formed, syntactically incorrect, or violates schema.",
          details: [{ issue: "INVALID_PATCH_OPERATION", field: "op" }],
        });
      }
      for (const op of patch) {
        if (op.path === "/event_types" && Array.isArray(op.value)) {
          webhookEvents = op.value.map((entry) => String(entry?.name ?? ""));
        }
      }
      return json(res, 200, {
        id,
        url: "https://fake-app.example.com/api/webhooks/paypal",
        event_types: webhookEvents.map((name) => ({ name })),
        create_time: new Date().toISOString(),
      });
    }

    if (req.method === "POST" && url === "/_events") {
      const next = JSON.parse(raw || "{}");
      pollEvents = Array.isArray(next.events) ? next.events : [];
      pollFailure = next.failWith ?? null;
      // Each queue-up starts a fresh recording, so a spec reads only its own
      // requests, and answers anything the previous queue still had parked.
      pollRequests = [];
      holdNextPage = next.holdNextPage === true;
      releaseParkedPages();
      return json(res, 200, { events: pollEvents.length });
    }

    if (req.method === "POST" && url === "/v1/oauth2/token") {
      // Counted before the mode is consulted: a refused exchange is still a
      // request that left PayPal Emulator, which is the thing being measured.
      tokenRequests += 1;
      const authorization = String(req.headers.authorization ?? "");
      const encoded = authorization.startsWith("Basic ")
        ? authorization.slice("Basic ".length)
        : "";
      const clientId = Buffer.from(encoded, "base64")
        .toString("utf8")
        .split(":", 1)[0];
      const refusedClient =
        refusedClientId !== null && clientId === refusedClientId;
      if (mode === "TOKEN_ERROR") {
        return json(res, 500, { error: "server_error" });
      }
      if (mode === "BAD_CREDENTIALS" || refusedClient) {
        return json(res, 401, {
          error: "invalid_client",
          error_description: "Client Authentication failed",
        });
      }
      // Short-lived on purpose: PayPal Emulator caches tokens per API base, and a long
      // TTL would let one spec's token outlive the mode it was minted under.
      // `scope` and `app_id` are what the token inspector reads, and real
      // PayPal sends both on every exchange.
      return json(res, 200, {
        access_token: staleToken ? UNSCOPED_TOKEN : "FAKE-TOKEN",
        token_type: "Bearer",
        app_id: "APP-FAKE80W287665Y",
        expires_in: 60,
        scope: staleToken
          ? "https://uri.paypal.com/services/payments/payment"
          : "https://uri.paypal.com/services/reporting/search/read " +
            "https://uri.paypal.com/services/payments/payment",
      });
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
        // The request BYTES, so a spec can prove PayPal Emulator spliced the delivery
        // it received in verbatim rather than re-serialising it.
        raw,
        mode,
      });

      if (mode === "ERROR") return json(res, 500, { name: "INTERNAL" });
      if (mode === "GARBAGE") return json(res, 200, { unexpected: true });
      // What real PayPal answers when the verification request itself is
      // invalid — junk cert_url, malformed fields. A verdict on the QUESTION,
      // not the signature: PayPal Emulator must settle these, never hold them.
      if (mode === "INVALID") {
        return json(res, 400, {
          name: "VALIDATION_ERROR",
          message: "Invalid data provided",
          debug_id: "fake-debug-id",
        });
      }
      // A PayPal that accepts the request and then says nothing — the case
      // that used to cost PayPal Emulator 15s × 3 attempts plus backoff, i.e. far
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

    // ── Catalog apply (#238) ───────────────────────────────────────────────
    //
    // What a sandbox `catalog apply` calls to get from an empty environment to
    // a reconciled one: create the product, then the plans that reference it.
    // Not a catalog emulator — that is lib/emulator's job, and the catalog
    // round trip is already proven against it offline (e2e/catalog.spec.ts).
    // What this pair buys is the one thing offline cannot show: a plan id
    // chosen at the OTHER end, which is the whole reason a lockfile exists.

    if (req.method === "POST" && url === "/v1/catalogs/products") {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        // Unparseable: no id to honour, so one is minted below.
      }
      // PayPal honours a caller-supplied product id — lib/catalog/ids.ts
      // derives one from the catalog key precisely because it does — and
      // mints a PROD- one when the caller sends none.
      const id = String(body.id ?? `PROD-FAKE-${++seq}`);
      const product = { ...body, id, create_time: new Date().toISOString() };
      catalogProducts.set(id, product);
      return json(res, 201, product);
    }

    if (req.method === "POST" && url === "/v1/billing/plans") {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        // Unparseable: the id below is this end's to choose either way.
      }
      // PayPal ASSIGNS the plan id and ignores any the caller sends, so this
      // does too. That refusal is what makes the lockfile load-bearing: the
      // id exists only here until apply records it (#238).
      const id = `P-FAKE-APPLIED-${++seq}`;
      // The request echoed back, so the plan fetched by that id compares equal
      // to the catalog that created it and a second apply has nothing to do.
      const plan = { ...body, id, create_time: new Date().toISOString() };
      catalogPlans.set(id, plan);
      return json(res, 201, plan);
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

    // Anything else PayPal Emulator might call while these specs run.
    return json(res, 404, { name: "RESOURCE_NOT_FOUND" });
  });
}).listen(PORT, "127.0.0.1");
