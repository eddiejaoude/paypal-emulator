/**
 * Every identifier in PayPal Emulator's sample dataset, defined once.
 *
 * The sample data is one coherent story told by five modules and asserted on
 * by the test suites: `lib/mock.ts` holds the rows, `lib/sample-events.ts` the
 * webhook deliveries that explain them, `lib/sample-requests.ts` the recorded
 * API session that created one of them, `lib/emulator/seed.ts` the disputes
 * raised against them, and `lib/sample-freshness.ts` the markers that tell
 * sample rows apart from a developer's own. Those modules agree only if they
 * spell the same ids — a dispute must name a capture that exists, a webhook
 * must reference an order that is on the dashboard, and the buyer on a dispute
 * must be the buyer who owns the payment.
 *
 * Spelling them by hand in each module made that agreement invisible: nothing
 * said that `CAP-5V2N8Y` belonged to `ORD-5V2N8Y`, or that james.park had to
 * be the customer on both. Here the coupling is the code — the capture id
 * sits next to the order it captures, and the tests import the same constants
 * they assert on (`tests/unit/sample-ids.test.ts` fails the build if a literal
 * creeps back in).
 *
 * No imports, by design: the seeder, the client components, the Playwright
 * specs and the unit tests all read this file, so it must stay loadable
 * everywhere.
 */

/**
 * Sample orders (Orders v2), keyed by the story each row tells rather than by
 * its buyer alone — the first six exist so that every interactive state on
 * the Payments page is one click away from a fresh install.
 */
export const SAMPLE_ORDERS = {
  /** APPROVED, CAPTURE intent — the live Capture button. */
  readyToCapture: "ORD-APCAP1",
  /** APPROVED, AUTHORIZE intent — the live Authorize button. */
  readyToAuthorize: "ORD-APAUT1",
  /** AUTHORIZED — the live Capture + Void buttons. */
  authorized: "ORD-AUTHZ1",
  /** .19 magic amount: capture always declines. */
  magicDecline: "ORD-MAGIC1",
  /** .29 magic amount: the first capture rate-limits, the retry succeeds. */
  magicRetry: "ORD-MAGIC2",
  /** A non-USD row, so currency formatting is visible offline. */
  euro: "ORD-EU4021",
  /** The captured order the sample events, requests and disputes reference. */
  chenCaptured: "ORD-8F3K2P",
  obiPending: "ORD-2M9X7Q",
  sharmaCaptured: "ORD-6L4N1R",
  wrightVoided: "ORD-4P7H5T",
  kozlovCaptured: "ORD-9K8J3W",
  /** Refunded because the sample dispute below resolved in the buyer's favour. */
  parkRefunded: "ORD-5V2N8Y",
  hassanDeclined: "ORD-3R7T1X",
  /** Captured and kept: the dispute against it resolved for the seller. */
  bianchiCaptured: "ORD-1B4D6M",
  // sarah.chen's history: one-time buyer → repeat → declined → subscriber
  chenFirstPurchase: "ORD-7A1C4J",
  chenRepeatPurchase: "ORD-2R5P8M",
  chenDeclined: "ORD-6D3K9N",
  // elena.kozlov's history: a small purchase, then one that was refunded
  kozlovFirstPurchase: "ORD-4F7L2Q",
  kozlovRefunded: "ORD-8H5T3Y",
} as const;

/**
 * Sample captures. The emulator mints `CAP-<order suffix>` from the order it
 * captures (captureIdFor in lib/emulator/wire.ts), and the fixtures follow
 * that rule so a sample capture and an emulator capture are indistinguishable.
 */
export const SAMPLE_CAPTURES = {
  chenCaptured: "CAP-8F3K2P",
  obiDeclined: "CAP-2M9X7Q",
  parkRefunded: "CAP-5V2N8Y",
  bianchiCaptured: "CAP-1B4D6M",
} as const;

/** Sample authorizations, minted `AUTH-<order suffix>` by the same rule. */
export const SAMPLE_AUTHORIZATIONS = {
  authorized: "AUTH-AUTHZ1",
  wrightVoided: "AUTH-4P7H5T",
} as const;

/** The v1 sale a subscription renewal arrives as (PAYMENT.SALE.COMPLETED). */
export const SAMPLE_SALES = {
  chenRenewal: "SALE-BW452GLLEP1G",
} as const;

/**
 * Sample Transaction Search records — PayPal's own `transaction_id`, not an
 * order id, plus the order one of them references through
 * `paypal_reference_id`. Their PayPal Emulator row keys are DERIVED from these
 * (lib/payment-key.ts), never written by hand.
 */
export const SAMPLE_TRANSACTIONS = {
  completed: "7AB12345CD6789012",
  pending: "9CD98765EF4321098",
  /** The `ODR` reference the completed transaction reports. */
  referencedOrder: "5O190127TN364715T",
} as const;

/**
 * The catalog product every sample plan bills for. PayPal's plan create
 * refuses a body without a `product_id` and its list documents a `product_id`
 * filter, so a seeded set whose plans named no product answered that filter
 * with nothing on a fresh install (#390). One product for all six plans: the
 * sample story is one SaaS catalog, and the filter a subscriptions
 * integration writes first has to answer it offline.
 */
export const SAMPLE_PRODUCTS = {
  acmeSaas: "PROD-SAMPLE01",
} as const;

/** Sample billing plans. */
export const SAMPLE_PLANS = {
  proMonthlyTrial: "P-TRIAL14PRO",
  proMonthly: "P-7K23456789",
  starterMonthly: "P-3M89123456",
  enterpriseAnnual: "P-1X56789012",
  legacyBasic: "P-9Q34567890",
  /** Weekly billing, so renewal time-travel advances by exactly 7 days. */
  snackBoxWeekly: "P-9W11223344",
} as const;

/** Sample subscribers, one per subscription status the UI can show. */
export const SAMPLE_SUBSCRIBERS = {
  chen: "I-BW452GLLEP1G",
  obi: "I-KX8Y7MMAJL0W",
  acme: "I-JF391MRXHX93",
  sharma: "I-PA2G8N7KQ4RT",
  kozlov: "I-EK2JK7MNPX41",
} as const;

/** Sample webhook endpoint registrations. */
export const SAMPLE_WEBHOOK_ENDPOINTS = {
  app: "WH-2VB21910VR872723N",
  refunds: "WH-9XY44837DB152890P",
} as const;

/**
 * The id prefix every seeded delivery carries. It is also its
 * `PayPal-Transmission-Id`, which is what lets a replayed sample verify
 * against the emulator's own signing key (lib/emulator/signature.ts), and the
 * marker that tells a sample delivery apart from one PayPal Emulator really received.
 */
export const MOCK_EVENT_ID_PREFIX = "MOCK-RCV-";

/** Sample webhook deliveries, named for the event each one carries. */
export const SAMPLE_EVENTS = {
  captureCompleted: `${MOCK_EVENT_ID_PREFIX}001`,
  subscriptionActivated: `${MOCK_EVENT_ID_PREFIX}002`,
  captureDenied: `${MOCK_EVENT_ID_PREFIX}003`,
  saleCompleted: `${MOCK_EVENT_ID_PREFIX}004`,
  orderApproved: `${MOCK_EVENT_ID_PREFIX}005`,
  captureRefunded: `${MOCK_EVENT_ID_PREFIX}006`,
  subscriptionCancelled: `${MOCK_EVENT_ID_PREFIX}007`,
  subscriptionPaymentFailed: `${MOCK_EVENT_ID_PREFIX}008`,
  subscriptionSuspended: `${MOCK_EVENT_ID_PREFIX}009`,
  authorizationCreated: `${MOCK_EVENT_ID_PREFIX}010`,
  disputeCreated: `${MOCK_EVENT_ID_PREFIX}011`,
  disputeResolved: `${MOCK_EVENT_ID_PREFIX}012`,
  authorizationVoided: `${MOCK_EVENT_ID_PREFIX}013`,
} as const;

/**
 * The id prefix every seeded API-request row carries, so the first real sync
 * can sweep the samples while keeping requests the developer's own app made.
 */
export const MOCK_REQUEST_ID_PREFIX = "MOCK-REQ-";

/** The subscription the sample request session 404s on — deliberately absent. */
export const SAMPLE_STALE_SUBSCRIPTION_ID = "I-STALEID404";

/**
 * The PayPal-Request-Id the sample request session retries under. Two of its
 * rows carry it on purpose — the rate-limited create and the create that
 * succeeded — so the "which calls carried this request id" lookup has a real
 * pair to answer with offline (issue #283 item 14).
 */
export const SAMPLE_RETRY_REQUEST_ID = "demo-order-8f3k2p";

/**
 * The id prefix every seeded dispute carries. Disputes are offline-only, so
 * nothing else wears it today; the prefix keeps the sample-marker rule
 * (lib/sample-freshness.ts) uniform across tables.
 */
export const SAMPLE_DISPUTE_ID_PREFIX = "PP-D-SAMPLE-";

/** Sample disputes — one per resolution chip the Disputes page can show. */
export const SAMPLE_DISPUTES = {
  needsResponse: `${SAMPLE_DISPUTE_ID_PREFIX}01`,
  buyerWon: `${SAMPLE_DISPUTE_ID_PREFIX}02`,
  sellerWon: `${SAMPLE_DISPUTE_ID_PREFIX}03`,
} as const;

/**
 * The id prefix every seeded invoice carries. Same rule as the dispute
 * prefix: it is the marker that tells a sample row from an invoice the
 * developer's own integration created (lib/sample-freshness.ts).
 */
export const SAMPLE_INVOICE_ID_PREFIX = "INV2-SAMPLE-";

/** Sample invoices — one per status the Invoices page can show. */
export const SAMPLE_INVOICES = {
  /** DRAFT — never sent, so the live Send button has something to press. */
  draft: `${SAMPLE_INVOICE_ID_PREFIX}0001`,
  /** SENT — awaiting payment, so Record payment and Cancel are both live. */
  sent: `${SAMPLE_INVOICE_ID_PREFIX}0002`,
  /** PARTIALLY_PAID — a deposit landed and a balance remains. */
  partiallyPaid: `${SAMPLE_INVOICE_ID_PREFIX}0003`,
  /** PAID — settled in full. */
  paid: `${SAMPLE_INVOICE_ID_PREFIX}0004`,
  /** CANCELLED — sent and then withdrawn. */
  cancelled: `${SAMPLE_INVOICE_ID_PREFIX}0005`,
} as const;

/** The invoice NUMBERS the samples carry — separate from their ids. */
export const SAMPLE_INVOICE_NUMBERS = {
  draft: "INV-0001",
  sent: "INV-0002",
  partiallyPaid: "INV-0003",
  paid: "INV-0004",
  cancelled: "INV-0005",
} as const;

/** The id prefix every seeded payout batch and item carries. */
export const SAMPLE_PAYOUT_ID_PREFIX = "PAYOUT-SAMPLE-";

/** Sample payout batches — one per batch status the Payouts page can show. */
export const SAMPLE_PAYOUT_BATCHES = {
  /** PENDING — the live "Process batch" time-travel button. */
  pending: `${SAMPLE_PAYOUT_ID_PREFIX}01`,
  /** PROCESSING — the live "Complete batch" button. */
  processing: `${SAMPLE_PAYOUT_ID_PREFIX}02`,
  /** SUCCESS, with one succeeded item and one left UNCLAIMED to cancel. */
  success: `${SAMPLE_PAYOUT_ID_PREFIX}03`,
  /** DENIED — refused by PayPal's preliminary checks; nothing processed. */
  denied: `${SAMPLE_PAYOUT_ID_PREFIX}04`,
} as const;

/**
 * Sample payout items. Named for the state each one demonstrates; the ids
 * carry the batch's own suffix so an item is traceable to its batch by eye,
 * the same way `CAP-<order suffix>` is.
 */
export const SAMPLE_PAYOUT_ITEMS = {
  pendingFirst: `${SAMPLE_PAYOUT_ID_PREFIX}01-1`,
  processingFirst: `${SAMPLE_PAYOUT_ID_PREFIX}02-1`,
  succeeded: `${SAMPLE_PAYOUT_ID_PREFIX}03-1`,
  unclaimed: `${SAMPLE_PAYOUT_ID_PREFIX}03-2`,
  denied: `${SAMPLE_PAYOUT_ID_PREFIX}04-1`,
} as const;

/** The payment ids recorded against the sample invoices. */
export const SAMPLE_INVOICE_PAYMENTS = {
  deposit: "INVPAY-SAMPLE01",
  settled: "INVPAY-SAMPLE02",
} as const;

/** The SENDER's own batch ids — the 30-day duplicate key, not PayPal's id. */
export const SAMPLE_PAYOUT_SENDER_BATCH_IDS = {
  pending: "batch-sample-pending",
  processing: "batch-sample-processing",
  success: "batch-sample-success",
  denied: "batch-sample-denied",
} as const;

/** The sender's own item ids, which an accounting system reconciles on. */
export const SAMPLE_PAYOUT_SENDER_ITEM_IDS = {
  pendingFirst: "item-sample-pending-1",
  processingFirst: "item-sample-processing-1",
  succeeded: "item-sample-success-1",
  unclaimed: "item-sample-success-2",
  denied: "item-sample-denied-1",
} as const;

/** PayPal's transaction id on the one sample payout item that landed. */
export const SAMPLE_PAYOUT_TRANSACTIONS = {
  succeeded: "0FJ44851PS3538047",
} as const;

/**
 * The sample buyers. A dispute, a webhook and a payment that name the same
 * person have to spell the address identically — the Customers page groups on
 * it, so a typo would split one buyer into two.
 */
export const SAMPLE_EMAILS = {
  chen: "sarah.chen@email.com",
  obi: "marcus.obi@email.com",
  sharma: "priya.sharma@email.com",
  wright: "tom.wright@email.com",
  kozlov: "elena.kozlov@email.com",
  park: "james.park@email.com",
  hassan: "amira.hassan@email.com",
  bianchi: "luca.bianchi@email.com",
  acme: "acme-corp@enterprise.com",
  wu: "daniel.wu@email.com",
  noor: "fatima.noor@email.com",
  fischer: "lena.fischer@email.com",
  magicDecline: "magic.decline@email.com",
  magicRetry: "magic.retry@email.com",
  /** The buyer on the two reporting rows a sync would have produced. */
  syncedBuyer: "synced.buyer@email.com",
} as const;

/**
 * Display names, for the rows that carry one. Only the showcase rows do: a
 * synced order carries whatever name PayPal sent, and most sample rows are
 * shown by email alone, which is what the Payments table falls back to.
 */
export const SAMPLE_NAMES = {
  syncedBuyer: "Synced Buyer",
  wu: "Daniel Wu",
  noor: "Fatima Noor",
  acme: "Acme Corp",
  fischer: "Lena Fischer",
  magicDecline: "Magic: always declines",
  magicRetry: "Magic: 429 then success",
} as const;

/**
 * Plan names. A subscriber row stores the plan's name alongside its id (the
 * Subscriptions table shows it without a join), so the two spellings have to
 * agree.
 */
export const SAMPLE_PLAN_NAMES = {
  proMonthlyTrial: "Pro Monthly (14-day trial)",
  proMonthly: "Pro Monthly",
  starterMonthly: "Starter Monthly",
  enterpriseAnnual: "Enterprise Annual",
  legacyBasic: "Legacy Basic",
  snackBoxWeekly: "Snack Box Weekly",
} as const;
