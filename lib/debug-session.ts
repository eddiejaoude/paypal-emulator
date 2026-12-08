/**
 * The portable debugging session (#360): one journey's recorded evidence,
 * redacted, as a folder of plain files a teammate or PayPal support can open
 * without PayPal Emulator running.
 *
 * A journey (lib/journey-store.ts) is already the correlated trace: the calls
 * that named one order or one resource, the deliveries whose payload named
 * them, every forwarding attempt, and the order's stored state. This module
 * turns that SAME evidence into files, so what a developer exports is what the
 * journey page drew and nothing a second read might have found instead. A
 * single request, a single delivery or a single resource is a journey too
 * (the Inspect action opens one), which is how "export this one call" works.
 *
 * Three rules make the export safe to hand over, and they are the ones the
 * diagnostic bundle (lib/diagnostics.ts) keeps:
 *
 *  1. **Allow-listed metadata.** Every record is a NEW object built from named
 *     fields. Request headers are the ones the proxy forwards
 *     (lib/proxy-headers.ts), delivery headers are PayPal's signature set, and
 *     nothing is spread from a stored row.
 *  2. **Payloads through the existing redaction boundary.** Bodies go through
 *     `redactForStorage` (lib/redact.ts) again, which masks credentials by key
 *     and the token response by allow-list, and then every parsed value is
 *     walked: a key `isSensitiveKey` names (lib/scrub.ts) loses its value, and
 *     every surviving string is scrubbed for credential and person shapes.
 *  3. **Nothing is silently missing.** Every record left out, cut short or
 *     never recorded is named in `manifest.json` and in the README, with the
 *     reason.
 *
 * Pure and free of "server-only", like lib/journey-model.ts: the Server Action
 * (app/actions/debug-session.ts) reads the evidence and zips the files, the
 * export panel imports the limits, and the unit tests build sessions without
 * a database.
 */

import {
  buildJourney,
  JOURNEY_MODE_LABEL,
  sourceFor,
  type Journey,
  type JourneyCall,
  type JourneyDelivery,
  type JourneyEvidence,
} from "@/lib/journey-model";
import { MODE_LABEL, type PayPalEmulatorMode } from "@/lib/mode-copy";
import { explainPayPalError } from "@/lib/paypal-errors";
import { FORWARD_REQUEST_HEADERS } from "@/lib/proxy-headers";
import { MASK, maskHeaderValue, redactForStorage } from "@/lib/redact";
import { RESOURCE_KIND_LABELS } from "@/lib/request-correlation";
import { isSensitiveKey, REDACTED, scrubPathAware } from "@/lib/scrub";
import {
  FORWARD_BLOCK_REASONS,
  type DeliveryOrigin,
  type EventVerification,
} from "@/lib/webhook-policy";

// ─── Limits ──────────────────────────────────────────────────────────────────
//
// Constants, not caller arguments: the preview the developer approves and the
// archive they save are built by one call with one set of bounds, and "how
// much did I just hand over?" is answerable from this file alone.

/** Session format revision. Bump when a field's meaning changes. */
export const DEBUG_SESSION_SCHEMA_VERSION = 1;

/** The `format` every manifest declares, so a reader can tell what it holds. */
export const DEBUG_SESSION_FORMAT = "paypal-emulator-debug-session";

/**
 * The largest one record's file may be. A stored call is at most 30 kB of body
 * (the proxy keeps 10 kB of request and 20 kB of response), so this binds a
 * webhook payload, which the receiver accepts up to 1 MB.
 */
export const MAX_ENTRY_BYTES = 64 * 1024;

/** The largest the whole archive's contents may be, index files included. */
export const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;

/** The longest reproduction note kept, in characters. */
export const MAX_NOTES_CHARACTERS = 4_000;

/**
 * The most record keys a caller may leave out. Above the most records a
 * journey can hold (200 calls, 50 deliveries, 20 reporting rows and one order
 * in lib/journey-store.ts), so it bounds the input without refusing a real
 * selection.
 */
export const MAX_EXCLUDED_RECORDS = 300;

/** What the recording proxy appends to a body it cut short at ingest. */
const INGEST_TRUNCATION_MARK = "… [truncated]";

/** What this export appends to a body it cut short to fit MAX_ENTRY_BYTES. */
const EXPORT_TRUNCATION_MARK = "… [truncated by export]";

/**
 * The delivery headers a session keeps: the content type and the five PayPal
 * signs every delivery with, the same set lib/forward.ts relays to a handler.
 */
const WEBHOOK_HEADERS = [
  "content-type",
  "paypal-transmission-id",
  "paypal-transmission-time",
  "paypal-transmission-sig",
  "paypal-cert-url",
  "paypal-auth-algo",
] as const;

// ─── Shape ───────────────────────────────────────────────────────────────────

/** Which system a record came from. Every record carries one. */
export type EvidenceSource =
  "emulator" | "sandbox" | "cassette" | "unconfirmed";

/**
 * How each source reads in the files. The emulator line says "synthetic" in
 * so many words, because a reader holding this archive cannot ask PayPal Emulator
 * which records PayPal produced.
 */
export const EVIDENCE_SOURCE_LABEL: Record<EvidenceSource, string> = {
  emulator: "PayPal Emulator emulator. Synthetic, not PayPal sandbox evidence.",
  sandbox: "PayPal sandbox.",
  cassette:
    "Cassette replay. Answered from a file recorded earlier, not by PayPal at the time.",
  unconfirmed:
    "Unconfirmed. PayPal Emulator could not establish whether PayPal or something else sent it.",
};

export type SessionRecordKind = "request" | "webhook" | "resource";

export interface SessionRecord {
  /** Stable within a journey: `request:<log id>`, `webhook:<transmission id>`. */
  key: string;
  kind: SessionRecordKind;
  /** One line: `POST /v2/checkout/orders 201`. */
  label: string;
  source: EvidenceSource;
  /** The file inside the archive, or null when the record was left out. */
  file: string | null;
}

/**
 * Why evidence is not in the archive whole.
 *
 *   omitted      the developer left it out, or the archive limit did
 *   truncated    part of it is missing: cut at recording, or to fit a limit
 *   unavailable  PayPal Emulator never held it
 */
export type OmissionKind = "omitted" | "truncated" | "unavailable";

export interface SessionOmission {
  kind: OmissionKind;
  /** The record it is about, or null for the session as a whole. */
  record: string | null;
  detail: string;
}

export interface SessionFile {
  /** Path inside the session folder, `/` separated. */
  name: string;
  bytes: number;
  text: string;
}

export interface DebugSessionManifest {
  format: typeof DEBUG_SESSION_FORMAT;
  schemaVersion: number;
  generatedAt: string;
  paypalEmulator: {
    version: string;
    mode: PayPalEmulatorMode;
    modeLabel: string;
    /** The active sandbox profile's display name. Never its credentials. */
    profile: string | null;
  };
  trace: {
    id: string;
    title: string;
    root: { kind: string; id: string; label: string } | null;
    recordedFrom: string;
    /** Which target answered the calls: Emulator, Sandbox. */
    evidenceMode: string;
    startedAt: string;
  };
  limits: {
    entryBytes: number;
    archiveBytes: number;
    notesCharacters: number;
  };
  redaction: readonly string[];
  records: readonly SessionRecord[];
  omissions: readonly SessionOmission[];
  /** Every file in the folder except this manifest. */
  files: readonly { name: string; bytes: number }[];
}

export interface DebugSession {
  /** `paypal-emulator-session-<timestamp>`: the folder and the zip's name. */
  folder: string;
  manifest: DebugSessionManifest;
  /** README.md, manifest.json, trace.json, then the record files. */
  files: readonly SessionFile[];
  /** Sum of every file's bytes: the size of what the archive holds. */
  totalBytes: number;
}

export interface DebugSessionSources {
  generatedAt: string;
  version: string;
  mode: PayPalEmulatorMode;
  profileLabel: string | null;
  evidence: JourneyEvidence;
  /** Reproduction notes, as the developer typed them. */
  notes: string;
  /** Record keys the developer unchecked. */
  exclude: readonly string[];
}

// ─── Redaction ───────────────────────────────────────────────────────────────

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Walk a parsed payload: a sensitive key keeps its place and loses its value,
 * and every string is scrubbed. A value lib/redact.ts already masked stays
 * masked as it was, so the two marks keep meaning what they meant.
 */
function redactValue(value: unknown): unknown {
  if (typeof value === "string") return scrubPathAware(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] =
      isSensitiveKey(key) && child !== null && child !== MASK
        ? REDACTED
        : redactValue(child);
  }
  return out;
}

/**
 * One recorded body, as the session carries it: parsed JSON where it parses,
 * otherwise scrubbed text, and null where nothing was recorded.
 */
function exportBody(
  body: string,
  path: string,
  side: "request" | "response",
): unknown {
  if (!body) return null;
  const masked =
    side === "request"
      ? redactForStorage({ path, requestBody: body, responseBody: "" })
          .requestBody
      : redactForStorage({ path, requestBody: "", responseBody: body })
          .responseBody;
  try {
    return redactValue(JSON.parse(masked));
  } catch {
    // Not JSON: a form body, a placeholder, or a body cut at ingest.
    return scrubPathAware(masked);
  }
}

/** The allow-listed headers, looked up case-insensitively, values redacted. */
function exportHeaders(
  headers: Readonly<Record<string, string>>,
  allow: readonly string[],
): Record<string, string> {
  const byName = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const out: Record<string, string> = {};
  for (const name of allow) {
    const value = byName.get(name);
    if (value === undefined) continue;
    out[name] =
      name === "authorization"
        ? maskHeaderValue(name, value)
        : isSensitiveKey(name)
          ? REDACTED
          : scrubPathAware(value);
  }
  return out;
}

// ─── Sources ─────────────────────────────────────────────────────────────────

/** The proxy's `target` column, as a source. */
function callSource(target: string): EvidenceSource {
  if (target === "emulator") return "emulator";
  if (target === "sandbox") return "sandbox";
  if (target === "cassette") return "cassette";
  return "unconfirmed";
}

/**
 * Where a delivery came from, from how its authenticity was established
 * (lib/webhook-policy.ts). PayPal Emulator's own signature proves the emulator sent
 * it; PayPal's verification or a poll over PayPal's API proves PayPal did;
 * anything else proves neither.
 */
function deliverySource(verification: EventVerification): EvidenceSource {
  if (verification === "paypal-emulator-signed") return "emulator";
  if (verification === "verified" || verification === "polled") {
    return "sandbox";
  }
  return "unconfirmed";
}

const ORIGIN_LABEL: Record<DeliveryOrigin, string> = {
  tunnel: "Arrived through the public tunnel",
  local: "Arrived on this machine",
  unknown: "Arrival not recorded",
};

// ─── Records ─────────────────────────────────────────────────────────────────

/** A file-system-safe slug: what a file name can carry of a path or a type. */
function slug(text: string, max: number): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, max)
      .replace(/-$/, "") || "record"
  );
}

interface Candidate {
  record: Omit<SessionRecord, "file">;
  file: string;
  content: Record<string, unknown>;
  /** The content fields that hold a payload, which a size limit may cut. */
  bodyKeys: readonly string[];
  /** What this record is missing whatever the selection. */
  gaps: SessionOmission[];
  /** When the record happened: the order for a record the trace has no row for. */
  at: string;
}

function requestCandidate(call: JourneyCall, position: number): Candidate {
  const key = `request:${call.id}`;
  const path = scrubPathAware(call.path);
  const pathname = path.split("?")[0] ?? path;
  const status = call.status === 0 ? "no response" : String(call.status);
  const gaps: SessionOmission[] = [];
  if (call.requestBody.endsWith(INGEST_TRUNCATION_MARK)) {
    gaps.push({
      kind: "truncated",
      record: key,
      detail:
        "PayPal Emulator stored only the first 10,000 characters of this request body when it was recorded.",
    });
  }
  if (call.responseBody.endsWith(INGEST_TRUNCATION_MARK)) {
    gaps.push({
      kind: "truncated",
      record: key,
      detail:
        "PayPal Emulator stored only the first 20,000 characters of this response body when it was recorded.",
    });
  }
  if (call.status === 0) {
    gaps.push({
      kind: "unavailable",
      record: key,
      detail: "No response: the target never answered this request.",
    });
  }
  const responseForExplanation = redactForStorage({
    path: call.path,
    requestBody: "",
    responseBody: call.responseBody,
  }).responseBody;
  return {
    record: {
      key,
      kind: "request",
      label: `${call.method} ${pathname} ${status}`,
      source: callSource(call.target),
    },
    file: `requests/${String(position).padStart(3, "0")}-${slug(call.method, 8)}-${slug(pathname, 60)}.json`,
    content: {
      kind: "request",
      id: call.id,
      source: callSource(call.target),
      sourceLabel: EVIDENCE_SOURCE_LABEL[callSource(call.target)],
      recordedAt: call.createdAt,
      method: call.method,
      path,
      status: call.status === 0 ? null : call.status,
      durationMs: call.durationMs,
      paypalDebugId: call.debugId ? scrubPathAware(call.debugId) : null,
      paypalRequestId: call.requestId ? scrubPathAware(call.requestId) : null,
      namedResources: call.refs.map((ref) => ({
        kind: ref.kind,
        id: scrubPathAware(ref.id),
        foundIn: ref.source,
      })),
      requestHeaders: exportHeaders(
        call.requestHeaders,
        FORWARD_REQUEST_HEADERS,
      ),
      requestBody: exportBody(call.requestBody, call.path, "request"),
      responseBody: exportBody(call.responseBody, call.path, "response"),
      errorExplanations: explainPayPalError(
        call.status,
        responseForExplanation,
        {
          path: call.path,
          target: call.target,
          credentialKind: call.credentialKind,
        },
      ).map((explanation) => ({
        code: explanation.code,
        meaning: explanation.meaning,
        cause: explanation.cause,
        fix: explanation.fix,
        docsUrl: explanation.docsUrl ?? null,
      })),
    },
    bodyKeys: ["responseBody", "requestBody"],
    gaps,
    at: call.createdAt,
  };
}

function webhookCandidate(
  delivery: JourneyDelivery,
  position: number,
  forwardUrl: string | null,
): Candidate {
  const key = `webhook:${delivery.id}`;
  const source = deliverySource(delivery.verification);
  const headers = exportHeaders(delivery.headers, WEBHOOK_HEADERS);
  const gaps: SessionOmission[] = [];
  if (Object.keys(headers).length === 0) {
    gaps.push({
      kind: "unavailable",
      record: key,
      detail: "PayPal Emulator stored no delivery headers for this webhook.",
    });
  }
  if (delivery.attempts.length === 0) {
    gaps.push({
      kind: "unavailable",
      record: key,
      detail: delivery.forwardBlockReason
        ? "No handler attempt: PayPal Emulator refused to forward this delivery (see forwarding.blockedBecause)."
        : forwardUrl === null
          ? "No handler attempt: no forwarding target is configured, so PayPal Emulator had nowhere to send it."
          : "No handler attempt was recorded for this delivery.",
    });
  }
  return {
    record: {
      key,
      kind: "webhook",
      label: `${scrubPathAware(delivery.type)} ${delivery.verification}`,
      source,
    },
    file: `webhooks/${String(position).padStart(3, "0")}-${slug(delivery.type, 60)}.json`,
    content: {
      kind: "webhook",
      id: scrubPathAware(delivery.id),
      source,
      sourceLabel: EVIDENCE_SOURCE_LABEL[source],
      eventType: scrubPathAware(delivery.type),
      receivedAt: delivery.receivedAt,
      verification: delivery.verification,
      arrival: ORIGIN_LABEL[delivery.origin],
      headers,
      payload: exportBody(delivery.rawBody, "", "request"),
      forwarding: {
        forwarded: delivery.forwarded,
        blockedBecause: delivery.forwardBlockReason
          ? FORWARD_BLOCK_REASONS[delivery.forwardBlockReason]
          : null,
        attempts: delivery.attempts.map((attempt) => ({
          at: attempt.timestamp,
          target: scrubPathAware(attempt.targetUrl),
          status: attempt.status,
          latencyMs: attempt.latencyMs,
          trigger: attempt.trigger ?? null,
          transmissionId: attempt.transmissionId
            ? scrubPathAware(attempt.transmissionId)
            : null,
          error: attempt.error ? scrubPathAware(attempt.error) : null,
        })),
      },
    },
    bodyKeys: ["payload"],
    gaps,
    at: delivery.receivedAt,
  };
}

/**
 * The resource snapshots PayPal Emulator holds for this journey: its order's stored
 * state and the reporting rows that reference that order. Every other
 * resource the calls named is listed as unavailable, because PayPal Emulator keeps no
 * snapshot of a capture or a subscription beyond the responses already here.
 */
function resourceCandidates(evidence: JourneyEvidence): {
  candidates: Candidate[];
  gaps: SessionOmission[];
} {
  const source: EvidenceSource =
    evidence.session.mode === "offline" ? "emulator" : "sandbox";
  const candidates: Candidate[] = [];
  const order = evidence.order;
  if (order) {
    candidates.push({
      record: {
        key: `resource:order:${order.id}`,
        kind: "resource",
        label: `Order ${scrubPathAware(order.id)} ${order.status}`,
        source,
      },
      file: `resources/order-${slug(order.id, 64)}.json`,
      content: {
        kind: "resource",
        resourceKind: "order",
        id: scrubPathAware(order.id),
        source,
        sourceLabel: EVIDENCE_SOURCE_LABEL[source],
        snapshot: "PayPal Emulator's stored payment record for this order.",
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        intent: order.intent ?? null,
      },
      bodyKeys: [],
      gaps: [],
      at: evidence.session.startedAt,
    });
  }
  for (const row of evidence.reportedTransactions ?? []) {
    candidates.push({
      record: {
        key: `resource:transaction:${row.transactionId}`,
        kind: "resource",
        label: `Transaction ${scrubPathAware(row.transactionId)} ${scrubPathAware(row.status)}`,
        source,
      },
      file: `resources/transaction-${slug(row.transactionId, 64)}.json`,
      content: {
        kind: "resource",
        resourceKind: "transaction",
        id: scrubPathAware(row.transactionId),
        source,
        sourceLabel: EVIDENCE_SOURCE_LABEL[source],
        snapshot:
          "A Transaction Search row that references this order. Reporting reconciles later than the order, so it can disagree with it.",
        status: scrubPathAware(row.status),
        amount: row.amount,
        currency: row.currency,
        initiatedAt: row.createdAt,
      },
      bodyKeys: [],
      gaps: [],
      at: row.createdAt,
    });
  }

  const held = new Set(candidates.map((candidate) => candidate.record.key));
  const named = new Map<string, string>();
  for (const call of evidence.calls) {
    for (const ref of call.refs) {
      const key = `resource:${ref.kind}:${ref.id}`;
      if (!held.has(key)) {
        named.set(key, `${RESOURCE_KIND_LABELS[ref.kind]} ${ref.id}`);
      }
    }
  }
  const gaps: SessionOmission[] = [...named].map(([key, label]) => ({
    kind: "unavailable",
    record: key,
    detail: `PayPal Emulator keeps no stored snapshot of ${scrubPathAware(label)}. The recorded requests that name it are included.`,
  }));
  return { candidates, gaps };
}

/**
 * Fit one record into MAX_ENTRY_BYTES by cutting its payloads, largest first.
 * A cut payload becomes its redacted text up to the limit, marked in place
 * and named in the manifest.
 */
function fitEntry(candidate: Candidate): {
  text: string;
  cuts: SessionOmission[];
} {
  const content = { ...candidate.content };
  let text = `${JSON.stringify(content, null, 2)}\n`;
  const cuts: SessionOmission[] = [];
  const bodies = [...candidate.bodyKeys]
    .map((key) => ({ key, text: JSON.stringify(content[key], null, 2) }))
    .sort((left, right) => right.text.length - left.text.length);
  for (const body of bodies) {
    const size = utf8Bytes(text);
    if (size <= MAX_ENTRY_BYTES) break;
    const originalBytes = utf8Bytes(body.text);
    const room = Math.max(0, originalBytes - (size - MAX_ENTRY_BYTES) - 512);
    let kept = body.text.slice(0, room);
    content[body.key] = `${kept}${EXPORT_TRUNCATION_MARK}`;
    text = `${JSON.stringify(content, null, 2)}\n`;
    // JSON escaping can make the cut string longer than its prefix: shrink
    // until it fits rather than trust the first estimate.
    while (utf8Bytes(text) > MAX_ENTRY_BYTES && kept.length > 0) {
      kept = kept.slice(0, Math.floor(kept.length * 0.9));
      content[body.key] = `${kept}${EXPORT_TRUNCATION_MARK}`;
      text = `${JSON.stringify(content, null, 2)}\n`;
    }
    cuts.push({
      kind: "truncated",
      record: candidate.record.key,
      detail: `${body.key} cut from ${originalBytes.toLocaleString("en-US")} to ${utf8Bytes(kept).toLocaleString("en-US")} bytes to fit the ${(MAX_ENTRY_BYTES / 1024).toLocaleString("en-US")} KiB per-file limit.`,
    });
  }
  return { text, cuts };
}

// ─── Index files ─────────────────────────────────────────────────────────────

const REDACTION_RULES: readonly string[] = [
  "Authorization headers keep their scheme and lose their value.",
  "Access, refresh and id tokens, client secrets, passwords, card numbers and security codes, and bank account numbers are masked by key in every body, the rule PayPal Emulator applies when it records a call. The OAuth token response keeps only its token type, lifetime, scope, app id and error fields.",
  `Names, postal addresses, phone numbers, email addresses, card-shaped numbers, credentials in URLs and long opaque tokens are replaced with ${REDACTED} wherever they appear.`,
  "Request headers are limited to the ones PayPal Emulator's proxy forwards, and webhook headers to the content type and PayPal's signature headers.",
  "PayPal Emulator's metadata is limited to the fields this manifest names. No credential, environment value or sandbox profile secret is read.",
];

/** One Markdown table cell: no pipe and no line break may escape it. */
function cell(text: string): string {
  /* Backslashes first: a value's own `\` before a `|` would otherwise
     pair with the pipe's escape and leave the pipe bare. */
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\s*[\r\n]\s*/g, " ");
}

interface TraceRow {
  position: number;
  atMs: number;
  title: string;
  request: string | null;
  status: string | null;
  outcome: string;
  summary: string;
  record: string | null;
  file: string | null;
}

/**
 * The journey's own trace, row for row, with each row pointing at the record
 * file that holds its evidence. A row PayPal Emulator derived rather than recorded (a
 * webhook that was still due) points at nothing, and says so by `record: null`.
 */
function traceRows(
  journey: Journey,
  records: readonly SessionRecord[],
): TraceRow[] {
  const byId = new Map<string, SessionRecord>();
  for (const record of records) {
    if (record.kind === "resource") {
      byId.set(`reported-${record.key.split(":").slice(2).join(":")}`, record);
    } else {
      byId.set(record.key.slice(record.key.indexOf(":") + 1), record);
    }
  }
  return journey.events.map((event, index) => {
    const record =
      byId.get(event.id) ??
      [...byId].find(([id]) => event.id.startsWith(`${id}-`))?.[1] ??
      null;
    return {
      position: index + 1,
      atMs: event.at,
      title: scrubPathAware(event.title),
      request: event.request
        ? `${event.request.method} ${scrubPathAware(event.request.path)}`
        : null,
      status: event.status ?? null,
      outcome: event.outcome,
      summary: scrubPathAware(event.summary),
      record: record?.key ?? null,
      file: record?.file ?? null,
    };
  });
}

/**
 * Calls and deliveries in the order the journey's trace tells them, not by
 * raw timestamp. The emulator mints a capture's webhook while it answers the
 * capture, and the proxy logs the call after the answer, so the delivery's
 * timestamp precedes the call that caused it; the trace already puts the
 * capture first, and the files, the record list and the archive-limit
 * priority follow it. A record is placed at the first trace row that points
 * at it (the match traceRows uses). A record with no row keeps its own
 * timestamp and goes before the first placed record that happened after it.
 */
function traceOrder(
  journey: Journey,
  candidates: readonly Candidate[],
): Candidate[] {
  const rowOf = new Map(
    journey.events.map((event, index) => [event.id, index]),
  );
  const placed: { candidate: Candidate; row: number }[] = [];
  const loose: Candidate[] = [];
  for (const candidate of candidates) {
    const { key } = candidate.record;
    const id = key.slice(key.indexOf(":") + 1);
    const row =
      rowOf.get(id) ??
      journey.events.findIndex((event) => event.id.startsWith(`${id}-`));
    if (row === -1) loose.push(candidate);
    else placed.push({ candidate, row });
  }
  placed.sort((left, right) => left.row - right.row);
  loose.sort((left, right) => left.at.localeCompare(right.at));
  const ordered: Candidate[] = [];
  let next = 0;
  for (const { candidate } of placed) {
    let earlier = loose[next];
    while (earlier && earlier.at < candidate.at) {
      ordered.push(earlier);
      next += 1;
      earlier = loose[next];
    }
    ordered.push(candidate);
  }
  return [...ordered, ...loose.slice(next)];
}

function readme(input: {
  manifest: Omit<DebugSessionManifest, "files">;
  trace: readonly TraceRow[];
  notes: string;
  /** Every file but the manifest, README first; the manifest is named apart
      because its own size is settled after this text is. */
  files: readonly { name: string; bytes: number }[];
}): string {
  const { manifest, trace, notes, files } = input;
  const lines: string[] = [
    "# PayPal Emulator debugging session",
    "",
    `**${cell(manifest.trace.title)}**`,
    "",
    `Exported ${manifest.generatedAt} from PayPal Emulator ${manifest.paypalEmulator.version}. ` +
      `PayPal Emulator was using the ${manifest.paypalEmulator.modeLabel}` +
      (manifest.paypalEmulator.profile
        ? `, with the sandbox profile "${cell(manifest.paypalEmulator.profile)}".`
        : ", with no sandbox profile."),
    `The calls in this trace were answered by: ${manifest.trace.evidenceMode}. ${manifest.trace.recordedFrom}.`,
    "",
    "Every file here is plain JSON or Markdown: open it in any editor, PayPal Emulator does not need to be running. " +
      "Every record names its source. Records from the PayPal Emulator emulator are synthetic and are not PayPal sandbox evidence.",
    "",
    "## Reproduction notes",
    "",
    notes ? "See `notes.md`." : "None entered.",
    "",
    "## Trace",
    "",
  ];
  if (trace.length === 0) {
    lines.push("PayPal Emulator recorded no event for this journey.", "");
  } else {
    lines.push(
      "| # | At (ms) | Event | Request | Status | File |",
      "| - | - | - | - | - | - |",
    );
    for (const row of trace) {
      lines.push(
        `| ${row.position} | ${row.atMs} | ${cell(row.title)} | ${cell(row.request ?? "none")} | ${cell(row.status ?? "none")} | ${row.file ? `\`${row.file}\`` : "not exported"} |`,
      );
    }
    lines.push("");
  }
  lines.push("## Records", "");
  for (const record of manifest.records) {
    lines.push(
      `- ${cell(record.label)}. Source: ${EVIDENCE_SOURCE_LABEL[record.source]} ${record.file ? `File: \`${record.file}\`.` : "Not exported."}`,
    );
  }
  if (manifest.records.length === 0) lines.push("- None.");
  lines.push("", "## Omitted, truncated, or unavailable", "");
  if (manifest.omissions.length === 0) {
    lines.push("Nothing. Every record in the trace is here, whole.");
  } else {
    for (const omission of manifest.omissions) {
      lines.push(
        `- ${omission.kind}${omission.record ? ` (\`${omission.record}\`)` : ""}: ${omission.detail}`,
      );
    }
  }
  lines.push("", "## Redaction", "");
  for (const rule of manifest.redaction) lines.push(`- ${rule}`);
  lines.push("", "## Files", "");
  for (const [index, file] of files.entries()) {
    lines.push(
      `- \`${file.name}\` (${file.bytes.toLocaleString("en-US")} bytes)`,
    );
    if (index === 0) {
      lines.push(
        "- `manifest.json`: the same records, omissions and file list, with sizes, as JSON.",
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

// ─── The builder ─────────────────────────────────────────────────────────────

/**
 * Build the session. Pure: same sources in, same files out. The only place a
 * recorded value is read into the export, which is what makes the
 * allow-list an auditable claim.
 */
export function buildDebugSession(sources: DebugSessionSources): DebugSession {
  const { evidence } = sources;
  const journey = buildJourney(evidence);
  const excluded = new Set(sources.exclude);
  const omissions: SessionOmission[] = [];

  /* Calls and deliveries numbered in the order they happened, so the file
     names read as the trace does. */
  const requests = evidence.calls.map((call, index) =>
    requestCandidate(call, index + 1),
  );
  const webhooks = evidence.deliveries.map((delivery, index) =>
    webhookCandidate(delivery, index + 1, evidence.forwardUrl),
  );
  const resources = resourceCandidates(evidence);
  const timeline = traceOrder(journey, [...requests, ...webhooks]);
  /* Display order: the trace, then the snapshots. Keep order: the snapshots,
     which are small and describe the end state, then the trace in order, so
     a journey too big for the archive loses its last events and keeps the
     create it opens on (the rule lib/journey-store.ts bounds by). */
  const display = [...timeline, ...resources.candidates];
  const priority = [...resources.candidates, ...timeline];

  const notesTrimmed = sources.notes.trim();
  const notes = scrubPathAware(notesTrimmed.slice(0, MAX_NOTES_CHARACTERS));
  if (notesTrimmed.length > MAX_NOTES_CHARACTERS) {
    omissions.push({
      kind: "truncated",
      record: null,
      detail: `Reproduction notes cut from ${notesTrimmed.length.toLocaleString("en-US")} to ${MAX_NOTES_CHARACTERS.toLocaleString("en-US")} characters.`,
    });
  }

  const fitted = new Map(
    display.map((candidate) => [candidate.record.key, fitEntry(candidate)]),
  );
  const included = new Set(
    priority
      .filter((candidate) => !excluded.has(candidate.record.key))
      .map((candidate) => candidate.record.key),
  );

  const generatedStamp = sources.generatedAt.replace(/[:.]/g, "-");
  const source = sourceFor(evidence.session.source);
  const head = {
    format: DEBUG_SESSION_FORMAT,
    schemaVersion: DEBUG_SESSION_SCHEMA_VERSION,
    generatedAt: sources.generatedAt,
    paypalEmulator: {
      version: scrubPathAware(sources.version),
      mode: sources.mode,
      modeLabel: MODE_LABEL[sources.mode],
      profile: sources.profileLabel
        ? scrubPathAware(sources.profileLabel)
        : null,
    },
    trace: {
      id: scrubPathAware(journey.id),
      title: scrubPathAware(journey.title),
      root: journey.root
        ? {
            kind: journey.root.kind,
            id: scrubPathAware(journey.root.id),
            label: journey.root.label,
          }
        : null,
      recordedFrom: source.recordedFrom,
      evidenceMode: JOURNEY_MODE_LABEL[journey.mode],
      startedAt: journey.startedAt,
    },
    limits: {
      entryBytes: MAX_ENTRY_BYTES,
      archiveBytes: MAX_ARCHIVE_BYTES,
      notesCharacters: MAX_NOTES_CHARACTERS,
    },
    redaction: REDACTION_RULES,
  } as const;

  /* Assemble with the current selection; drop the lowest-priority record and
     reassemble while the whole is over the archive limit. Each pass only
     rebuilds the index files: every record's text was fitted once above. */
  for (;;) {
    const session = assemble();
    if (session.totalBytes <= MAX_ARCHIVE_BYTES) return session;
    const last = [...priority]
      .reverse()
      .find((candidate) => included.has(candidate.record.key));
    if (!last) return session;
    included.delete(last.record.key);
  }

  function assemble(): DebugSession {
    const records: SessionRecord[] = display.map((candidate) => ({
      ...candidate.record,
      file: included.has(candidate.record.key) ? candidate.file : null,
    }));
    const recordOmissions: SessionOmission[] = [];
    for (const candidate of display) {
      const key = candidate.record.key;
      if (excluded.has(key)) {
        recordOmissions.push({
          kind: "omitted",
          record: key,
          detail: "Left out of this export by the developer.",
        });
        continue;
      }
      if (!included.has(key)) {
        recordOmissions.push({
          kind: "omitted",
          record: key,
          detail: `Left out because the archive reached its ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toLocaleString("en-US")} MiB limit. Export it on its own, or leave other records out.`,
        });
        continue;
      }
      recordOmissions.push(...candidate.gaps, ...(fitted.get(key)?.cuts ?? []));
    }
    const allOmissions = [
      ...omissions,
      ...recordOmissions,
      ...resources.gaps,
      ...(evidence.calls.length === 0 && evidence.deliveries.length === 0
        ? [
            {
              kind: "unavailable" as const,
              record: null,
              detail:
                "PayPal Emulator holds no recorded call or delivery for this journey.",
            },
          ]
        : []),
    ];

    const trace = traceRows(journey, records);
    const traceFile = `${JSON.stringify(
      {
        title: head.trace.title,
        outcome: journey.steps.length > 0 ? journey.outcome : null,
        steps: journey.steps.map((step) => ({
          title: step.title,
          state: step.state,
        })),
        events: trace,
      },
      null,
      2,
    )}\n`;
    const recordFiles: SessionFile[] = display
      .filter((candidate) => included.has(candidate.record.key))
      .map((candidate) => {
        const text = fitted.get(candidate.record.key)?.text ?? "";
        return { name: candidate.file, bytes: utf8Bytes(text), text };
      });
    const extraFiles: SessionFile[] = [
      { name: "trace.json", bytes: utf8Bytes(traceFile), text: traceFile },
      ...(notes
        ? [
            {
              name: "notes.md",
              bytes: utf8Bytes(`# Reproduction notes\n\n${notes}\n`),
              text: `# Reproduction notes\n\n${notes}\n`,
            },
          ]
        : []),
      ...recordFiles,
    ];
    const manifestBase = {
      ...head,
      records,
      omissions: allOmissions,
    };
    /* The README lists itself too, so its own size is settled by a second
       pass: a byte count that changes the count's own digits is rare and the
       second pass absorbs it. */
    const listed = extraFiles.map(({ name, bytes }) => ({ name, bytes }));
    let readmeText = readme({
      manifest: manifestBase,
      trace,
      notes,
      files: [{ name: "README.md", bytes: 0 }, ...listed],
    });
    readmeText = readme({
      manifest: manifestBase,
      trace,
      notes,
      files: [{ name: "README.md", bytes: utf8Bytes(readmeText) }, ...listed],
    });
    const files = [
      { name: "README.md", bytes: utf8Bytes(readmeText) },
      ...listed,
    ];
    const manifest: DebugSessionManifest = { ...manifestBase, files };
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const all: SessionFile[] = [
      { name: "README.md", bytes: utf8Bytes(readmeText), text: readmeText },
      {
        name: "manifest.json",
        bytes: utf8Bytes(manifestText),
        text: manifestText,
      },
      ...extraFiles,
    ];
    return {
      folder: `paypal-emulator-session-${generatedStamp}`,
      manifest,
      files: all,
      totalBytes: all.reduce((sum, file) => sum + file.bytes, 0),
    };
  }
}
