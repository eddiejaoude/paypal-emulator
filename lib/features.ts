/**
 * One list of what PayPal Emulator does, read by both surfaces that enumerate it.
 *
 * The landing page renders the entries carrying `landing` (in `landing.order`)
 * as its feature grid; `/docs/features` renders every entry, grouped by
 * `area`. That is the whole point of the shared list: the homepage's curated
 * selection is a *subset* of the matrix rather than a second hand-maintained
 * copy of it, so a feature can never be advertised on one surface and missing
 * from the other. Add a row here and it appears in the matrix by
 * construction; give that row a `landing` and it also earns a card.
 *
 * Rules for a new row:
 *   • `summary` states what ships today, in one sentence, with no marketing —
 *     the matrix is a reference, and a claim here is a claim we must defend.
 *   • `href` points at a route that exists: an in-app docs page where one
 *     covers the feature, otherwise the dashboard page that hosts it.
 *   • `landing.desc` is where the voice goes.
 */

/** Matrix sections, in the order the matrix renders them. */
export const FEATURE_AREAS = [
  "The offline emulator",
  "Subscriptions & billing",
  "Webhooks",
  "Your integration, observed",
  "Tooling & automation",
  "Environments & operations",
] as const;

export type FeatureArea = (typeof FEATURE_AREAS)[number];

/** Presentation metadata for the features that also appear on the homepage. */
export type LandingHighlight = {
  /** Card headline — the matrix keeps the reference `title`. */
  title: string;
  desc: string;
  /**
   * Position in the landing grid. The homepage tells a story, so its order is
   * not this list's reference order and has to be stated.
   */
  order: number;
  /** Card target, for a card that stands for more than its own row (`/docs`). */
  href?: string;
};

export type Feature = {
  /** Reference name — the matrix row heading. */
  title: string;
  /** What it does today, factually, in one sentence. */
  summary: string;
  /** Docs page covering it, or the dashboard page that hosts it. */
  href: string;
  area: FeatureArea;
  landing?: LandingHighlight;
};

export const FEATURES: Feature[] = [
  // ─── The offline emulator ──────────────────────────────────────────────────
  {
    title: "Orders v2 lifecycle",
    summary:
      "Create, approve, capture, and refund orders against a stateful emulator that enforces production's guards: capturing an unapproved order returns the same 422 ORDER_NOT_APPROVED PayPal sends.",
    href: "/docs/emulator",
    area: "The offline emulator",
    landing: {
      order: 1,
      title: "Stateful PayPal emulator",
      desc: "Orders v2 end-to-end (create, buyer approve, capture, refund) with production's real guards: capture an unapproved order and get the same 422 PayPal sends.",
    },
  },
  {
    title: "Authorize → capture → void",
    summary:
      "Orders created with intent AUTHORIZE follow the two-step flow, including void and the real error shapes for capturing a voided or already-captured authorization.",
    href: "/docs/emulator",
    area: "The offline emulator",
  },
  {
    title: "Partial refunds",
    summary:
      "Refund a capture in installments; the emulator tracks the running refunded total and refuses to over-refund with PayPal's own 422.",
    href: "/docs/emulator",
    area: "The offline emulator",
  },
  {
    title: "Buyer approval page",
    summary:
      "An order's approve link opens a mini checkout where the buyer can approve or cancel, redirecting to your return_url or cancel_url, so your onCancel path is testable offline.",
    href: "/docs/emulator",
    area: "The offline emulator",
  },
  {
    title: "v6 web SDK shim",
    summary:
      "Swap one script tag and PayPal's v6 web SDK button runs offline: PayPal one-time payments, subscriptions and saving PayPal open PayPal Emulator's checkout page as the popup and call your onApprove or onCancel, while every other payment method reports ineligible.",
    href: "/docs/examples/paypal-v6-sample",
    area: "The offline emulator",
  },
  {
    title: "OAuth token exchange",
    summary:
      "POST /v1/oauth2/token mints the bearer token every other emulator route requires, so your SDK's credential plumbing runs offline instead of first failing on sandbox.",
    href: "/docs/emulator",
    area: "The offline emulator",
  },
  {
    title: "Log in with PayPal (mock provider)",
    summary:
      "A local consent page at /connect, the authorization_code exchange and both Identity v1 user-info paths sign a synthetic identity into your app through any OAuth 2.0 library, offline, with state and PKCE optional per request.",
    href: "/docs/log-in-with-paypal",
    area: "The offline emulator",
  },
  {
    title: "Idempotent POSTs",
    summary:
      "A repeated POST or PATCH carrying the same PayPal-Request-Id is not run again: the reply is the resource as it stands now rather than a second one, flagged with x-paypal-emulator-idempotent-replay.",
    href: "/docs/emulator",
    area: "The offline emulator",
    landing: {
      order: 9,
      title: "Idempotency, disputes & more",
      desc: "PayPal-Request-Id honored like production, the authorize, capture and void flow, a disputes surface, and a dashboard over all of it, synced into local SQLite.",
      href: "/docs",
    },
  },
  {
    title: "Compatibility evidence matrix",
    summary:
      "One row per operation the emulator serves, with what validates the request, which differences from PayPal are deliberate, which contract scenario exercises it, and the last credentialed sandbox comparison; missing evidence reads not verified rather than as a blank.",
    href: "/docs/compatibility",
    area: "The offline emulator",
  },
  {
    title: "Failure simulation",
    summary:
      "Magic amounts make the unhappy path deterministic: an amount ending .19 declines, .29 rate-limits, .79 disputes itself, and others produce 5xx, slow responses, and pending settlement.",
    href: "/docs/failure-simulation",
    area: "The offline emulator",
    landing: {
      order: 2,
      title: "Failure simulation",
      desc: "Magic amounts make the unhappy path deterministic: end an amount in .19 for a decline, .29 for a rate limit, .79 for a dispute. Rehearse recovery before production finds it.",
    },
  },
  {
    title: "eCheck-style pending captures",
    summary:
      "A capture can land PENDING and later settle or bounce, so your handler sees the delayed-settlement path production produces days after checkout.",
    href: "/docs/failure-simulation",
    area: "The offline emulator",
  },
  {
    title: "Chaos settings and PayPal-Mock-Response",
    summary:
      "Chaos in Settings adds latency, 500s, and 429s with Retry-After across the emulator, which also honors PayPal's own PayPal-Mock-Response header where PayPal documents it.",
    href: "/docs/failure-simulation",
    area: "The offline emulator",
  },
  {
    title: "Disputes",
    summary:
      "The whole Customer Disputes v1 response surface: list with its filters and paging, evidence (multipart), messages, offers and their acceptance, escalation from INQUIRY to CHARGEBACK, accept-claim and the sandbox-only adjudicate, each transition firing CUSTOMER.DISPUTE.UPDATED with the documented resource.",
    href: "/docs/disputes",
    area: "The offline emulator",
  },
  {
    title: "Shipment tracking and seller protection",
    summary:
      "POST /v2/checkout/orders/{id}/track adds a tracker to a capture, idempotent on capture id + tracking number, and moves a PayPal wallet capture's seller_protection from PARTIALLY_ELIGIBLE to ELIGIBLE: the proof of shipment an Item Not Received claim needs. A card capture stays NOT_ELIGIBLE, as sandbox answers it.",
    href: "/docs/disputes",
    area: "The offline emulator",
  },
  {
    title: "Invoicing v2",
    summary:
      "Draft, update, send, part-pay, pay and cancel invoices against the emulator, with the next invoice number minted for you and INVOICING.INVOICE.CREATED / UPDATED / PAID / CANCELLED fired as production fires them.",
    href: "/docs/invoicing",
    area: "The offline emulator",
  },
  {
    title: "Payouts v1",
    summary:
      "Create a payout batch and walk it through PENDING → PROCESSING → SUCCESS or DENIED, with per-item SUCCESS, FAILED, BLOCKED and UNCLAIMED outcomes selected by magic amounts and every PAYMENT.PAYOUTSBATCH.* / PAYMENT.PAYOUTS-ITEM.* event fired.",
    href: "/docs/payouts",
    area: "The offline emulator",
  },
  {
    title: "Vault (Payment Method Tokens v3)",
    summary:
      "Setup tokens, payment tokens and a customer's whole vault, with PayPal's own two-step consent enforced (exchanging an unapproved setup token is the documented 422 INVALID_SETUP_TOKEN), plus store_in_vault on an order's capture and VAULT.PAYMENT-TOKEN.CREATED / DELETED.",
    href: "/docs/vault",
    area: "The offline emulator",
  },
  {
    title: "Card payments and 3D Secure",
    summary:
      "payment_source.card is charged inside the create call like production's single-step flow; PayPal's 3D Secure test cards park the order in PAYER_ACTION_REQUIRED with a payer-action link and report authentication_result once the buyer authenticates, and its rejection triggers decline the capture with the documented processor_response code.",
    href: "/docs/vault",
    area: "The offline emulator",
  },
  {
    title: "Seeded sample dataset",
    summary:
      "First run fills every page with a coherent dataset built to demonstrate each feature (magic-amount orders, a suspended subscriber, all three dispute outcomes), resettable from Settings.",
    href: "/docs",
    area: "The offline emulator",
  },

  // ─── Subscriptions & billing ───────────────────────────────────────────────
  {
    title: "Subscriptions v1 lifecycle",
    summary:
      "Create returns APPROVAL_PENDING with an approve link, and suspend / activate / cancel answer 204 behind production's guards, each firing the matching BILLING.SUBSCRIPTION.* webhook.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Every documented subscription status",
    summary:
      "APPROVAL_PENDING, APPROVED, ACTIVE, SUSPENDED, CANCELLED and EXPIRED all parse, store and display, each row offering only the actions its status allows; a status PayPal adds later shows as UNKNOWN instead of masquerading as one of the six.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Subscription time-travel",
    summary:
      "Renew now, renew three cycles, fail a payment, end a trial, start a future-dated subscription, or run its term out: the lifecycle events production only produces on calendar time.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
    landing: {
      order: 3,
      title: "Subscription time-travel",
      desc: "Renew now, renew ×3, fail a payment, end a trial, change plans: the lifecycle events production only produces on real calendar time, in one click.",
    },
  },
  {
    title: "Plan changes",
    summary:
      "Revise a subscription onto another plan and approve the revision to get BILLING.SUBSCRIPTION.UPDATED, the same way production reports an upgrade.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Dunning: outstanding balance and capture",
    summary:
      "A failed cycle leaves an outstanding balance on the subscription, and POST /v1/billing/subscriptions/{id}/capture collects it (fully or partially), answering 202 and delivering the money as PAYMENT.SALE.COMPLETED, with PayPal's own refusals for nothing owed, the wrong currency, or too much.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Subscription transactions, with fees",
    summary:
      "GET /v1/billing/subscriptions/{id}/transactions lists every recorded renewal with its amount_with_breakdown (gross, PayPal's fee and the net that landed) and reports a refunded cycle as REFUNDED; start_time and end_time are required, exactly like production.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Refunded and reversed renewals",
    summary:
      "PAYMENT.SALE.REFUNDED and PAYMENT.SALE.REVERSED fire from the subscriber row, each carrying the v1 refund of the sale whose only id is sale_id, so a handler must resolve the sale, as production forces it to.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Trial cycles",
    summary:
      "Plans with a no-payment trial activate without a sale, and End trial converts them onto the paid cycle so the first real charge is testable.",
    href: "/docs/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Plans & subscriber list",
    summary:
      "Every billing plan with its subscribers and per-subscriber lifecycle actions; subscribers accumulate from BILLING.SUBSCRIPTION.* deliveries, since PayPal has no list-subscribers API.",
    href: "/dashboard/subscriptions",
    area: "Subscriptions & billing",
  },
  {
    title: "Catalog-as-code",
    summary:
      "Products and plans declared in a TypeScript file, then diffed and applied like a migration: offline or against your real sandbox.",
    href: "/docs/catalog",
    area: "Subscriptions & billing",
    landing: {
      order: 8,
      title: "Catalog-as-code",
      desc: "Products and plans defined in a TypeScript file, then diffed and applied like a migration: offline or against the real sandbox.",
    },
  },

  // ─── Webhooks ──────────────────────────────────────────────────────────────
  {
    title: "Cloudflare tunnel",
    summary:
      "One click starts a Cloudflare Quick Tunnel and registers it with your PayPal app as a webhook endpoint; it respawns with backoff after a crash and re-registers the fresh URL.",
    href: "/docs/webhooks",
    area: "Webhooks",
    landing: {
      order: 4,
      title: "Webhooks without a deploy",
      desc: "A Cloudflare tunnel auto-registers with PayPal, or poll mode pulls events behind any firewall. Verified deliveries reach your handler, forged ones never do, and an event PayPal Emulator couldn't check is held for redelivery rather than lost.",
    },
  },
  {
    title: "Poll mode",
    summary:
      "With no tunnel and no inbound connectivity, PayPal Emulator asks PayPal's webhook-events API for new events on an interval and forwards them identically, deduped durably by event id.",
    href: "/docs/webhooks",
    area: "Webhooks",
  },
  {
    title: "Fail-closed forwarding",
    summary:
      "A delivery whose signature verification fails is stored with its reason and never forwarded; one PayPal Emulator could not check at all is held and answered 503, so PayPal redelivers instead of treating it as handled.",
    href: "/docs/webhooks",
    area: "Webhooks",
  },
  {
    title: "Real signature verification",
    summary:
      "Every emulator delivery is signed the way PayPal signs, SHA256withRSA with a per-install certificate, so PayPal's official Node verification snippet verifies it unchanged, and the emulator's verify endpoint recomputes the signature rather than answering SUCCESS blindly: a tampered payload gets FAILURE. Poll-mode forwards and replayed samples, which PayPal never signed, carry PayPal Emulator's documented HMAC and verify the same way.",
    href: "/docs/webhooks",
    area: "Webhooks",
    landing: {
      order: 5,
      title: "Real signature verification",
      desc: "Emulator deliveries are signed the way PayPal signs (SHA256withRSA, per-install certificate), so PayPal's own Node snippet verifies them, and the verify endpoint recomputes the signature: tamper with a payload and get FAILURE.",
    },
  },
  {
    title: "Forwarding to your handler",
    summary:
      "PAYPAL_EMULATOR_FORWARD_URL receives verified deliveries in every mode, so your handler is exercised with no deploy and no ngrok configuration.",
    href: "/docs/webhooks",
    area: "Webhooks",
  },
  {
    title: "Handler coverage report",
    summary:
      "Per-event-type verdicts built from your handler's actual responses, so the event types it has never accepted are visible before production sends one.",
    href: "/docs/webhooks",
    area: "Webhooks",
  },
  {
    title: "Event feed & payload inspector",
    summary:
      "Every delivery with its received, verified, forwarded, and processed states tracked independently, plus the full payload it carried.",
    href: "/dashboard/webhooks",
    area: "Webhooks",
  },
  {
    title: "Payload tools",
    summary:
      "Turn any event payload into TypeScript types, or download it as a JSON fixture for your own test suite.",
    href: "/dashboard/webhooks",
    area: "Webhooks",
  },
  {
    title: "Fixture library export",
    summary:
      "One click saves a zip of every tracked event type as a signed fixture (envelope and delivery headers) plus a generated fixtures/index.ts and a README for your handler tests.",
    href: "/docs/webhooks",
    area: "Webhooks",
  },
  {
    title: "Event resend",
    summary:
      "Replay a stored event to the endpoints registered with your PayPal app, to re-run a delivery your handler mishandled.",
    href: "/dashboard/webhooks",
    area: "Webhooks",
  },
  {
    title: "Endpoint management",
    summary:
      "Create, inspect, and delete the webhook endpoints registered with your PayPal app without leaving PayPal Emulator, and edit which events one is subscribed to in place, which keeps the webhook id every stored delivery refers to.",
    href: "/dashboard/webhooks",
    area: "Webhooks",
  },
  {
    title: "Scripted scenarios",
    summary:
      "One click generates a coherent multi-step history (a subscriber's first quarter, a chargeback, a decline-retry gauntlet) with correctly ordered webhooks fired at your handler.",
    href: "/docs/scenarios",
    area: "Webhooks",
    landing: {
      order: 7,
      title: "Scripted scenarios",
      desc: "One click generates a coherent story (a subscriber's first quarter, a chargeback, a decline-retry gauntlet) with correctly ordered webhooks fired at your handler.",
    },
  },

  // ─── Your integration, observed ────────────────────────────────────────────
  {
    title: "Overview dashboard",
    summary:
      "Revenue, refunds, fees, and counts for the current environment, aggregated per currency from the local database.",
    href: "/dashboard",
    area: "Your integration, observed",
  },
  {
    title: "Payments with timeline",
    summary:
      "Orders and reporting transactions in one list, expandable to their event timeline, offering capture, refund, authorize, and void only where the object actually supports them.",
    href: "/dashboard/payments",
    area: "Your integration, observed",
  },
  {
    title: "Orders and transactions kept distinct",
    summary:
      "An Orders v2 order and a Transaction Search record are different objects with different keys and are stored as such, so nothing is displayed that PayPal never sent.",
    href: "/docs/modes",
    area: "Your integration, observed",
  },
  {
    title: "Customer profiles",
    summary:
      "Customers derived from payments and subscriptions, since PayPal exposes no customer list API.",
    href: "/dashboard/customers",
    area: "Your integration, observed",
  },
  {
    title: "Recording API proxy",
    summary:
      "One base URL that forwards to the emulator offline and to real PayPal with credentials, recording method, path, status, latency, bodies, and PayPal's debug_id for every call.",
    href: "/docs/api-proxy",
    area: "Your integration, observed",
    landing: {
      order: 6,
      title: "Recording API proxy",
      desc: "One base URL that forwards to the emulator offline and to real PayPal with credentials, while logging every call: status, latency, bodies, debug_id.",
    },
  },
  {
    title: "Recorded journeys",
    summary:
      "One checkout your own application drove, recorded through the proxy and read back as six steps (listening, order created, buyer approved, capture, webhook verified, handler answered), where every settled step names the recorded call, delivery or resource state behind it and an unsettled one says which of four states it holds.",
    href: "/docs/journeys",
    area: "Your integration, observed",
  },
  {
    title: "Debugging session export",
    summary:
      "Any journey, or a single request, delivery or resource, exports as one redacted zip a teammate or PayPal support can open without PayPal Emulator: the trace, requests and responses, webhook headers and payloads, forwarding attempts, error explanations and your notes, each labeled by source, previewed file by file before it is saved, and never uploaded.",
    href: "/docs/journeys",
    area: "Your integration, observed",
  },
  {
    title: "Cassette record & replay",
    summary:
      "Record a sandbox session through the proxy to a file, then replay it offline byte-for-byte, with a JSON answer's API links on the proxy's own base: matched on method, path and normalized body, with credentials masked before the file is written and a strict mode that fails an unrecorded call instead of falling through.",
    href: "/docs/cassettes",
    area: "Your integration, observed",
  },
  {
    title: "API requests inspector",
    summary:
      "Every recorded call, with copy-as-curl replay and an inline explainer naming the cause and the fix for a failure. Credential-bearing values are masked before storage.",
    href: "/dashboard/requests",
    area: "Your integration, observed",
  },
  {
    title: "Edit and resend a recorded request",
    summary:
      "Replay opens a recorded call's method, path, headers, and body for editing and sends it back through the proxy, where the resend is recorded as its own row.",
    href: "/docs/api-proxy",
    area: "Your integration, observed",
  },
  {
    title: "HAR and Postman export",
    summary:
      "The recorded calls on screen export as a HAR 1.2 log, or as a Postman Collection v2.1 that runs once you supply your own token or client pair, with credentials masked in both.",
    href: "/docs/api-proxy",
    area: "Your integration, observed",
  },
  {
    title: "Global search",
    summary:
      "Cmd+K searches payments, webhook events, and subscribers from any page.",
    href: "/dashboard",
    area: "Your integration, observed",
  },
  {
    title: "Activity feed",
    summary:
      "Payments, webhook deliveries and subscribers in one newest-first feed: in the sidebar in miniature and in full on its own page, with an unseen count on that one nav row measured from when PayPal Emulator ingested each row, not from PayPal's own timestamps.",
    href: "/dashboard/activity",
    area: "Your integration, observed",
  },
  {
    title: "Table pagination",
    summary:
      "Payments, webhooks, and customers page server-side, so a long history stays usable.",
    href: "/dashboard/payments",
    area: "Your integration, observed",
  },

  // ─── Tooling & automation ──────────────────────────────────────────────────
  {
    title: "MCP server",
    summary:
      "An off-by-default Model Context Protocol endpoint at /api/mcp, turned on from the toolbar or with PAYPAL_EMULATOR_MCP=1, that lets an AI agent drive the same tools you drive (sync, set_mode, start_tunnel, order and subscription actions, and offline the buyer's approve and cancel steps) and read back what your integration did.",
    href: "/docs/mcp",
    area: "Tooling & automation",
  },
  {
    title: "Control API",
    summary:
      "HTTP routes for a test suite, for localhost and the hosts in PAYPAL_EMULATOR_TRUSTED_HOSTS: reset the current environment (after saving a backup copy, optionally leaving it empty), wait until PayPal Emulator is ready, read its wiring as JSON, fire a signed webhook at your handler, and list the webhook deliveries with what your handler answered, filtered by type, resource and time. The two POST routes refuse any non-loopback browser Origin. The reset is also the MCP tool reset_data, and the fire is fire_mock_webhook.",
    href: "/docs/control-api",
    area: "Tooling & automation",
  },
  {
    title: "Connect wizard",
    summary:
      "Copy-paste snippets for the official @paypal/paypal-server-sdk and for talking to the emulator, plus the two credential values that move you from the emulator to PayPal's sandbox with the same base URL.",
    href: "/dashboard/connect",
    area: "Tooling & automation",
  },
  {
    title: "Test Lab",
    summary:
      "Fire API calls by hand: create orders, create subscriptions, run scripted scenarios, and simulate webhook events seeded with your own resource data. It names its target (offline emulator or PayPal sandbox) before you press anything.",
    href: "/dashboard/sandbox",
    area: "Tooling & automation",
  },
  {
    title: "API Explorer",
    summary:
      "Author and send any request in PayPal's published API catalog from inside PayPal Emulator: the fields are built from the operation's own OpenAPI schema, the call leaves through the recording proxy at whichever API target you are on, and it lands in the request log redacted like every other call.",
    href: "/docs/api-explorer",
    area: "Tooling & automation",
  },
  {
    title: "Saved API workflows",
    summary:
      "Save a PayPal lifecycle as ordered requests, built from recorded calls or Explorer drafts, with {{variable}} values extracted from one answer for the next request, assertions on status, fields, response schema, latency and webhooks, a pause for buyer approval, and a retry from the first failure that resends each step's PayPal-Request-Id. Runs go through the recording proxy to the emulator or the sandbox, never live PayPal, and a run offline says which steps have only emulator evidence behind them. Each workflow's page shows the curl step that runs it in your own CI.",
    href: "/docs/workflows",
    area: "Tooling & automation",
  },
  {
    title: "Sandbox test scenarios",
    summary:
      "PayPal's test cards, rejection triggers, 3D Secure cases and PayPal-Mock-Response codes, offered only on the endpoints PayPal documents them for, with the answer to expect before you send. One action inserts the values into an API Explorer request, and the recorded request links back to the scenario.",
    href: "/dashboard/explorer",
    area: "Tooling & automation",
  },
  {
    title: "Request as SDK code",
    summary:
      "Any Explorer request or recorded call written as TypeScript for the official @paypal/paypal-server-sdk, with the client setup kept separate and the package version named; a request the SDK cannot send exactly says why and offers cURL instead.",
    href: "/docs/api-explorer",
    area: "Tooling & automation",
  },
  {
    title: "Test cards & sandbox accounts",
    summary:
      "The test card numbers and sandbox account reference you would otherwise keep in a browser tab.",
    href: "/dashboard/accounts",
    area: "Tooling & automation",
  },
  {
    title: "Keyboard shortcuts",
    summary:
      "Every dashboard page has a g-then-letter shortcut, the record tables carry a j/k row cursor with Enter and Esc, and ? shows the list. None of it fires while you type.",
    href: "/docs/keyboard",
    area: "Tooling & automation",
  },
  {
    title: "Command palette actions",
    summary:
      "Cmd+K also runs PayPal Emulator: the relay, sync, mode, order, event, journey, and catalog verbs, each through the Server Action its MCP tool calls, and only where the mode allows.",
    href: "/docs/command-palette",
    area: "Tooling & automation",
  },
  {
    title: "Built-in docs",
    summary:
      "MDX documentation shipped with PayPal Emulator and served locally, covering the emulator's API surface, the webhook contract, and every feature on this page.",
    href: "/docs",
    area: "Tooling & automation",
  },

  // ─── Environments & operations ─────────────────────────────────────────────
  {
    title: "Environment switching",
    summary:
      "Offline and sandbox are one toggle apart; your integration code and its base URL do not change, and the badge, sync chip, and banners always agree on which mode you are in.",
    href: "/docs/modes",
    area: "Environments & operations",
  },
  {
    title: "A local database per environment",
    summary:
      "Each mode keeps its own SQLite file in the data directory, so switching modes switches files instead of destroying data. The database is local in every mode, with no external database and no cloud sync.",
    href: "/docs/modes",
    area: "Environments & operations",
  },
  {
    title: "Sync from PayPal",
    summary:
      "One click pulls transactions (Transaction Search, up to 31 days), billing plans, and webhook endpoints into the current environment's database.",
    href: "/docs/modes",
    area: "Environments & operations",
  },
  {
    title: "Payments before PayPal reports them",
    summary:
      "An order your app captures or authorizes through the recording proxy is on the Payments page straight away, marked as one PayPal Emulator observed. A create is listed too when your app asked PayPal for the full representation, because the minimal create answer carries no amount and PayPal Emulator will not invent a currency. PayPal's reporting API can take three hours to publish the payment, and until it does the row is listed but not counted in the Overview figures. The reporting row replaces it when it arrives.",
    href: "/docs/modes",
    area: "Environments & operations",
  },
  {
    title: "Phones, simulators, containers and CI",
    summary:
      "Reach PayPal Emulator from the Android emulator, an iOS simulator, a device on your LAN, another container or a GitHub Actions job, through a loopback route or a host name you list in PAYPAL_EMULATOR_TRUSTED_HOSTS, which widens the Host check and nothing else.",
    href: "/docs/mobile",
    area: "Environments & operations",
  },
  {
    title: "Configuration reference",
    summary:
      "Every environment variable PayPal Emulator reads is a row on one page: what it does, its default, and whether it belongs in .env.local or the shell of the command that reads it. Startup names any PAYPAL_EMULATOR_* variable it does not read, so a misspelled one does not go unnoticed.",
    href: "/docs/configuration",
    area: "Environments & operations",
  },
  {
    title: "Sync history",
    summary:
      "Every sync run recorded with what it fetched and the error text if it failed.",
    href: "/dashboard/logs",
    area: "Environments & operations",
  },
  {
    title: "Integration health checks",
    summary:
      "Honest per-mode checks: offline asks whether the emulator answers; sandbox checks that your credentials exchange for a token and that the critical webhook events are subscribed.",
    href: "/dashboard/health",
    area: "Environments & operations",
  },
  {
    title: "Reset all data",
    summary:
      "Settings clears the database for the mode you are currently in, leaving the other environments untouched.",
    href: "/dashboard/settings?tab=maintenance",
    area: "Environments & operations",
  },
  {
    title: "Redacted diagnostic bundle",
    summary:
      "Export an allow-listed JSON snapshot of PayPal Emulator's version, config presence flags, recent syncs, health checks, API request metadata, and webhook delivery outcomes, previewed in full before it is saved, and never uploaded.",
    href: "/dashboard/settings?tab=maintenance",
    area: "Environments & operations",
  },
  {
    title: "Sandbox profiles & token inspector",
    summary:
      "Sandbox credentials live in the dashboard, not in a file the process has to restart to read: add a sandbox and PayPal's own token exchange proves the pair before it is stored, then switch between several sandbox apps from the header. Settings lists what the last exchanges granted (app_id, scopes and a running expiry countdown, never the token) and explains a failure.",
    href: "/dashboard/settings?tab=sandbox",
    area: "Environments & operations",
  },
  {
    title: "Account balances",
    summary:
      "The Overview shows GET /v1/reporting/balances per currency, with the available and withheld figures PayPal reported; offline the emulator answers from the payments PayPal Emulator holds.",
    href: "/dashboard",
    area: "Environments & operations",
  },
  {
    title: "Transaction Search filters",
    summary:
      "Narrow what a sync fetches by PayPal's own transaction status, type and currency parameters, saved as settings and sent on the next sync.",
    href: "/dashboard/payments",
    area: "Environments & operations",
  },
];

/** A landing-grid card: what the homepage's feature section renders. */
export type LandingCard = { title: string; desc: string; href: string };

/**
 * The homepage's curated grid, in narrative order — derived from `FEATURES`,
 * so a card can only ever describe a feature the matrix also lists.
 */
export const LANDING_CARDS: LandingCard[] = FEATURES.filter(
  (f): f is Feature & { landing: LandingHighlight } => f.landing !== undefined,
)
  .sort((a, b) => a.landing.order - b.landing.order)
  .map((f) => ({
    title: f.landing.title,
    desc: f.landing.desc,
    href: f.landing.href ?? f.href,
  }));

/** Every feature grouped for the matrix, in `FEATURE_AREAS` order. */
export const FEATURES_BY_AREA: Array<{
  area: FeatureArea;
  features: Feature[];
}> = FEATURE_AREAS.map((area) => ({
  area,
  features: FEATURES.filter((f) => f.area === area),
}));
