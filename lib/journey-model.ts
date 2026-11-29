import type { ForwardAttempt } from "./webhook-store";
import type {
  DeliveryOrigin,
  EventVerification,
  ForwardBlockReason,
} from "./webhook-policy";
import type { PaymentStatus } from "@/types";
import {
  FORWARD_TARGET_HREF,
  SET_FORWARD_TARGET_ACTION,
} from "@/lib/mode-copy";
import {
  RESOURCE_KIND_LABELS,
  paymentIdsNamedBy,
  type ResourceKind,
  type ResourceRefSource,
} from "./request-correlation";
import type { CredentialKind } from "./setup-credentials";
import { webhookEventHref } from "./webhook-event-href";

/**
 * The journey model — recorded evidence projected into one story.
 *
 * Deliberately pure (no `server-only`, no env reads, no I/O) for the reason
 * lib/webhook-policy.ts is: the projection IS the product claim, so it has to
 * be unit-testable exhaustively, and the recording page, the saved journey and
 * the list must never disagree about what settled a step.
 *
 * The rule the whole file exists to keep (#356, #444): a step settles from an
 * explicit recorded value or it does not settle. Nothing here matches on an
 * amount, a timestamp, proximity, or the shape of an id. Every settled step
 * names the value that settled it and where that value was read, and a claim
 * with no record behind it is rendered as an absence rather than a guess.
 *
 * Four states carry an unsettled step, and they are not synonyms:
 *
 *   waiting        — the evidence is still due. A wait never ages into a
 *                    failure, because "it has been a while" is not evidence.
 *   failed         — the evidence arrived and says the step did not pass.
 *   not-configured — PayPal Emulator cannot observe this step until the developer
 *                    configures something (a forwarding target, today).
 *   not-expected   — nothing is due. A capture that PayPal refused mints no
 *                    capture webhook, so the webhook step is not waiting for
 *                    one.
 */

/* ------------------------------------------------------------------ */
/* Trace vocabulary                                                    */
/* ------------------------------------------------------------------ */

/**
 * The actor lanes. Four rather than six: "PayPal Emulator proxy" and "Webhook relay"
 * are both PayPal Emulator, and a hop through it is a badge on the line rather than a
 * lane of its own, which is what keeps one API call on one row (#356 review
 * item 8).
 */
export type LaneId = "customer" | "app" | "paypalEmulator" | "paypal";

export type Outcome = "success" | "error" | "missing";

export type Tone = "green" | "red" | "amber" | "blue" | "zinc";

/** The buyer-visible state at a point in the story. */
export type ExperienceState =
  "checkout" | "connecting" | "approval" | "processing" | "success" | "error";

/**
 * A state a call left behind. `voice: "api"` is PayPal's own value and stays
 * verbatim (`CREATED`); `voice: "PayPal Emulator"` is PayPal Emulator's word and follows the
 * house sentence case (`Not created`). `absent` marks the states that record
 * something did NOT happen, so absence has one look everywhere.
 */
export interface ResourceTouch {
  kind: string;
  from?: string;
  to: string;
  voice: "api" | "paypalEmulator";
  tone: Tone;
  absent?: boolean;
}

export interface JourneyEvent {
  id: string;
  /** Milliseconds from the start of the journey. */
  at: number;
  /**
   * What `at` marks, as the evidence panel labels it. Absent means when
   * PayPal Emulator recorded the event. An inspected call is placed when it
   * went out rather than when its answer was recorded (#1393), so it says
   * "Sent at" and its round trip reads forward from there (#1398).
   */
  atLabel?: "Sent at";
  /** Round trip for a call; omitted for a one-sided event. */
  durationMs?: number;
  from: LaneId;
  to: LaneId;
  /** Draws the "via PayPal Emulator" suffix instead of a PayPal Emulator lane hop. */
  viaPayPalEmulator?: boolean;
  title: string;
  /** Request line of a call. */
  request?: { method: string; path: string };
  /** Second line when there is no request: an amount, an event type. */
  detail?: string;
  /** Response status code, past the arrowhead at the destination lane. */
  status?: string;
  /** PayPal's name for the status, shown under the status when it failed. */
  statusLabel?: string;
  /** PayPal Emulator's own note about the hop: "Signature verified". */
  note?: string;
  outcome: Outcome;
  summary: string;
  evidenceLabel: string;
  requestEvidence: Record<string, unknown>;
  responseEvidence?: Record<string, unknown>;
  experience: ExperienceState;
  touches?: ResourceTouch[];
  /**
   * Set when another recorded call carried the same `PayPal-Request-Id`.
   *
   * That header is an idempotency key, so two calls sharing one are ONE
   * operation and its retry rather than two operations. #283 stored the
   * header for exactly this pair, and until now the journey carried it and
   * said nothing with it, which let a retry read as a second charge.
   */
  sharesRequestId?: { requestId: string; attempt: number; of: number };
}

export interface JourneyResource {
  kind: string;
  /** Absent when the resource was never created. */
  id?: string;
  /** Event this chip selects, so the footer is a way into the trace. */
  focusEvent: number;
}

/**
 * What a call that shares a `PayPal-Request-Id` with another recorded call
 * says about itself.
 *
 * That header is an idempotency key, so the pair is ONE operation and its
 * retry rather than two operations, and a trace that draws two rows and says
 * nothing lets a developer read a retried capture as a second charge. #283
 * stored the header for exactly this pair (#356).
 *
 * One sentence, three surfaces: the lane row's own band, the table
 * equivalent's detail cell, and the evidence drawer's field. The count is
 * words rather than a tint, because a fact carried by colour alone is not
 * carried at all.
 */
export function retryNote(
  shares: NonNullable<JourneyEvent["sharesRequestId"]>,
): string {
  return `Attempt ${shares.attempt} of ${shares.of} of one idempotent request`;
}

/* ------------------------------------------------------------------ */
/* Guide vocabulary                                                    */
/* ------------------------------------------------------------------ */

/** The sources a developer can choose when opening a recording session. */
export const JOURNEY_SOURCE_IDS = ["app", "example", "testlab"] as const;

/** One of those: the only sources a stored session row can carry. */
export type SelectableSourceId = (typeof JOURNEY_SOURCE_IDS)[number];

/**
 * `unknown` and `illustrative` are not selectable and never reach a session
 * row. `unknown` is recorded evidence whose source PayPal Emulator cannot identify.
 * `illustrative` is deterministic synthetic data shipped with PayPal Emulator.
 */
export type JourneySourceId = SelectableSourceId | "unknown" | "illustrative";

export function isJourneySourceId(value: string): value is SelectableSourceId {
  return (JOURNEY_SOURCE_IDS as readonly string[]).includes(value);
}

export type StepState =
  "waiting" | "completed" | "failed" | "not-configured" | "not-expected";

/** The states a step can hold before, or instead of, evidence arriving. */
export type PendingState = "waiting" | "not-configured" | "not-expected";

/**
 * How a settled or pending fact reads as a chip wherever a journey is
 * summarised. Six states rather than five: `waiting-later` is the one the
 * review asked for, a step PayPal Emulator is not yet listening for, so a stepper of
 * six cells does not show four identical blue clocks. The single home for the
 * type, because a Server Component cannot read it out of a "use client"
 * module and every surface that draws a chip needs it.
 */
export type ChipState =
  | "completed"
  | "failed"
  | "waiting"
  | "waiting-later"
  | "not-configured"
  | "not-expected";

export interface Source {
  id: JourneySourceId;
  label: string;
  /** How a saved journey says where it came from, without claiming coverage. */
  recordedFrom: string;
  /** False where there is no buyer, so no buyer screen may be drawn. */
  hasBuyerScreen: boolean;
  /** How the recording is labeled everywhere it appears. */
  badge: string;
  recommendation: string;
  /** What this source does and does not prove. Never implied. */
  coverage: string;
  coverageTone: Tone;
  description: string;
  traceCaption: string;
  /**
   * What the empty trace is waiting for, named for THIS source: "your
   * application" is false on a Test Lab or example-store recording, where the
   * source card two lines above has already said no request comes from the
   * developer's application (round 3 review).
   */
  firstRequest: string;
  /** The address a developer opens for this source, when it has one. */
  url?: string;
}

/** The bundled storefront address. The single home for it, so a client
   component can link the example store without importing server-only env. */
export const EXAMPLE_STORE_URL = "http://127.0.0.1:2998";

export const SOURCES: readonly [Source, ...Source[]] = [
  {
    id: "app",
    label: "My application",
    recordedFrom: "Recorded from your application",
    hasBuyerScreen: true,
    badge: "Your application",
    recommendation: "Recommended",
    coverage: "Proves your own checkout UI end to end.",
    coverageTone: "green",
    description:
      "PayPal Emulator watches its proxy while you check out in your own application, so the recording is your integration rather than a simulation of it.",
    traceCaption:
      "Recorded from your application through PayPal Emulator's proxy. Select a row to inspect its evidence.",
    firstRequest: "The first request your application sends",
  },
  {
    id: "example",
    url: EXAMPLE_STORE_URL,
    label: "Example store",
    recordedFrom: "Recorded from the example store",
    hasBuyerScreen: true,
    badge: "Example application",
    recommendation: "Fastest",
    coverage: "Proves PayPal Emulator and PayPal, not your UI.",
    coverageTone: "amber",
    description:
      "The bundled storefront at 127.0.0.1:2998 already points at PayPal Emulator's proxy. Its recordings are kept as examples and are never listed as your own history.",
    traceCaption:
      "Recorded from the bundled example store. It proves PayPal Emulator and PayPal, not your application UI.",
    firstRequest: "The first request the example store sends",
  },
  {
    id: "testlab",
    label: "Test Lab scenario",
    recordedFrom: "Recorded by Test Lab",
    hasBuyerScreen: false,
    badge: "Test Lab",
    recommendation: "PayPal Emulator-generated",
    coverage: "Does not exercise your application UI.",
    coverageTone: "amber",
    description:
      "PayPal Emulator makes the calls itself. Useful when you need activity to inspect, and honest about what it leaves untested: no request comes from your application.",
    traceCaption:
      "Test Lab drove these calls. Nothing here proves your application UI.",
    firstRequest: "The first call a scenario makes",
  },
];

export const DEFAULT_SOURCE = SOURCES[0];

/**
 * A journey inspected from a record rather than recorded as a session. It
 * claims nothing: PayPal Emulator has the calls and can say what they show, and it has
 * no idea which application made them, so no coverage sentence is earned.
 */
export const UNKNOWN_SOURCE: Source = {
  id: "unknown",
  label: "Inspected from records",
  recordedFrom: "Reconstructed from recorded evidence",
  hasBuyerScreen: false,
  badge: "Not recorded as a session",
  recommendation: "",
  coverage:
    "PayPal Emulator did not record this as a session, so it proves nothing about your UI.",
  coverageTone: "zinc",
  description:
    "Built from the calls, deliveries and attempts PayPal Emulator already held for this resource. Record a journey to watch the same story arrive.",
  traceCaption:
    "Reconstructed from recorded evidence. Matched on explicit recorded values only.",
  firstRequest: "The first recorded call",
};

/** Static reference data that is deliberately outside recorded history. */
export const ILLUSTRATIVE_SOURCE: Source = {
  id: "illustrative",
  label: "Illustrative example",
  recordedFrom: "Illustrative example",
  hasBuyerScreen: true,
  badge: "Illustrative example",
  recommendation: "",
  coverage:
    "Synthetic reference. It did not come from your application or PayPal sandbox.",
  coverageTone: "zinc",
  description:
    "Deterministic synthetic data shipped with PayPal Emulator as a read-only reference.",
  traceCaption:
    "Synthetic reference. It did not come from your application or PayPal sandbox. Select a row to inspect its evidence.",
  firstRequest: "The first illustrative request",
};

export function sourceFor(id: JourneySourceId): Source {
  if (id === "unknown") return UNKNOWN_SOURCE;
  if (id === "illustrative") return ILLUSTRATIVE_SOURCE;
  /* A malformed stored source must claim nothing, never "My application". */
  return SOURCES.find((candidate) => candidate.id === id) ?? UNKNOWN_SOURCE;
}

export interface EvidenceField {
  name: string;
  value: string;
  /** PayPal's own values stay verbatim in mono. */
  mono?: boolean;
}

/**
 * The evidence drawer's order, which #356 specifies: summary, important
 * fields and status, request, response, raw payload. Three optional parts
 * rather than one blob, because an absent response is a fact ("PayPal never
 * answered") and a combined block cannot say it.
 */
export interface EvidencePayload {
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  /** Neither of the two: a webhook body, a stored verification result. */
  raw?: Record<string, unknown>;
}

export interface StepEvidence {
  label: string;
  fields: readonly EvidenceField[];
  /** The full redacted record behind the claim. */
  record?: { label: string; href: string };
  payload?: EvidencePayload;
}

/** A line the developer can copy: a proxy base URL, a forwarding target. */
export interface Snippet {
  label: string;
  text: string;
}

export interface StepHelp {
  summary: string;
  action?: { label: string; href: string; external?: boolean };
  snippet?: Snippet;
  steps: readonly string[];
}

export const JOURNEY_STEP_IDS = [
  "listening",
  "order-created",
  "approved",
  "captured",
  "webhook",
  "handler",
] as const;

export type JourneyStepId = (typeof JOURNEY_STEP_IDS)[number];

export interface JourneyStep {
  id: JourneyStepId;
  title: string;
  /** Plain language: why a developer should care that this step passed. */
  why: string;
  state: StepState;
  /** The trace row that settled it, or -1 when no recorded row did. */
  focusEvent: number;
  /** Present when the step completed. */
  evidence?: StepEvidence;
  /** Present when the settling evidence says it failed. */
  failure?: { evidence: StepEvidence } & StepHelp;
  /** Present while the step holds no evidence, or none can arrive. */
  pending?: { state: PendingState } & StepHelp;
}

/**
 * How a saved journey is labeled: a capture PayPal refused is a FINISHED
 * journey with a failure in it, not an incomplete one. Calling it incomplete
 * sends the developer looking for evidence that was never due.
 */
export type JourneyOutcome = "complete" | "failed" | "incomplete";

/**
 * `inspected` is the one recorded-data status with no `journeys` row behind
 * it: the journey was built on demand from a resource id a developer opened
 * from the records they were already reading (#447). `illustrative` is also
 * outside persistence, but unlike `inspected` it contains only the static
 * synthetic reference data shipped with PayPal Emulator.
 */
export type JourneyStatus =
  "recording" | "saved" | "discarded" | "inspected" | "illustrative";

/** Which target or data class the journey represents. */
export type JourneyMode = "offline" | "sandbox" | "synthetic";

/**
 * The mode as a journey says it wherever a developer reads it. Here rather
 * than beside a component, because a Server Component cannot read a data
 * export out of a "use client" module and all journey surfaces say this word.
 */
export const JOURNEY_MODE_LABEL: Record<JourneyMode, string> = {
  offline: "Emulator",
  sandbox: "Sandbox",
  synthetic: "Synthetic data",
};

/**
 * What a journey is ABOUT.
 *
 * A checkout journey's root is its order, and that is the only root the
 * six-step guide describes: #444's guide is a checkout guide, and it would
 * claim nothing true about a subscription, an invoice, a payout, a dispute or
 * one delivery. Those roots get the same trace, the same resource map and the
 * same evidence with no checklist over them, which is exactly what #356 asks
 * an inspector for.
 */
export type JourneyRootKind = ResourceKind | "webhook" | "request";

export interface JourneyRoot {
  kind: JourneyRootKind;
  id: string;
  /** How the kind reads in the UI. */
  label: string;
}

/** The label for a root, including the one kind that is not a resource. */
export function rootLabel(kind: JourneyRootKind): string {
  if (kind === "webhook") return "Webhook event";
  /* A call that named no resource at all is still a recorded thing that
     happened: a token exchange, or a create PayPal refused before it minted
     an id. Opening one is what the Inspect action on an API request row
     does, and it must not claim the call was about a resource. */
  if (kind === "request") return "API request";
  return RESOURCE_KIND_LABELS[kind];
}

export interface Journey {
  /** The journey id, which is what /dashboard/journeys/<id> resolves. */
  id: string;
  /** The value stamped onto api_logs.session_id while this was recording. */
  recordingId: string;
  source: JourneySourceId;
  mode: JourneyMode;
  status: JourneyStatus;
  /** What the journey is called wherever a developer reads it. */
  title: string;
  startedAt: string;
  savedAt?: string;
  /**
   * The amount THIS journey's create order named, the same value the title
   * uses. Absent for a recording with no checkout yet.
   */
  amount?: RecordedMoney;
  /** The create-order round trip this recording follows. */
  focusOrderId?: string;
  /**
   * What this journey is about. Absent only for a recording that has seen
   * nothing yet, which is the one journey with nothing to be about.
   */
  root?: JourneyRoot;
  proxyBase: string;
  events: readonly JourneyEvent[];
  resources: readonly JourneyResource[];
  steps: readonly JourneyStep[];
  /**
   * Create-order calls in the same session that named a DIFFERENT order.
   * Never merged into this story, and never merged with each other.
   */
  otherRoots: readonly OtherRoot[];
  outcome: JourneyOutcome;
  /** Set when the journey stopped with a step still waiting. */
  stoppedAt?: { position: number; title: string };
}

export interface OtherRoot {
  orderId: string;
  /** The recorded call that created it, for the evidence link. */
  callId: string;
  createdAt: string;
}

/* ------------------------------------------------------------------ */
/* Evidence input                                                      */
/* ------------------------------------------------------------------ */

/** One recorded call on PayPal Emulator's proxy, with the ids it explicitly named. */
export interface JourneyCall {
  id: string;
  method: string;
  /** Path and query, as recorded: `/v2/checkout/orders?x=1`. */
  path: string;
  status: number;
  durationMs: number;
  /** `emulator` | `sandbox` | `cassette`, as the proxy recorded it. */
  target: string;
  debugId?: string;
  requestId?: string;
  /**
   * What kind of client id a token exchange sent, as the proxy stamped it
   * (ApiLogEntry's `credentialKind`, #1192). The debugging session export
   * passes it to the error explainer; absent on every other call.
   */
  credentialKind?: CredentialKind;
  createdAt: string;
  /**
   * The forwarded request headers as the proxy stored them, credential
   * values already masked. The trace never reads them; the debugging session
   * export (lib/debug-session.ts) carries them beside the bodies.
   */
  requestHeaders: Readonly<Record<string, string>>;
  requestBody: string;
  responseBody: string;
  /** The `host` header the application addressed, when it sent one. */
  host?: string;
  refs: readonly {
    id: string;
    kind: ResourceKind;
    source: ResourceRefSource;
  }[];
}

/** One stored delivery, with its verdict and every forwarding attempt. */
export interface JourneyDelivery {
  id: string;
  type: string;
  receivedAt: string;
  resourceId?: string;
  relatedOrderId?: string;
  verification: EventVerification;
  origin: DeliveryOrigin;
  forwarded: boolean;
  forwardBlockReason?: ForwardBlockReason | null;
  attempts: readonly ForwardAttempt[];
  rawBody: string;
  /**
   * The delivery headers as stored. The trace never reads them; the
   * debugging session export carries the allow-listed ones.
   */
  headers: Readonly<Record<string, string>>;
}

/**
 * The order's own resource state, as PayPal Emulator's payment record holds it.
 *
 * No timestamp: an Orders v2 record carries `createdAt` and nothing that
 * dates a later transition (`updatedAt` exists on reporting rows only, see
 * types/index.ts). So an approval taken from this state is ordered after the
 * call that created the order and says, on the row, that no arrival time was
 * recorded for it.
 */
export interface JourneyOrderState {
  id: string;
  status: PaymentStatus;
  amount: number;
  currency: string;
  intent?: string;
}

export interface JourneySession {
  id: string;
  recordingId: string;
  source: JourneySourceId;
  mode: JourneyMode;
  status: JourneyStatus;
  startedAt: string;
  endedAt?: string;
  savedAt?: string;
  focusOrderId?: string;
}

export interface JourneyEvidence {
  session: JourneySession;
  /** Where the developer points their application. */
  proxyBase: string;
  /** What the proxy forwards to, named as a developer would say it. */
  targetLabel: string;
  /** The configured webhook forwarding target, or null when unset. */
  forwardUrl: string | null;
  /** Calls stamped with this recording, oldest first. */
  calls: readonly JourneyCall[];
  /** Deliveries that explicitly name this journey's order or capture. */
  deliveries: readonly JourneyDelivery[];
  /**
   * Order ids this recording already cut into journeys of their own. A root
   * the developer has answered for is never offered again, and it can never
   * become this journey's focus.
   */
  resolvedRoots: readonly string[];
  /**
   * What the journey is about, when the caller knows: a seeded journey was
   * opened BY a resource id, so its root is that resource rather than
   * whatever its calls happen to name. Absent for a recording, whose root is
   * the checkout it followed.
   */
  root?: JourneyRoot;
  /**
   * Transaction Search rows that REFERENCE this order, through PayPal's own
   * `paypal_reference_id` with type `ODR`. Shown as a later match and never
   * merged into the order: reporting reconciles asynchronously, the two are
   * different objects with different ids, and merging them would claim
   * PayPal reported a transaction PayPal Emulator observed as an order (#356).
   */
  reportedTransactions?: readonly JourneyReportedTransaction[];
  order?: JourneyOrderState;
}

/** One reporting row that names this journey's order as its reference. */
export interface JourneyReportedTransaction {
  /** PayPal's `transaction_id`, which is NOT a row key. */
  transactionId: string;
  status: string;
  amount: number;
  currency: string;
  /** `transaction_initiation_date`, PayPal's clock. */
  createdAt: string;
}

/* ------------------------------------------------------------------ */
/* Reading recorded values                                             */
/* ------------------------------------------------------------------ */

/** Path with no leading slash and no query, which is what paths match on. */
export function normalizePath(path: string): string {
  return path.split("?")[0]?.replace(/^\/+/, "") ?? "";
}

const ORDERS_PREFIX = "v2/checkout/orders";

export type CallRole =
  | { role: "create-order" }
  | { role: "capture-order"; orderId: string }
  | { role: "authorize-order"; orderId: string }
  | { role: "read-order"; orderId: string }
  | { role: "other" };

/**
 * What a recorded call was for.
 *
 * Its own matcher rather than lib/request-correlation.ts's `COLLECTIONS`,
 * because that module answers "which ids does this path name" and this one
 * answers "is this the round trip that starts a checkout" — the same path
 * read for two different questions, and merging them would couple the guide's
 * step order to the correlation table's id extraction.
 */
export function callRole(path: string): CallRole {
  const normalized = normalizePath(path);
  if (normalized === ORDERS_PREFIX) return { role: "create-order" };
  if (!normalized.startsWith(`${ORDERS_PREFIX}/`)) return { role: "other" };
  const rest = normalized.slice(ORDERS_PREFIX.length + 1).split("/");
  const orderId = rest[0];
  if (!orderId) return { role: "other" };
  const action = rest[1];
  if (action === "capture") return { role: "capture-order", orderId };
  if (action === "authorize") return { role: "authorize-order", orderId };
  if (action) return { role: "other" };
  return { role: "read-order", orderId };
}

export function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/** A recorded body, parsed only as far as an object. Never `any`. */
function parseObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function readString(
  source: Record<string, unknown> | null,
  key: string,
): string | undefined {
  if (!source) return undefined;
  const value = source[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function readObject(
  source: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  if (!source) return null;
  const value = source[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readArray(
  source: Record<string, unknown> | null,
  key: string,
): readonly unknown[] {
  if (!source) return [];
  const value = source[key];
  return Array.isArray(value) ? value : [];
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export interface RecordedMoney {
  value: string;
  currency: string;
}

/** `84.00 USD`, or "unknown" where no recorded body named an amount. */
export function formatMoney(money: RecordedMoney | undefined): string {
  return money ? `${money.value} ${money.currency}` : "unknown";
}

function moneyFrom(
  source: Record<string, unknown> | null,
): RecordedMoney | undefined {
  const value = readString(source, "value");
  const currency = readString(source, "currency_code");
  return value && currency ? { value, currency } : undefined;
}

/** The amount an Orders v2 body names, from the first purchase unit. */
export function amountOf(body: string): RecordedMoney | undefined {
  const parsed = parseObject(body);
  const unit = asObject(readArray(parsed, "purchase_units")[0]);
  return (
    moneyFrom(readObject(unit, "amount")) ??
    moneyFrom(readObject(readObject(unit, "payments"), "amount"))
  );
}

/** The capture an Orders v2 capture response names, with its own state. */
export function captureOf(body: string): {
  id: string;
  status?: string;
  amount?: RecordedMoney;
} | null {
  const parsed = parseObject(body);
  const unit = asObject(readArray(parsed, "purchase_units")[0]);
  const capture = asObject(
    readArray(readObject(unit, "payments"), "captures")[0],
  );
  const id = readString(capture, "id");
  if (!id) return null;
  const status = readString(capture, "status");
  const amount = moneyFrom(readObject(capture, "amount"));
  return { id, ...(status ? { status } : {}), ...(amount ? { amount } : {}) };
}

/** PayPal's own error vocabulary from a failed response body. */
export function errorOf(body: string): {
  name?: string;
  issue?: string;
  description?: string;
  debugId?: string;
} | null {
  const parsed = parseObject(body);
  if (!parsed) return null;
  const detail = asObject(readArray(parsed, "details")[0]);
  const name = readString(parsed, "name");
  const issue = readString(detail, "issue");
  const description =
    readString(detail, "description") ?? readString(parsed, "message");
  const debugId = readString(parsed, "debug_id");
  if (!name && !issue && !description && !debugId) return null;
  return {
    ...(name ? { name } : {}),
    ...(issue ? { issue } : {}),
    ...(description ? { description } : {}),
    ...(debugId ? { debugId } : {}),
  };
}

/** The resource id a delivery's payload names, read from the raw body. */
export function deliveryResourceId(
  delivery: JourneyDelivery,
): string | undefined {
  if (delivery.resourceId) return delivery.resourceId;
  const parsed = parseObject(delivery.rawBody);
  return readString(readObject(parsed, "resource"), "id");
}

/** The buyer approval link a create-order response carries, if it named one. */
function approveLinkOf(body: string): string | undefined {
  const parsed = parseObject(body);
  for (const raw of readArray(parsed, "links")) {
    const link = asObject(raw);
    if (readString(link, "rel") === "approve") {
      return readString(link, "href");
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Copy that is the same on every recording                            */
/* ------------------------------------------------------------------ */

const WHY: Record<JourneyStepId, string> = {
  listening:
    "A recording only holds calls that reached PayPal Emulator's proxy, so the session has to be open before your application sends anything.",
  "order-created":
    "One round trip proves three things at once: your application called PayPal through PayPal Emulator rather than directly, the call was a real Orders v2 create, and PayPal answered with the order id every later step is matched against.",
  approved:
    "An order that nobody approved cannot be captured. PayPal Emulator takes approval from an event or a resource state, never from how long the order has been sitting there.",
  captured:
    "Capture is where money moves. A failed capture is a finished step with a reason, not a gap in the story.",
  webhook:
    "Most integrations settle on the webhook rather than the capture response, and an event PayPal Emulator could not authenticate is never forwarded, so delivery and verdict belong to one step.",
  handler:
    "This is your code's own verdict. PayPal Emulator shows the target, the status, how long it took, and every attempt, so a 500 in your handler does not read as a PayPal problem.",
};

const TITLES: Record<JourneyStepId, string> = {
  listening: "PayPal Emulator is listening",
  "order-created": "Order created through PayPal Emulator",
  approved: "Buyer approved",
  captured: "Capture completed or failed",
  webhook: "Webhook received and verified",
  handler: "Application handler accepted or rejected",
};

/**
 * The create step of an inspected order no recorded call names (#1370). The
 * usual title and reason are claims about a round trip on PayPal Emulator's
 * proxy, and nothing recorded one: the order is known from the payment record
 * PayPal Emulator holds, and perhaps from a checkout your app sent straight
 * to PayPal.
 */
const RECORDS_ONLY_ORDER_TITLE = "Order on record";

const RECORDS_ONLY_ORDER_WHY =
  "No call through PayPal Emulator's proxy names this order, so how it was created is not recorded: your application may have sent it straight to PayPal. The payment record PayPal Emulator holds shows the order exists, and every later step is matched against its id.";

function connectHelp(proxyBase: string, source: Source): StepHelp {
  if (source.id === "example") {
    return {
      summary:
        "PayPal Emulator has not received a request from the example store yet.",
      ...(source.url
        ? {
            action: {
              label: "Open the example store",
              href: source.url,
              external: true,
            },
          }
        : {}),
      /* The command belongs in a snippet rather than in a bullet: HelpBlock
         renders steps as plain text, so backticks around it printed on
         screen (round 2 review), and a snippet is the copyable home this
         file already gives a command. */
      snippet: {
        label: "Start the example store",
        text: "cd examples/nextjs-checkout && npm run dev",
      },
      steps: [
        "Create the fixed-price order, approve it on PayPal Emulator's buyer page, and capture it back in the storefront.",
        "If the page does not load, the storefront is not running yet: start it, then open the store again.",
      ],
    };
  }
  if (source.id === "testlab") {
    return {
      summary: "No scenario has made a call yet.",
      action: { label: "Open Test Lab", href: "/dashboard/sandbox" },
      steps: [
        "Run any scenario. Every call it makes goes through the proxy and lands in this recording.",
      ],
    };
  }
  return {
    summary:
      "PayPal Emulator has not received a request from your application yet.",
    action: { label: "Open connection help", href: "/dashboard/connect" },
    snippet: { label: "Point your application here", text: proxyBase },
    steps: [
      "Set PAYPAL_API_BASE to PayPal Emulator's proxy, then restart your dev server. Next.js reads .env.local at boot, so a running server keeps the old base URL.",
      "A call that reaches api-m.sandbox.paypal.com directly is invisible to PayPal Emulator, so this step stays waiting until a request arrives on the proxy.",
      "PayPal Emulator completes this step from the recorded request itself, not from a reachability check.",
    ],
  };
}

const REQUESTS_HREF = "/dashboard/requests";

/** Events whose resource is the order itself, never its capture. */
const ORDER_LEVEL_EVENTS: readonly string[] = [
  "CHECKOUT.ORDER.APPROVED",
  "CHECKOUT.ORDER.COMPLETED",
];

function requestsFor(resourceId: string | undefined): string {
  return resourceId
    ? `${REQUESTS_HREF}?resource=${encodeURIComponent(resourceId)}`
    : REQUESTS_HREF;
}

/* ------------------------------------------------------------------ */
/* The projection                                                      */
/* ------------------------------------------------------------------ */

interface Built {
  events: JourneyEvent[];
  resources: JourneyResource[];
  steps: JourneyStep[];
}

/** Milliseconds between two recorded ISO instants, never negative. */
function since(startedAt: string, at: string): number {
  const start = Date.parse(startedAt);
  const point = Date.parse(at);
  if (Number.isNaN(start) || Number.isNaN(point)) return 0;
  return Math.max(0, point - start);
}

/**
 * The evidence that the buyer approved, in the precedence the issue fixes:
 * an approval event, then a later accepted capture for the same order, then
 * the order's own resource state. Elapsed time is never in this list.
 *
 * The accepted capture outranks the resource state because it is the TIMED
 * record. The state is a snapshot read at render, so a refunded order put
 * REFUNDED into a row placed at the create's time, above a capture row
 * reading COMPLETED (round 2 review).
 */
type Approval =
  | { by: "delivery"; delivery: JourneyDelivery }
  | { by: "resource"; status: PaymentStatus }
  | { by: "capture"; call: JourneyCall };

const APPROVED_ORDER_STATUSES: readonly PaymentStatus[] = [
  "APPROVED",
  "COMPLETED",
  "AUTHORIZED",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
];

function findApproval(
  evidence: JourneyEvidence,
  orderId: string | undefined,
  captureCall: JourneyCall | undefined,
): Approval | undefined {
  if (!orderId) return undefined;
  const approvalEvent = evidence.deliveries.find(
    (delivery) =>
      delivery.type === "CHECKOUT.ORDER.APPROVED" &&
      paymentIdsNamedBy({
        resourceId: deliveryResourceId(delivery),
        relatedOrderId: delivery.relatedOrderId,
      }).includes(orderId),
  );
  if (approvalEvent) return { by: "delivery", delivery: approvalEvent };
  /* Dated evidence first: the capture request has a recorded instant, and
     PayPal refuses to capture an unapproved order. */
  if (captureCall && isSuccessStatus(captureCall.status)) {
    return { by: "capture", call: captureCall };
  }
  const order = evidence.order;
  if (order && APPROVED_ORDER_STATUSES.includes(order.status)) {
    return { by: "resource", status: order.status };
  }
  return undefined;
}

/**
 * Build one journey from the evidence a recording session holds.
 *
 * Every branch below reads a recorded value. Where a value is missing the
 * branch says so in the trace and in the step, and the step keeps whichever
 * of the four unsettled states is true.
 */
export function buildJourney(evidence: JourneyEvidence): Journey {
  const { session, calls } = evidence;
  const startedAt = session.startedAt;
  const source = sourceFor(session.source);

  const orderIdOf = (call: JourneyCall): string | undefined =>
    call.refs.find((ref) => ref.kind === "order" && ref.source === "response")
      ?.id;
  const createCalls = calls.filter(
    (call) =>
      callRole(call.path).role === "create-order" && call.method === "POST",
  );
  /* The focus is the session's if it has one (persisted the moment the first
     create order answered, so a reload cannot re-pick it), else the first
     create order this session recorded that produced an order id and has not
     already been cut into a journey of its own.

     The fallback matters: a create PayPal REFUSED names no order, and with no
     fallback that recording had no root at all, so the 422 a developer needs
     to read was left out of the guide entirely. The last refusal stands in,
     which is why a refused create fails its step instead of reading as a
     connection that never happened. */
  const settledRoot = session.focusOrderId
    ? createCalls.find((call) =>
        call.refs.some((ref) => ref.id === session.focusOrderId),
      )
    : createCalls.find((call) => {
        const orderId = orderIdOf(call);
        return (
          orderId !== undefined && !evidence.resolvedRoots.includes(orderId)
        );
      });
  const focusCall =
    settledRoot ??
    (session.focusOrderId
      ? undefined
      : createCalls.filter((call) => !isSuccessStatus(call.status)).at(-1));
  const focusOrderId =
    session.focusOrderId ?? (focusCall ? orderIdOf(focusCall) : undefined);

  /* Every other checkout this recording saw, so the developer is asked which
     one this journey follows rather than having them silently merged. A root
     already preserved as its own journey is not asked about again. */
  const otherRoots: OtherRoot[] = [];
  for (const call of createCalls) {
    if (call.id === focusCall?.id) continue;
    const orderId = orderIdOf(call);
    if (!orderId || orderId === focusOrderId) continue;
    if (evidence.resolvedRoots.includes(orderId)) continue;
    otherRoots.push({ orderId, callId: call.id, createdAt: call.createdAt });
  }

  /* Calls that named this order explicitly: the create round trip plus every
     later call carrying the id in its path or its answer. An unrelated call
     recorded in the same session is not part of this story. */
  const focusCalls = calls.filter((call) => {
    if (focusCall && call.id === focusCall.id) return true;
    if (!focusOrderId) return false;
    /* Id AND kind. An id string is only unique within a kind: a reporting
       row's transaction_id can equal an order id, and matching on the id
       alone is what put one call on two timelines before #283's index was
       corrected. A reporting call therefore never joins a checkout's story
       here, which is the Orders v2 versus Transaction Search separation both
       issues require. */
    if (
      call.refs.some((ref) => ref.id === focusOrderId && ref.kind === "order")
    ) {
      return true;
    }
    const role = callRole(call.path);
    return "orderId" in role && role.orderId === focusOrderId;
  });

  const captureCalls = focusCalls.filter((call) => {
    const role = callRole(call.path);
    return role.role === "capture-order" && call.method === "POST";
  });
  /* The last capture attempt is this journey's capture result: a 422 after a
     success is a different story and raises its own failure, but the step
     reports what the recording last saw for this order. */
  const captureCall = captureCalls[captureCalls.length - 1];
  const successfulCapture = captureCalls.find((call) =>
    isSuccessStatus(call.status),
  );
  const captureId = successfulCapture
    ? (captureOf(successfulCapture.responseBody)?.id ??
      successfulCapture.refs.find(
        (ref) => ref.kind === "capture" && ref.source === "response",
      )?.id)
    : undefined;

  const approval = findApproval(evidence, focusOrderId, successfulCapture);

  /* Deliveries that name this order or this capture, and nothing else: the
     rule that stops an unrelated event from closing the webhook step. */
  const deliveries = evidence.deliveries.filter((delivery) => {
    const resourceId = deliveryResourceId(delivery);
    return (
      (focusOrderId !== undefined &&
        paymentIdsNamedBy({
          resourceId,
          relatedOrderId: delivery.relatedOrderId,
        }).includes(focusOrderId)) ||
      (captureId !== undefined && resourceId === captureId)
    );
  });
  const captureDelivery =
    deliveries.find(
      (delivery) =>
        captureId !== undefined && deliveryResourceId(delivery) === captureId,
    ) ??
    // An order-level event names the order, not the capture: neither the
    // approval nor the completion is the capture's webhook.
    deliveries.find((delivery) => !ORDER_LEVEL_EVENTS.includes(delivery.type));

  /* A root that is not an order gets the records and nothing else: the
     six-step guide is a CHECKOUT guide, and a checklist over a subscription,
     an invoice, a payout, a dispute or one delivery would be six claims
     nothing in this journey can settle (#356). */
  if (evidence.root && evidence.root.kind !== "order") {
    return inspectRecords(evidence, evidence.root);
  }

  const built = project({
    evidence,
    startedAt,
    focusCall,
    focusOrderId,
    focusCalls,
    captureCall,
    successfulCapture,
    captureId,
    approval,
    captureDelivery,
    source,
  });

  const outcome = journeyOutcome(built.steps);
  /* Only an incomplete journey stopped waiting on something. A failed one
     names its failure instead: reporting both would send a developer looking
     for evidence that stopped being due the moment the step failed. */
  const stopped =
    outcome === "incomplete" ? stoppedStep(built.steps) : undefined;
  /* The money this journey's own create order named, with the payment record
     as the fallback for a recording whose create call has been pruned. */
  const focusAmount = focusCall
    ? (amountOf(focusCall.responseBody) ?? amountOf(focusCall.requestBody))
    : undefined;
  const amount =
    focusAmount ??
    (evidence.order
      ? {
          value: evidence.order.amount.toFixed(2),
          currency: evidence.order.currency,
        }
      : undefined);
  const title = journeyTitle(built.steps, focusOrderId, amount);

  return {
    id: session.id,
    recordingId: session.recordingId,
    source: session.source,
    mode: session.mode,
    status: session.status,
    title,
    startedAt,
    ...(session.savedAt ? { savedAt: session.savedAt } : {}),
    ...(focusOrderId ? { focusOrderId } : {}),
    ...(focusOrderId
      ? {
          root: {
            kind: "order" as const,
            id: focusOrderId,
            label: rootLabel("order"),
          },
        }
      : {}),
    proxyBase: evidence.proxyBase,
    ...(amount ? { amount } : {}),
    events: built.events,
    resources: built.resources,
    steps: built.steps,
    otherRoots,
    outcome,
    ...(stopped ? { stoppedAt: stopped } : {}),
  };
}

/**
 * One recorded resource, as a story with no checklist over it.
 *
 * This is #356's inspector in its own right: the calls that named the
 * resource, the deliveries whose payload named it, and every forwarding
 * attempt those deliveries carried, in the order they happened, with the
 * resource map the same calls populate. No steps, because the six-step guide
 * is #444's checkout guide and none of its six claims is about a
 * subscription, an invoice, a payout, a dispute or a single delivery. The
 * surface that renders a steps-less journey says so in one line rather than
 * apologising for a checklist it deliberately does not have.
 *
 * Every rule the checkout projection keeps, this keeps: a call appears
 * because api_log_resources says it named the id, a delivery appears because
 * its payload did, and nothing is matched by amount, timestamp, proximity or
 * the shape of an id.
 */
function inspectRecords(evidence: JourneyEvidence, root: JourneyRoot): Journey {
  const { session } = evidence;
  const startedAt = session.startedAt;
  const events: JourneyEvent[] = [];
  const attempts = requestIdGroups(evidence.calls);

  for (const call of evidence.calls) {
    const failed = !isSuccessStatus(call.status);
    const error = failed ? errorOf(call.responseBody) : null;
    events.push({
      id: call.id,
      /* When the call went out, not when it was recorded: createdAt is
         stamped after the answer, and a delivery the call caused is stamped
         while it is still in flight, so placing the call at createdAt drew
         that delivery above its cause (#1393). The row's round trip is
         durationMs, read from this start as afterOrderMs reads it. */
      at: Math.max(0, since(startedAt, call.createdAt) - call.durationMs),
      atLabel: "Sent at",
      durationMs: call.durationMs,
      from: "app",
      to: "paypal",
      viaPayPalEmulator: true,
      title: callTitle(call, failed),
      request: {
        method: call.method,
        path: normalizedRequestPath(call.path),
      },
      status: String(call.status),
      ...(error?.name ? { statusLabel: error.name } : {}),
      ...(error?.issue ? { note: error.issue } : {}),
      outcome: failed ? "error" : "success",
      summary: failed
        ? "PayPal Emulator recorded this call and the target refused it. The recorded response says why."
        : "PayPal Emulator recorded this call on its proxy, and the target answered it.",
      evidenceLabel: `recorded on PayPal Emulator's proxy, ids read from the request path and the response body`,
      requestEvidence: evidenceBody(call.requestBody),
      responseEvidence: evidenceBody(call.responseBody),
      experience: failed ? "error" : "success",
      ...(attempts[call.id] ? { sharesRequestId: attempts[call.id] } : {}),
    });
  }

  for (const delivery of evidence.deliveries) {
    events.push(deliveryEvent(delivery, startedAt, undefined, root));
    for (const [index, attempt] of delivery.attempts.entries()) {
      events.push(
        attemptEvent(
          delivery,
          attempt,
          index,
          delivery.attempts.length,
          startedAt,
        ),
      );
    }
  }

  events.sort((left, right) => left.at - right.at);

  /* One chip per (kind, id) the recorded calls explicitly named, with the
     root's own chip first so the journey's subject reads first. */
  const resources: JourneyResource[] = [];
  const seen: Record<string, true> = {};
  const add = (kind: string, id: string, focusEvent: number): void => {
    const key = `${kind}:${id}`;
    if (seen[key]) return;
    seen[key] = true;
    resources.push({ kind, id, focusEvent });
  };
  add(
    root.label,
    root.id,
    events.findIndex((event) => {
      if (event.id === root.id) return true;
      const call = evidence.calls.find(
        (candidate) => candidate.id === event.id,
      );
      return call ? call.refs.some((ref) => ref.id === root.id) : false;
    }),
  );
  for (const call of evidence.calls) {
    const focusEvent = events.findIndex((event) => event.id === call.id);
    for (const ref of call.refs) {
      add(RESOURCE_KIND_LABELS[ref.kind], ref.id, focusEvent);
    }
  }
  for (const delivery of evidence.deliveries) {
    add(
      rootLabel("webhook"),
      delivery.id,
      events.findIndex((event) => event.id === delivery.id),
    );
  }

  /* The amount the create order named, when one is in this window. Never a
     value the records do not support. */
  const createCall = evidence.calls.find(
    (call) =>
      callRole(call.path).role === "create-order" && call.method === "POST",
  );
  const amount = createCall
    ? (amountOf(createCall.responseBody) ?? amountOf(createCall.requestBody))
    : undefined;

  return {
    id: session.id,
    recordingId: session.recordingId,
    source: session.source,
    mode: session.mode,
    status: session.status,
    title: `${root.label} ${root.id}`,
    startedAt,
    ...(session.savedAt ? { savedAt: session.savedAt } : {}),
    root,
    proxyBase: evidence.proxyBase,
    events,
    resources,
    /* Deliberately empty. See the header. */
    steps: [],
    otherRoots: [],
    outcome: "complete",
    ...(amount ? { amount } : {}),
  };
}

/** What a recorded call is called when no step vocabulary covers it. */
function callTitle(call: JourneyCall, failed: boolean): string {
  const role = callRole(call.path);
  if (role.role === "create-order")
    return failed ? "Create order refused" : "Create order";
  if (role.role === "capture-order")
    return failed ? "Capture refused" : "Capture order";
  if (role.role === "authorize-order")
    return failed ? "Authorize refused" : "Authorize order";
  const segments = normalizePath(call.path).split("/").filter(Boolean);
  const last = segments.at(-1) ?? "call";
  return `${call.method} ${last}`;
}

/**
 * Which recorded calls shared a `PayPal-Request-Id`, keyed by call id.
 *
 * That header is an idempotency key, so calls carrying the same one are one
 * operation and its retries. A group of one is not a retry and gets nothing:
 * every call would otherwise be labelled "attempt 1 of 1", which says
 * nothing and buries the case that matters.
 */
function requestIdGroups(
  calls: readonly JourneyCall[],
): Record<string, { requestId: string; attempt: number; of: number }> {
  const byRequestId: Record<string, string[]> = {};
  for (const call of calls) {
    if (!call.requestId) continue;
    const group = byRequestId[call.requestId] ?? [];
    group.push(call.id);
    byRequestId[call.requestId] = group;
  }
  const out: Record<
    string,
    { requestId: string; attempt: number; of: number }
  > = {};
  for (const [requestId, ids] of Object.entries(byRequestId)) {
    if (ids.length < 2) continue;
    for (const [index, id] of ids.entries()) {
      out[id] = { requestId, attempt: index + 1, of: ids.length };
    }
  }
  return out;
}

interface ProjectInput {
  evidence: JourneyEvidence;
  startedAt: string;
  focusCall: JourneyCall | undefined;
  focusOrderId: string | undefined;
  focusCalls: readonly JourneyCall[];
  captureCall: JourneyCall | undefined;
  successfulCapture: JourneyCall | undefined;
  captureId: string | undefined;
  approval: Approval | undefined;
  captureDelivery: JourneyDelivery | undefined;
  source: Source;
}

function project(input: ProjectInput): Built {
  /* Which recorded calls shared a PayPal-Request-Id, so a retried create or
     capture reads as one operation with two attempts rather than as two
     operations (#283 stored the header for exactly this pair). */
  const retries = requestIdGroups(input.evidence.calls);
  const {
    evidence,
    startedAt,
    focusCall,
    focusOrderId,
    focusCalls,
    captureCall,
    successfulCapture,
    captureId,
    approval,
    captureDelivery,
    source,
  } = input;
  const events: JourneyEvent[] = [];
  const steps: JourneyStep[] = [];
  const targetLabel = evidence.targetLabel;

  /* 1. PayPal Emulator is listening. The session itself settles it, and the evidence
        is the session: an open recording and the base URL it watches. */
  /* An INSPECTED journey never had a session, so this step is not part of its
     story rather than being checked off from something that did not happen.
     Its guide is five steps, and every count on every surface is derived from
     steps.length, so nothing else has to be told about it. */
  if (evidence.session.status !== "inspected") {
    steps.push({
      id: "listening",
      title: TITLES.listening,
      why: WHY.listening,
      state: "completed",
      focusEvent: -1,
      evidence: {
        label: "Recording session",
        fields: [
          { name: "Session", value: evidence.session.recordingId, mono: true },
          { name: "Proxy base URL", value: evidence.proxyBase, mono: true },
          { name: "Target", value: targetLabel },
        ],
      },
    });
  }

  /* 2. Order created through PayPal Emulator. */
  /* With no create call in this window, the order id ALONE is not evidence
     that PayPal Emulator recorded a create: it can arrive as a reference another call
     carried, or as the id a developer opened the inspector on. The order is
     created where a recorded value says so, the order record PayPal Emulator holds or
     another recorded call PayPal ANSWERED about that id, and the step waits
     otherwise rather than checking itself off (round 2 review).

     "Answered" is the whole predicate, so the status is read too: a lookup
     that came back 404 names the id in api_log_resources exactly as a
     successful one does (lib/request-correlation.ts writes the path ref
     whatever the answer), and a call saying no such order exists is the one
     record that must not settle this step (round 3 review). */
  const prunedOrderRecorded =
    focusOrderId !== undefined &&
    (evidence.order !== undefined ||
      focusCalls.some((call) => isSuccessStatus(call.status)));
  /* An inspected order no recorded call names at all: only a delivery named
     it, and only the records PayPal Emulator holds speak for it (#1370). A
     recording reaches the pruned branch below with no call too, but there
     the session persisted its focus order the moment the create answered on
     the proxy, which IS a record of the create. An inspected order has no
     session, so nothing says how it was created, whether the buyer approved
     it, or whether your application captured it, and the steps say that
     rather than reading as a checkout that ran through PayPal Emulator. */
  const recordsOnly =
    evidence.session.status === "inspected" && focusCalls.length === 0;
  let orderEventIndex = -1;
  if (focusCall) {
    const amount =
      amountOf(focusCall.responseBody) ?? amountOf(focusCall.requestBody);
    const orderStatus = readString(
      parseObject(focusCall.responseBody),
      "status",
    );
    const failed = !isSuccessStatus(focusCall.status);
    orderEventIndex = events.length;
    events.push({
      id: focusCall.id,
      at: since(startedAt, focusCall.createdAt),
      durationMs: focusCall.durationMs,
      from: "app",
      to: "paypal",
      viaPayPalEmulator: true,
      title: failed ? "Create order refused" : "Create order",
      request: {
        method: focusCall.method,
        path: normalizedRequestPath(focusCall.path),
      },
      status: String(focusCall.status),
      ...(failed ? { statusLabel: errorOf(focusCall.responseBody)?.name } : {}),
      note: "First request on PayPal Emulator's proxy",
      outcome: failed ? "error" : "success",
      summary: failed
        ? "Your application reached PayPal Emulator's proxy, and the create order call was refused before an order existed."
        : "Your application asked for an order through PayPal Emulator's proxy, and the target answered with an order id.",
      evidenceLabel: failed
        ? "request recorded on PayPal Emulator's proxy, error name read from the response body"
        : `request recorded on PayPal Emulator's proxy, and the order id read from the response body`,
      requestEvidence: evidenceBody(focusCall.requestBody),
      responseEvidence: evidenceBody(focusCall.responseBody),
      ...(retries[focusCall.id]
        ? { sharesRequestId: retries[focusCall.id] }
        : {}),
      experience: failed ? "error" : "connecting",
      ...(orderStatus
        ? {
            touches: [
              {
                kind: "Order",
                to: orderStatus,
                voice: "api" as const,
                tone: "green" as const,
              },
            ],
          }
        : {}),
    });

    steps.push(
      failed
        ? {
            id: "order-created",
            title: TITLES["order-created"],
            why: WHY["order-created"],
            state: "failed",
            focusEvent: orderEventIndex,
            failure: {
              evidence: {
                label: "Create order response",
                fields: statusFields(focusCall),
                record: {
                  label: "Open recorded response",
                  href: REQUESTS_HREF,
                },
                payload: { response: evidenceBody(focusCall.responseBody) },
              },
              summary:
                "The call reached PayPal Emulator, so the connection works. PayPal refused to create the order, and the recorded response says why.",
              action: { label: "Open recorded response", href: REQUESTS_HREF },
              steps: [
                "Read the issue name in the response: credentials, a malformed body and an unsupported currency all refuse the create.",
                "Fix the request in your application and record again. PayPal Emulator keeps this failure as the step's result rather than waiting for an order that was refused.",
              ],
            },
          }
        : {
            id: "order-created",
            title: TITLES["order-created"],
            why: WHY["order-created"],
            state: "completed",
            focusEvent: orderEventIndex,
            evidence: {
              label: "Create order request and response",
              fields: [
                ...(focusCall.host
                  ? [{ name: "Received on", value: focusCall.host, mono: true }]
                  : []),
                {
                  name: "Request",
                  value: `${focusCall.method} ${normalizedRequestPath(focusCall.path)}`,
                  mono: true,
                },
                { name: "Forwarded to", value: targetLabel },
                ...(focusOrderId
                  ? [{ name: "Order", value: focusOrderId, mono: true }]
                  : []),
                ...(orderStatus
                  ? [{ name: "Status", value: orderStatus, mono: true }]
                  : []),
                { name: "Amount", value: formatMoney(amount) },
              ],
              record: {
                label: "Open recorded request",
                href: requestsFor(focusOrderId),
              },
              payload: {
                request: evidenceBody(focusCall.requestBody),
                response: evidenceBody(focusCall.responseBody),
              },
            },
          },
    );
  } else if (focusOrderId && prunedOrderRecorded) {
    /* The create call was pruned from this window (an inspected order, or a
       seed opened by id), but recorded evidence names the order, so the order
       exists and "not connected" would be false. Settle the step from the
       recorded order state rather than sending the developer to connection
       help. With no call at all (recordsOnly), the record is the payment
       record PayPal Emulator holds, not a create on the proxy, so the step
       says what the record is rather than "created through PayPal Emulator". */
    const order = evidence.order;
    steps.push({
      id: "order-created",
      title: recordsOnly ? RECORDS_ONLY_ORDER_TITLE : TITLES["order-created"],
      why: recordsOnly ? RECORDS_ONLY_ORDER_WHY : WHY["order-created"],
      state: "completed",
      focusEvent: -1,
      evidence: {
        label: recordsOnly
          ? "Payment record PayPal Emulator holds for this order"
          : "Order created earlier in this recording",
        fields: [
          { name: "Order", value: focusOrderId, mono: true },
          ...(order
            ? [
                { name: "Status", value: order.status, mono: true },
                {
                  name: "Amount",
                  value: formatMoney({
                    value: order.amount.toFixed(2),
                    currency: order.currency,
                  }),
                },
              ]
            : []),
          ...(recordsOnly
            ? [{ name: "Create order call", value: "Not recorded" }]
            : []),
        ],
        ...(order
          ? {
              record: {
                label: "Open payment record",
                href: `/dashboard/payments/${encodeURIComponent(focusOrderId)}`,
              },
            }
          : {}),
      },
    });
  } else if (focusOrderId) {
    steps.push({
      id: "order-created",
      title: TITLES["order-created"],
      why: WHY["order-created"],
      state: "waiting",
      focusEvent: -1,
      /* An inspected order has no recording, and its page keeps only the
         summary and action of this help (savedPendingHelp in
         components/dashboard/journey-detail.tsx writes its own bullets), so
         the summary is where the records-only wording has to live. */
      pending: {
        state: "waiting",
        summary: recordsOnly
          ? "PayPal Emulator has no record of this order being created: no recorded call names it, and no payment record holds it."
          : "PayPal Emulator has no record of this order being created: the create call is not in this recording, and no order record names it.",
        action: {
          label: "Open recorded requests",
          href: requestsFor(focusOrderId),
        },
        steps: [
          "The order id came from a recorded value that named it, which is not evidence that a create reached PayPal Emulator's proxy.",
          "Record a checkout through the proxy, and this step settles from the create round trip itself.",
        ],
      },
    });
  } else {
    steps.push({
      id: "order-created",
      title: TITLES["order-created"],
      why: WHY["order-created"],
      state: "waiting",
      focusEvent: -1,
      pending: { state: "waiting", ...connectHelp(evidence.proxyBase, source) },
    });
  }

  /**
   * Three states, not two. "Nothing recorded yet" and "PayPal refused the
   * create" both mean there is no order, and they must not read the same: the
   * first is a story about to happen, so its later steps are still due, and
   * the second closed the story, so nothing after it is.
   */
  const orderOutcome: "none" | "refused" | "created" = focusCall
    ? isSuccessStatus(focusCall.status) && focusOrderId !== undefined
      ? "created"
      : "refused"
    : prunedOrderRecorded
      ? "created"
      : "none";
  const orderExists = orderOutcome === "created";

  /* 3. Buyer approved. */
  let approvalEventIndex = -1;
  if (orderExists && approval) {
    approvalEventIndex = events.length;
    events.push(
      approvalEvent(approval, startedAt, focusOrderId, afterOrderMs(events)),
    );
    steps.push({
      id: "approved",
      title: TITLES.approved,
      why: WHY.approved,
      state: "completed",
      focusEvent: approvalEventIndex,
      evidence: approvalEvidence(approval, focusOrderId),
    });
  } else if (orderOutcome === "refused") {
    steps.push({
      id: "approved",
      title: TITLES.approved,
      why: WHY.approved,
      state: "not-expected",
      focusEvent: -1,
      pending: {
        state: "not-expected",
        summary:
          "The create order call was refused, so no order exists for a buyer to approve.",
        steps: [
          "Repair the create above and record again: approval is always evidence about one order id.",
        ],
      },
    });
  } else if (orderOutcome === "none") {
    steps.push({
      id: "approved",
      title: TITLES.approved,
      why: WHY.approved,
      state: "waiting",
      focusEvent: -1,
      pending: {
        state: "waiting",
        summary:
          "PayPal Emulator has not recorded an order yet, so there is nothing for a buyer to approve.",
        steps: [
          "This step waits on the one above it: approval is always evidence about one order id.",
        ],
      },
    });
  } else {
    /* The buyer link comes from the recorded create response, and only when
       this source has a buyer screen: "/approve" with no token renders
       "Missing approval token", and a Test Lab recording has no buyer at all.
       With no recorded link, the step offers no action rather than a dead
       one. */
    const approveHref =
      source.hasBuyerScreen && focusCall
        ? approveLinkOf(focusCall.responseBody)
        : undefined;
    /* The bullets are shared: an inspected journey (recordsOnly) renders only
       the summary and action, so its records-only wording lives there. */
    steps.push({
      id: "approved",
      title: TITLES.approved,
      why: WHY.approved,
      state: "waiting",
      focusEvent: -1,
      pending: {
        state: "waiting",
        summary: recordsOnly
          ? "No record PayPal Emulator holds says the buyer approved this order: no approval event names it, and its payment record is not in an approved state."
          : "The order is created and waiting for the buyer.",
        ...(approveHref
          ? { action: { label: "Open buyer approval", href: approveHref } }
          : {}),
        steps: [
          "Open the approve link from the create order response, or send the buyer to it from your application.",
          "PayPal Emulator completes this step from an approval event, an explicit PayPal resource state, or a later capture request for this order. Elapsed time is never evidence.",
        ],
      },
    });
  }

  /* 4. Capture completed or failed. */
  let captureEventIndex = -1;
  if (captureCall) {
    const failed = !isSuccessStatus(captureCall.status);
    const capture = captureOf(captureCall.responseBody);
    const error = failed ? errorOf(captureCall.responseBody) : null;
    captureEventIndex = events.length;
    const orderStatus = readString(
      parseObject(captureCall.responseBody),
      "status",
    );
    events.push({
      id: captureCall.id,
      at: since(startedAt, captureCall.createdAt),
      durationMs: captureCall.durationMs,
      from: "app",
      to: "paypal",
      viaPayPalEmulator: true,
      title: failed ? "Capture rejected" : "Capture order",
      request: {
        method: captureCall.method,
        path: normalizedRequestPath(captureCall.path),
      },
      status: String(captureCall.status),
      ...(error?.name ? { statusLabel: error.name } : {}),
      ...(error?.issue ? { note: error.issue } : {}),
      outcome: failed ? "error" : "success",
      summary: failed
        ? `PayPal refused the capture${error?.issue ? ` with ${error.issue}` : ""}. PayPal Emulator records the refusal as this step's result: no money moved.`
        : "Your application captured the approved order, and the target returned a completed capture.",
      evidenceLabel: failed
        ? "order id in the request path, issue name in the response body"
        : "order id in the request path, capture id in the response body",
      requestEvidence: evidenceBody(captureCall.requestBody),
      responseEvidence: evidenceBody(captureCall.responseBody),
      ...(retries[captureCall.id]
        ? { sharesRequestId: retries[captureCall.id] }
        : {}),
      experience: failed ? "error" : "success",
      touches: failed
        ? [
            {
              kind: "Capture",
              to: "Not created",
              voice: "paypalEmulator",
              tone: "red",
              absent: true,
            },
          ]
        : [
            ...(orderStatus
              ? [
                  {
                    kind: "Order",
                    to: orderStatus,
                    voice: "api" as const,
                    tone: "green" as const,
                  },
                ]
              : []),
            ...(capture?.status
              ? [
                  {
                    kind: "Capture",
                    to: capture.status,
                    voice: "api" as const,
                    tone: "green" as const,
                  },
                ]
              : []),
          ],
    });

    steps.push(
      failed
        ? {
            id: "captured",
            title: TITLES.captured,
            why: WHY.captured,
            state: "failed",
            focusEvent: captureEventIndex,
            failure: {
              evidence: {
                label: "Capture response",
                fields: [
                  ...statusFields(captureCall),
                  ...(error?.issue
                    ? [{ name: "Issue", value: error.issue, mono: true }]
                    : []),
                  ...(error?.debugId
                    ? [{ name: "Debug id", value: error.debugId, mono: true }]
                    : []),
                  { name: "Money moved", value: "None" },
                ],
                record: {
                  label: "Open recorded response",
                  href: requestsFor(focusOrderId),
                },
                payload: {
                  request: evidenceBody(captureCall.requestBody),
                  response: evidenceBody(captureCall.responseBody),
                },
              },
              summary:
                error?.description ??
                "PayPal refused the capture, and the recorded response carries the reason. The buyer was not charged.",
              action: {
                label: "Open recorded response",
                href: requestsFor(focusOrderId),
              },
              steps: [
                "Capture each order once: a retry after a successful capture returns an issue rather than a second payment.",
                "If your approval return route can run twice, make capture idempotent behind your own order record.",
                "PayPal Emulator keeps the failure as the step's result, so the journey stays readable instead of looking unfinished.",
              ],
            },
          }
        : {
            id: "captured",
            title: TITLES.captured,
            why: WHY.captured,
            state: "completed",
            focusEvent: captureEventIndex,
            evidence: {
              label: "Capture response",
              fields: [
                ...(captureId
                  ? [{ name: "Capture", value: captureId, mono: true }]
                  : []),
                ...(capture?.status
                  ? [{ name: "Status", value: capture.status, mono: true }]
                  : []),
                { name: "Amount", value: formatMoney(capture?.amount) },
                { name: "Took", value: `${captureCall.durationMs} ms` },
              ],
              record: focusOrderId
                ? {
                    label: "Open payment record",
                    href: `/dashboard/payments/${encodeURIComponent(focusOrderId)}`,
                  }
                : { label: "Open recorded request", href: REQUESTS_HREF },
              payload: {
                request: evidenceBody(captureCall.requestBody),
                response: evidenceBody(captureCall.responseBody),
              },
            },
          },
    );
  } else if (orderOutcome === "refused") {
    steps.push({
      id: "captured",
      title: TITLES.captured,
      why: WHY.captured,
      state: "not-expected",
      focusEvent: -1,
      pending: {
        state: "not-expected",
        summary: "No order exists, so no capture is due.",
        steps: [
          "A capture always names an order id in its request path, so there is nothing to capture until the create above succeeds.",
        ],
      },
    });
  } else if (orderOutcome === "none") {
    steps.push({
      id: "captured",
      title: TITLES.captured,
      why: WHY.captured,
      state: "waiting",
      focusEvent: -1,
      pending: {
        state: "waiting",
        summary: "PayPal Emulator has not recorded an order to capture yet.",
        steps: [
          "A capture always names an order id in its request path, so this step waits on the create above.",
        ],
      },
    });
  } else {
    /* The bullets are shared for the same reason as the approval step: an
       inspected journey keeps only the summary, so the records-only arm says
       everything it must there, including why a capture delivery does not
       settle this step. */
    steps.push({
      id: "captured",
      title: TITLES.captured,
      why: WHY.captured,
      state: "waiting",
      focusEvent: -1,
      pending: {
        state: "waiting",
        summary: recordsOnly
          ? "No capture call for this order is recorded, so this step cannot say whether your application captured it. A delivery about a capture is PayPal's account of it, so it settles the webhook step instead."
          : approval
            ? "The buyer approved, and your application has not captured yet."
            : "PayPal Emulator is waiting for your application to capture this order.",
        steps: [
          "Return to your application so its approval return route runs and calls capture.",
          "PayPal Emulator matches the capture by the order id in the request path, so a capture for another order starts its own journey.",
        ],
      },
    });
  }

  /* 5. Webhook received and verified. One step, because delivery without a
        verdict is not something a developer can act on, and a rejected
        signature is never forwarded. */
  const captureSucceeded = successfulCapture !== undefined;
  const refusedCapture =
    captureCall !== undefined && !captureSucceeded ? captureCall : undefined;
  let webhookEventIndex = -1;
  if (captureDelivery) {
    webhookEventIndex = events.length;
    events.push(deliveryEvent(captureDelivery, startedAt, captureId));
    steps.push(webhookStep(captureDelivery, webhookEventIndex, captureId));
  } else if (refusedCapture) {
    webhookEventIndex = events.length;
    events.push({
      id: "webhook-not-expected",
      at:
        since(startedAt, refusedCapture.createdAt) + refusedCapture.durationMs,
      from: "paypal",
      to: "paypalEmulator",
      title: "No capture webhook expected",
      detail: "No capture was created",
      outcome: "missing",
      summary:
        "There is no capture, so no capture webhook is due. PayPal Emulator marks this not expected rather than waiting, so a rejected capture does not read as a delivery problem.",
      evidenceLabel: "no capture id exists for this order in this recording",
      requestEvidence: { capture_id: null, reason: "capture refused" },
      experience: "error",
      touches: [
        {
          kind: "Webhook",
          to: "Not expected",
          voice: "paypalEmulator",
          tone: "zinc",
          absent: true,
        },
      ],
    });
    steps.push({
      id: "webhook",
      title: TITLES.webhook,
      why: WHY.webhook,
      state: "not-expected",
      focusEvent: webhookEventIndex,
      pending: {
        state: "not-expected",
        summary:
          "No capture exists, so no capture webhook is due and there is nothing to verify. This is not a delivery problem.",
        steps: [
          "Repair the capture above and record again to see this step and your handler settle.",
        ],
      },
    });
  } else if (successfulCapture) {
    webhookEventIndex = events.length;
    events.push({
      id: "webhook-waiting",
      at:
        since(startedAt, successfulCapture.createdAt) +
        successfulCapture.durationMs,
      from: "paypal",
      to: "paypalEmulator",
      title: "No webhook received yet",
      detail: "Waiting for a delivery naming this capture",
      outcome: "missing",
      summary:
        "Delivery is asynchronous. PayPal Emulator keeps this open rather than deciding that the webhook will never come.",
      evidenceLabel: "no stored webhook names this order or capture",
      requestEvidence: {
        searched_for: {
          ...(focusOrderId ? { order_id: focusOrderId } : {}),
          ...(captureId ? { capture_id: captureId } : {}),
        },
        matches: 0,
      },
      experience: "success",
      touches: [
        {
          kind: "Webhook",
          to: "Not received",
          voice: "paypalEmulator",
          /* Blue, not amber: PayPal Emulator is still listening for this, which is the
             same thing the checklist's waiting chip says. */
          tone: "blue",
          absent: true,
        },
      ],
    });
    steps.push({
      id: "webhook",
      title: TITLES.webhook,
      why: WHY.webhook,
      state: "waiting",
      focusEvent: webhookEventIndex,
      pending: {
        state: "waiting",
        summary:
          "No stored webhook names this order or capture, so there is nothing to verify yet. Delivery is asynchronous and can take minutes.",
        action: { label: "Open webhooks", href: "/dashboard/webhooks" },
        steps: [
          "Check that your webhook subscription includes PAYMENT.CAPTURE.COMPLETED and points at this PayPal Emulator.",
          "Waiting never becomes a failure here: a missing webhook is shown as missing until one arrives.",
          "Saving now keeps this recording, honestly labeled as incomplete, so you can come back to it.",
        ],
      },
    });
  } else if (orderOutcome === "refused") {
    steps.push({
      id: "webhook",
      title: TITLES.webhook,
      why: WHY.webhook,
      state: "not-expected",
      focusEvent: -1,
      pending: {
        state: "not-expected",
        summary: "No order exists, so no webhook about it is due.",
        steps: [
          "Repair the create order step first: every delivery is matched by the order or capture id its payload names.",
        ],
      },
    });
  } else {
    steps.push({
      id: "webhook",
      title: TITLES.webhook,
      why: WHY.webhook,
      state: "waiting",
      focusEvent: -1,
      pending: {
        state: "waiting",
        summary:
          "No webhook naming this order or capture has arrived yet, and no capture has been recorded either.",
        action: { label: "Open webhooks", href: "/dashboard/webhooks" },
        steps: [
          "PayPal Emulator only completes this step when the payload names the order or the capture, so an unrelated event cannot close it.",
          "A payload that arrives and fails verification fails this step rather than leaving it waiting, and is never forwarded to your handler.",
        ],
      },
    });
  }

  /* 6. Application handler accepted or rejected. */
  steps.push(
    handlerStep({
      delivery: captureDelivery,
      forwardUrl: evidence.forwardUrl,
      startedAt,
      events,
      webhookState: steps.at(-1)?.state ?? "waiting",
    }),
  );

  /* The three a checkout always has something to say about, whether or not
     it got one, then every OTHER kind the recorded calls explicitly named:
     an authorization from an AUTHORIZE intent, a refund of the capture, a
     subscription, a reported transaction. Read from api_log_resources rather
     than from a list of kinds this file knows about, so a journey seeded
     from any of them shows what the records hold (#448). */
  const resources: JourneyResource[] = [
    {
      kind: "Order",
      ...(focusOrderId ? { id: focusOrderId } : {}),
      focusEvent: orderEventIndex,
    },
    {
      kind: "Capture",
      ...(captureId ? { id: captureId } : {}),
      focusEvent:
        captureEventIndex === -1 ? orderEventIndex : captureEventIndex,
    },
    {
      kind: "Webhook",
      ...(captureDelivery ? { id: captureDelivery.id } : {}),
      focusEvent: webhookEventIndex,
    },
  ];
  /* Reporting reconciles later and separately: a row that names this order
     through paypal_reference_id is drawn as its own arrival, after the
     handler, and the order keeps its own identity. Never a merge, and never
     the same chip as the capture. */
  for (const reported of evidence.reportedTransactions ?? []) {
    const index = events.length;
    events.push({
      id: `reported-${reported.transactionId}`,
      at: since(startedAt, reported.createdAt),
      from: "paypal",
      to: "paypalEmulator",
      title: "Reported as a transaction",
      detail: `Transaction Search ${reported.status}`,
      note: "A later match, not merged with the order",
      outcome: "success",
      summary:
        "PayPal's reporting API later returned a transaction that names this order as its reference. It is a separate record with its own id, and PayPal Emulator keeps the two apart.",
      evidenceLabel:
        "order id in the reporting row's paypal_reference_id, with type ODR",
      requestEvidence: {
        transaction_id: reported.transactionId,
        paypal_reference_id: focusOrderId ?? null,
        paypal_reference_id_type: "ODR",
        status: reported.status,
      },
      experience: "success",
    });
    resources.push({
      kind: RESOURCE_KIND_LABELS.transaction,
      id: reported.transactionId,
      focusEvent: index,
    });
  }

  const namedKinds: Record<string, true> = { order: true, capture: true };
  for (const call of input.focusCalls) {
    for (const ref of call.refs) {
      if (namedKinds[ref.kind]) continue;
      namedKinds[ref.kind] = true;
      const eventIndex = events.findIndex((event) => event.id === call.id);
      resources.push({
        kind: RESOURCE_KIND_LABELS[ref.kind],
        id: ref.id,
        focusEvent: eventIndex === -1 ? orderEventIndex : eventIndex,
      });
    }
  }

  return { events, resources, steps };
}

/** The path as the developer's application wrote it, with a leading slash. */
function normalizedRequestPath(path: string): string {
  return path.startsWith("/") ? path : `/${path}`;
}

function statusFields(call: JourneyCall): EvidenceField[] {
  const error = errorOf(call.responseBody);
  return [
    {
      name: "Status",
      value: error?.name ? `${call.status} ${error.name}` : String(call.status),
      mono: true,
    },
  ];
}

/**
 * A recorded body as evidence. The stored copy is already redacted and
 * capped by the proxy, and a body that does not parse is shown as the text
 * that was stored rather than dropped.
 */
function evidenceBody(body: string): Record<string, unknown> {
  const parsed = parseObject(body);
  if (parsed) return parsed;
  return body ? { recorded: body } : {};
}

/**
 * Where a fact with no recorded instant belongs on the trace: straight after
 * the last call already placed. Ordering, not a time claim, which is why the
 * row that uses it says so.
 */
function afterOrderMs(events: readonly JourneyEvent[]): number {
  const previous = events.at(-1);
  return previous ? previous.at + (previous.durationMs ?? 0) : 0;
}

function approvalEvent(
  approval: Approval,
  startedAt: string,
  orderId: string | undefined,
  afterMs: number,
): JourneyEvent {
  if (approval.by === "delivery") {
    return {
      id: approval.delivery.id,
      at: since(startedAt, approval.delivery.receivedAt),
      from: "customer",
      to: "paypal",
      viaPayPalEmulator: true,
      title: "Buyer approved",
      detail: approval.delivery.type,
      note: "An event, not an elapsed-time guess",
      outcome: "success",
      summary:
        "An approval event naming this order was recorded, so the order moved to APPROVED.",
      evidenceLabel: `approval event naming order ${orderId ?? "unknown"}`,
      requestEvidence: evidenceBody(approval.delivery.rawBody),
      experience: "processing",
      touches: [{ kind: "Order", to: "APPROVED", voice: "api", tone: "green" }],
    };
  }
  if (approval.by === "resource") {
    return {
      id: "approval-resource",
      at: afterMs,
      from: "customer",
      to: "paypal",
      viaPayPalEmulator: true,
      title: "Buyer approved",
      detail: `Order recorded as ${approval.status} now`,
      note: "A resource state, so no arrival time was recorded",
      outcome: "success",
      summary:
        "PayPal's own state for this order says the buyer approved it, so PayPal Emulator takes approval from the resource rather than from the clock. The state is a snapshot read now rather than a transition time, so this row is ordered after the call that created the order rather than timed.",
      evidenceLabel: `order ${orderId ?? "unknown"} recorded as ${approval.status}`,
      requestEvidence: { order_id: orderId ?? null, status: approval.status },
      experience: "processing",
      /* APPROVED, not the snapshot: this row sits at the create's time, and
         a later refund or capture has its own row. Writing the CURRENT state
         here read "State after: REFUNDED" above a capture row reading
         COMPLETED (round 2 review). The snapshot is named in the detail. */
      touches: [{ kind: "Order", to: "APPROVED", voice: "api", tone: "green" }],
    };
  }
  return {
    id: `${approval.call.id}-approval`,
    at: since(startedAt, approval.call.createdAt),
    from: "customer",
    to: "paypal",
    viaPayPalEmulator: true,
    title: "Buyer approved",
    detail: "Proven by the accepted capture",
    note: "A later capture, not an elapsed-time guess",
    outcome: "success",
    summary:
      "The capture for this order was accepted, which is also the evidence that the buyer approved: PayPal refuses to capture an unapproved order.",
    evidenceLabel: "accepted capture request for this order",
    requestEvidence: { order_id: orderId ?? null, capture_accepted: true },
    experience: "processing",
    touches: [{ kind: "Order", to: "APPROVED", voice: "api", tone: "green" }],
  };
}

function approvalEvidence(
  approval: Approval,
  orderId: string | undefined,
): StepEvidence {
  if (approval.by === "delivery") {
    return {
      label: "Approval event",
      fields: [
        { name: "Event", value: approval.delivery.type, mono: true },
        ...(orderId ? [{ name: "Order", value: orderId, mono: true }] : []),
        { name: "Source", value: "Recorded webhook delivery" },
      ],
      record: {
        label: "Open webhook event",
        href: webhookEventHref(approval.delivery.id),
      },
      payload: { raw: evidenceBody(approval.delivery.rawBody) },
    };
  }
  if (approval.by === "resource") {
    return {
      label: "PayPal resource state",
      fields: [
        { name: "Evidence", value: `Order recorded as ${approval.status}` },
        ...(orderId ? [{ name: "Order", value: orderId, mono: true }] : []),
        {
          name: "Why it counts",
          value: "The state is PayPal's own, not a PayPal Emulator guess",
        },
      ],
      ...(orderId
        ? {
            record: {
              label: "Open payment record",
              href: `/dashboard/payments/${encodeURIComponent(orderId)}`,
            },
          }
        : {}),
    };
  }
  return {
    label: "Later capture request for this order",
    fields: [
      { name: "Evidence", value: "Capture accepted for this order" },
      {
        name: "Request",
        value: `${approval.call.method} ${normalizedRequestPath(approval.call.path)}`,
        mono: true,
      },
      {
        name: "Why it counts",
        value: "PayPal refuses to capture an unapproved order",
      },
    ],
    record: { label: "Open recorded request", href: requestsFor(orderId) },
  };
}

/** PayPal Emulator's copy for a stored verification verdict. */
const VERIFICATION_LABELS: Record<EventVerification, string> = {
  verified: "Verified by PayPal",
  "paypal-emulator-signed": "Verified against PayPal Emulator's own signature",
  polled: "Fetched by PayPal Emulator over an authenticated connection",
  failed: "Rejected: the signature did not verify",
  unverified: "Not verified",
  "verification-pending": "Verification not answered yet",
};

/**
 * The verdicts that make a delivery trustworthy, each with who established
 * it, as the second clause of a delivery's summary. It sits beside
 * VERIFICATION_LABELS because one card shows both (the summary, and the
 * label as its note), so the two have to name the same party: PayPal for a
 * delivery it verified, PayPal Emulator for one carrying its own signature,
 * and PayPal Emulator's fetch for one it polled, which PayPal sent unsigned
 * (#1399). Each clause holds on every path that reaches its verdict: the
 * body is parsed on arrival, before any verdict, and a delivery PayPal
 * Emulator emits itself is stamped with its own signature without a check.
 *
 * This record is this file's own list of trusted verdicts, and the only
 * one: lib/webhook-policy.ts exports no such set (forwardBlockReason lets
 * these three through by falling through to null), so keep the two in step
 * by hand. A new EventVerification member compiles here untouched and reads
 * as unverified until it is added, which is the safe default.
 */
const VERIFIED_BY = {
  verified:
    "PayPal verified its signature against the raw body before PayPal Emulator acted on it",
  "paypal-emulator-signed":
    "the signature over its raw body is PayPal Emulator's own",
  polled:
    "PayPal Emulator fetched it from PayPal over an authenticated connection, so PayPal sent no signature to check",
} as const satisfies Partial<Record<EventVerification, string>>;

type TrustedVerification = keyof typeof VERIFIED_BY;

function isVerified(
  verification: EventVerification,
): verification is TrustedVerification {
  return Object.hasOwn(VERIFIED_BY, verification);
}

/**
 * What the webhook step says the signature covers, or null where it has
 * nothing true to say (#1399). Every verdict is listed, so a new one has to
 * decide.
 *
 *   verified          the signature was checked against the bytes as they
 *                     arrived: PayPal is asked about the delivered body
 *                     spliced into its request, not a re-serialization.
 *   failed            the signature does not match the raw body as
 *                     delivered. That holds on every path to this verdict:
 *                     PayPal rejected it, local ingest checked it itself
 *                     (PayPal not asked), or a fault case stamped it without
 *                     a check, so the field claims no checker.
 *   paypal-emulator-signed  the signature covers the raw body, which holds
 *                     whether ingest checked it or PayPal Emulator emitted
 *                     the delivery and stamped it without a check.
 *   polled            PayPal sent no signature: PayPal Emulator fetched it.
 *   unverified        nothing was checked.
 *   verification-pending  no answer yet; the step shows no evidence.
 */
const SIGNATURE_COVERS: Record<EventVerification, EvidenceField | null> = {
  verified: { name: "Checked against", value: "Raw body, as delivered" },
  failed: { name: "Does not match", value: "Raw body, as delivered" },
  "paypal-emulator-signed": { name: "Signed over", value: "Raw body" },
  polled: null,
  unverified: null,
  "verification-pending": null,
};

/**
 * One delivery on a trace. `root` is set for a story that is not a checkout
 * (inspectRecords): its delivery named that root rather than a payment, so
 * the summary and the evidence label say which id it named (#1370). A root
 * that is the delivery itself (a webhook root) names nothing but itself, so
 * it says that instead of "the delivery names Webhook event WH-… explicitly".
 * Mid-sentence the root's kind is lower case; its chip label keeps the
 * capital only where it starts the string.
 */
function deliveryEvent(
  delivery: JourneyDelivery,
  startedAt: string,
  captureId: string | undefined,
  root?: JourneyRoot,
): JourneyEvent {
  const verifiedBy = isVerified(delivery.verification)
    ? VERIFIED_BY[delivery.verification]
    : undefined;
  const verified = verifiedBy !== undefined;
  const pending = delivery.verification === "verification-pending";
  const resourceId = deliveryResourceId(delivery);
  const ownRoot = root?.kind === "webhook";
  const named = !root
    ? "this payment"
    : `${root.label.toLowerCase()} ${root.id}`;
  return {
    id: delivery.id,
    at: since(startedAt, delivery.receivedAt),
    from: "paypal",
    to: "paypalEmulator",
    title: verified ? "Webhook received and verified" : "Webhook not verified",
    detail: delivery.type,
    note: VERIFICATION_LABELS[delivery.verification],
    outcome: verified ? "success" : pending ? "missing" : "error",
    summary: verifiedBy
      ? ownRoot
        ? `This delivery is the story, and ${verifiedBy}.`
        : `The delivery names ${named} explicitly, and ${verifiedBy}.`
      : pending
        ? "The delivery arrived and its signature has not been answered yet, so PayPal Emulator holds it rather than deciding either way."
        : "The delivery arrived and PayPal Emulator could not authenticate it, so it was never forwarded to your handler.",
    evidenceLabel: root
      ? ownRoot
        ? `${root.label} ${root.id}, the delivery itself`
        : `${root.label} ${root.id} named in the webhook payload`
      : captureId && resourceId === captureId
        ? `capture id ${captureId} in the webhook resource`
        : `order id in the webhook resource`,
    requestEvidence: evidenceBody(delivery.rawBody),
    responseEvidence: {
      verification: delivery.verification,
      origin: delivery.origin,
      ...(delivery.forwardBlockReason
        ? { forward_block_reason: delivery.forwardBlockReason }
        : {}),
    },
    experience: "success",
    touches: [
      {
        kind: "Webhook",
        to: verified ? "Received" : pending ? "Held" : "Not verified",
        voice: "paypalEmulator",
        tone: verified ? "green" : pending ? "blue" : "red",
        ...(verified ? {} : { absent: !pending }),
      },
    ],
  };
}

function webhookStep(
  delivery: JourneyDelivery,
  focusEvent: number,
  captureId: string | undefined,
): JourneyStep {
  const resourceId = deliveryResourceId(delivery);
  const signatureCovers = SIGNATURE_COVERS[delivery.verification];
  const fields: EvidenceField[] = [
    { name: "Event type", value: delivery.type, mono: true },
    ...(resourceId
      ? [
          {
            name:
              captureId && resourceId === captureId
                ? "Names capture"
                : "Names order",
            value: resourceId,
            mono: true,
          },
        ]
      : []),
    { name: "Signature", value: VERIFICATION_LABELS[delivery.verification] },
    ...(signatureCovers ? [signatureCovers] : []),
  ];
  const record = {
    label: "Open webhook event",
    href: webhookEventHref(delivery.id),
  };
  const evidence: StepEvidence = {
    label: "Webhook payload and its verification",
    fields,
    record,
    payload: { raw: evidenceBody(delivery.rawBody) },
  };

  if (isVerified(delivery.verification)) {
    return {
      id: "webhook",
      title: TITLES.webhook,
      why: WHY.webhook,
      state: "completed",
      focusEvent,
      evidence,
    };
  }
  if (delivery.verification === "verification-pending") {
    return {
      id: "webhook",
      title: TITLES.webhook,
      why: WHY.webhook,
      state: "waiting",
      focusEvent,
      pending: {
        state: "waiting",
        summary:
          "The delivery arrived and PayPal has not answered the signature check yet, so PayPal Emulator is holding it rather than guessing.",
        action: record,
        steps: [
          "PayPal Emulator retries the check and settles the verdict on the stored event, so this step flips without another recording.",
          "Nothing is forwarded while a verdict is outstanding: an unauthenticated event must not reach your handler.",
        ],
      },
    };
  }
  return {
    id: "webhook",
    title: TITLES.webhook,
    why: WHY.webhook,
    state: "failed",
    focusEvent,
    failure: {
      evidence,
      summary: `PayPal Emulator stored the delivery, and its verdict was "${VERIFICATION_LABELS[delivery.verification]}", so the event was not forwarded.`,
      action: record,
      steps: [
        "Check that the webhook id PayPal Emulator verifies against is the one that signed the delivery: a payload signed for another endpoint fails here.",
        "PayPal Emulator keeps the event and its verdict either way, so nothing is lost while this is repaired.",
      ],
    },
  };
}

function handlerStep(input: {
  delivery: JourneyDelivery | undefined;
  forwardUrl: string | null;
  startedAt: string;
  events: JourneyEvent[];
  webhookState: StepState;
}): JourneyStep {
  const { delivery, forwardUrl, startedAt, events, webhookState } = input;
  const attempts = delivery?.attempts ?? [];
  const last = attempts.at(-1);

  if (delivery && last) {
    const accepted =
      last.status !== null && last.status >= 200 && last.status < 300;
    const focusEvent = events.length;
    for (const [index, attempt] of attempts.entries()) {
      events.push(
        attemptEvent(delivery, attempt, index, attempts.length, startedAt),
      );
    }
    const evidence: StepEvidence = {
      label: "Forwarding attempt",
      fields: [
        { name: "Target", value: last.targetUrl, mono: true },
        {
          name: "Status",
          value: last.status === null ? "No answer" : String(last.status),
          mono: true,
        },
        { name: "Took", value: `${last.latencyMs} ms` },
        { name: "Attempts", value: `${attempts.length}` },
        ...(last.error ? [{ name: "Error", value: last.error }] : []),
      ],
      record: {
        label: "Open forwarding attempts",
        href: webhookEventHref(delivery.id),
      },
      payload: {
        raw: {
          attempts: attempts.map((attempt, index) => ({
            attempt: index + 1,
            status: attempt.status,
            duration_ms: attempt.latencyMs,
            ...(attempt.error ? { error: attempt.error } : {}),
          })),
        },
      },
    };
    if (accepted) {
      return {
        id: "handler",
        title: TITLES.handler,
        why: WHY.handler,
        state: "completed",
        focusEvent: focusEvent + attempts.length - 1,
        evidence,
      };
    }
    return {
      id: "handler",
      title: TITLES.handler,
      why: WHY.handler,
      state: "failed",
      focusEvent: focusEvent + attempts.length - 1,
      failure: {
        evidence,
        summary:
          last.status === null
            ? "PayPal Emulator forwarded the event and your handler did not answer, so the delivery is stored and unacknowledged."
            : `Your handler answered ${last.status}, so it rejected an event PayPal Emulator had already verified.`,
        action: {
          label: "Open forwarding attempts",
          href: webhookEventHref(delivery.id),
        },
        steps: [
          "Read your own handler's log for this event id: the failure is in your code's verdict, not in PayPal's delivery.",
          "PayPal Emulator keeps the event, so retrying the forward after a fix does not need another checkout.",
        ],
      },
    };
  }

  if (!forwardUrl) {
    return {
      id: "handler",
      title: TITLES.handler,
      why: WHY.handler,
      state: "not-configured",
      focusEvent: -1,
      pending: {
        state: "not-configured",
        summary:
          "No forward target is set, so PayPal Emulator has nowhere to send a verified event.",
        // The control that sets it, not the Settings page around it: the
        // bare /dashboard/settings opens the Sandbox tab, which has no
        // forward target on it at all.
        action: { label: SET_FORWARD_TARGET_ACTION, href: FORWARD_TARGET_HREF },
        // The URL a developer pastes into that field. It was an env line to
        // copy into .env.local, back when that was the only way (#1015).
        snippet: {
          label: "Your handler's URL, for example",
          text: "http://localhost:3000/api/webhooks/paypal",
        },
        steps: [
          "PayPal Emulator stores and shows every event either way, so nothing is lost while this is unset.",
          "With a target set, PayPal Emulator records the status, the duration, and each attempt against the event.",
        ],
      },
    };
  }

  if (webhookState === "not-expected") {
    return {
      id: "handler",
      title: TITLES.handler,
      why: WHY.handler,
      state: "not-expected",
      focusEvent: -1,
      pending: {
        state: "not-expected",
        summary: "Nothing was forwarded, because no event arrived.",
        steps: [
          `Your handler is configured at ${forwardUrl} and was never called in this recording.`,
        ],
      },
    };
  }

  if (delivery && !isVerified(delivery.verification)) {
    return {
      id: "handler",
      title: TITLES.handler,
      why: WHY.handler,
      state: "not-expected",
      focusEvent: -1,
      pending: {
        state: "not-expected",
        summary:
          "The delivery was not verified, so PayPal Emulator did not forward it. An unauthenticated event must never reach your handler.",
        action: { label: "Open webhooks", href: "/dashboard/webhooks" },
        steps: [
          "Settle the verification above: a forward is only due for an event PayPal Emulator could authenticate.",
        ],
      },
    };
  }

  return {
    id: "handler",
    title: TITLES.handler,
    why: WHY.handler,
    state: "waiting",
    focusEvent: -1,
    pending: {
      state: "waiting",
      summary:
        "PayPal Emulator has not forwarded an event to your handler yet.",
      steps: [
        `A verified event is forwarded to ${forwardUrl} as soon as it arrives, so this step waits on the two steps above it.`,
      ],
    },
  };
}

/**
 * One forwarding attempt as a trace row.
 *
 * Extracted because two projections draw it: the checkout guide's handler
 * step, and an inspected journey that has no steps at all. The attempt is
 * the developer's own code answering, so it reads the same either way.
 */
function attemptEvent(
  delivery: JourneyDelivery,
  attempt: ForwardAttempt,
  index: number,
  total: number,
  startedAt: string,
): JourneyEvent {
  const ok =
    attempt.status !== null && attempt.status >= 200 && attempt.status < 300;
  return {
    id: `${delivery.id}-attempt-${index + 1}`,
    at: since(startedAt, attempt.timestamp),
    durationMs: attempt.latencyMs,
    from: "paypalEmulator",
    to: "app",
    title: ok ? "Handler accepted" : "Handler rejected",
    request: { method: "POST", path: pathOf(attempt.targetUrl) },
    status: attempt.status === null ? "no answer" : String(attempt.status),
    ...(attempt.error ? { statusLabel: attempt.error } : {}),
    note: `Attempt ${index + 1} of ${total}`,
    outcome: ok ? "success" : "error",
    summary: ok
      ? "PayPal Emulator forwarded the verified event to your handler, and your handler accepted it."
      : attempt.status === null
        ? "PayPal Emulator forwarded the verified event and your handler did not answer."
        : "PayPal Emulator forwarded the verified event and your handler rejected it.",
    evidenceLabel: "forwarding attempt recorded against this webhook id",
    requestEvidence: { target: attempt.targetUrl, attempt: index + 1 },
    responseEvidence: {
      status: attempt.status,
      duration_ms: attempt.latencyMs,
      ...(attempt.error ? { error: attempt.error } : {}),
    },
    experience: ok ? "success" : "error",
    touches: [
      {
        kind: "Webhook",
        from: "Received",
        to: ok ? "Forwarded" : "Not accepted",
        voice: "paypalEmulator",
        tone: ok ? "green" : "red",
        ...(ok ? {} : { absent: true }),
      },
    ],
  };
}

/** The path a forwarding target addresses, for the trace's request line. */
function pathOf(targetUrl: string): string {
  try {
    return new URL(targetUrl).pathname;
  } catch {
    return targetUrl;
  }
}

/**
 * The step whose evidence says it failed, with its 1-based position: what
 * every surface's "Failed at step N of M" reads. One home because three
 * surfaces said it, and a journey that disagreed with itself about which step
 * broke would be worse than one that did not say.
 */
export function failedStep(
  steps: readonly JourneyStep[],
): { position: number; title: string } | undefined {
  const index = steps.findIndex((step) => step.state === "failed");
  const step = index === -1 ? undefined : steps[index];
  return step ? { position: index + 1, title: step.title } : undefined;
}

/* ------------------------------------------------------------------ */
/* Reading a built journey                                             */
/* ------------------------------------------------------------------ */

/**
 * What a journey is, in one word. A failure is a finished journey: its later
 * steps were never due, so counting them as missing would be wrong.
 */
export function journeyOutcome(steps: readonly JourneyStep[]): JourneyOutcome {
  if (steps.some((step) => step.state === "failed")) return "failed";
  return steps.some((step) => step.state === "waiting")
    ? "incomplete"
    : "complete";
}

/** The step a journey stopped waiting on, for an honest incomplete label. */
export function stoppedStep(
  steps: readonly JourneyStep[],
): { position: number; title: string } | undefined {
  const index = steps.findIndex((step) => step.state === "waiting");
  const step = index === -1 ? undefined : steps[index];
  return step ? { position: index + 1, title: step.title } : undefined;
}

/** Steps settled by evidence: the number that moves as a recording learns. */
export function settledCount(steps: readonly JourneyStep[]): number {
  return steps.filter(
    (step) => step.state === "completed" || step.state === "failed",
  ).length;
}

export function completedCount(steps: readonly JourneyStep[]): number {
  return steps.filter((step) => step.state === "completed").length;
}

/**
 * What a chip needs to read a journey's outcome: the outcome word and the
 * counts, plus the true failed step when it failed. A row read from the saved
 * summary columns and a built journey both satisfy it, so StoreSchema and
 * Shell type against this rather than restating the shape.
 */
export interface JourneyOutcomeSummary {
  outcome: JourneyOutcome;
  completedSteps: number;
  totalSteps: number;
  /** The 1-based failed step, when the outcome is failed. */
  failedPosition?: number;
}

/**
 * The outcome as a chip: the shared state word and the sentence beneath it.
 * One home for what journey-detail and the journeys list both said, so the
 * word and its count never drift apart.
 */
export function outcomeChip(summary: JourneyOutcomeSummary): {
  state: ChipState;
  label: string;
} {
  const { outcome, completedSteps, totalSteps, failedPosition } = summary;
  if (outcome === "failed") {
    return {
      state: "failed",
      label: `Failed at step ${failedPosition ?? completedSteps + 1} of ${totalSteps}`,
    };
  }
  if (outcome === "incomplete") {
    return {
      state: "waiting-later",
      label: `Incomplete: ${completedSteps} of ${totalSteps}`,
    };
  }
  /* Complete, but a not-configured handler was never observed: the chip says
     what went unseen rather than a bare "Complete" over a step PayPal Emulator could
     not check. A complete journey with fewer completed steps than total is
     exactly that handler. */
  return {
    state: "completed",
    label:
      completedSteps < totalSteps
        ? "Complete, handler not configured"
        : "Complete",
  };
}

/**
 * The step that needs attention: the first waiting or failed one, and the
 * last step once nothing is outstanding. Selection follows it so a developer
 * never opens a settled recording reading step 1 with the failure off screen.
 */
export function attentionStep(steps: readonly JourneyStep[]): number {
  /* A failure outranks a wait wherever both exist: it is the finished,
     actionable thing on the page, and the wait below it is usually a step
     the failure made undue. */
  const failed = steps.findIndex((step) => step.state === "failed");
  if (failed !== -1) return failed;
  const waiting = steps.findIndex((step) => step.state === "waiting");
  return waiting === -1 ? Math.max(0, steps.length - 1) : waiting;
}

/** What the journey is called wherever a developer reads it. */
export function journeyTitle(
  steps: readonly JourneyStep[],
  focusOrderId: string | undefined,
  /**
   * The amount THIS journey's create order named. Passed in rather than
   * searched for: scanning every recorded call took the first amount in the
   * session, so a second checkout preserved from the same recording was
   * titled with the first one's money (caught by the end-to-end walk).
   */
  amount: RecordedMoney | undefined,
): string {
  if (!focusOrderId) {
    /* A refused create mints no order id, but it is not an empty recording:
       the create failed, so the title says so instead of "no checkout yet". */
    const created = steps.find((step) => step.id === "order-created");
    return created?.state === "failed"
      ? "Create order refused"
      : "Recording with no checkout yet";
  }
  const head = `Checkout for ${formatMoney(amount)}`;
  const captured = steps.find((step) => step.id === "captured");
  const webhook = steps.find((step) => step.id === "webhook");
  if (captured?.state === "failed") return `${head}, capture rejected`;
  if (captured?.state === "completed") {
    return webhook?.state === "waiting"
      ? `${head}, waiting on a webhook`
      : `${head}, captured`;
  }
  if (steps.some((step) => step.state === "failed")) {
    return `${head}, failed`;
  }
  return `${head}, in progress`;
}
