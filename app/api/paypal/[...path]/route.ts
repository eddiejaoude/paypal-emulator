import { NextResponse } from "next/server";
import {
  getApiBase,
  getMockPublicUrl,
  getProxyBaseUrl,
  isOffline,
} from "@/lib/env";
import { rebaseLinkBytes, SANDBOX_LINK_ORIGINS } from "@/lib/proxy-links";
import { snapshotRefusal } from "@/lib/mode-copy";
import { sandboxSnapshotActive } from "@/lib/state-store";
import { addApiLog } from "@/lib/api-log-store";
import { apiHealthSamples } from "@/lib/health-history";
import { recordHealthSamples } from "@/lib/health-history-store";
import { activeRecordingId, noteFocusOrder } from "@/lib/journey-store";
import { extractResourceRefs } from "@/lib/request-correlation";
import { redactForStorage, TRUNCATED_SUFFIX } from "@/lib/redact";
import {
  verifyWebhookDelivery,
  POLL_TRANSMISSION_PREFIX,
} from "@/lib/emulator/signature";
import { eventBus, emitTransfer, REFRESH_UI } from "@/lib/event-bus";
import { forbiddenLocalControl } from "@/lib/request-origin";
import {
  FORWARD_REQUEST_HEADERS,
  LOG_ID_HEADER,
  ORIGIN_HEADER,
  parsePayPalEmulatorOrigin,
  recordedResponseHeaders,
} from "@/lib/proxy-headers";
import { CASSETTE_MISS_STATUS, cassetteMissBody } from "@/lib/cassette";
import {
  type CassetteHeaderValue,
  type Exchange,
  findRecording,
  getCassetteMode,
  isStrictReplay,
  keyFor,
  MalformedCassetteError,
  recordExchange,
  unreadableCassettes,
} from "@/lib/cassette-store";
import { nowIso } from "@/lib/now";
import {
  isTimeout,
  isUnexpectedRedirect,
  UPSTREAM_TIMEOUT_MS,
} from "@/lib/paypal-http";
import { insertPayment } from "@/lib/sync-store";
import { orderFromResponseBody } from "@/lib/order-mapping";
import {
  SCENARIO_HEADER,
  scenarioById,
  scenarioOperationFor,
} from "@/lib/sandbox-scenarios";
import { basicCredentials } from "@/lib/emulator/auth";
import { classifyClientId, type CredentialKind } from "@/lib/setup-credentials";

/**
 * Recording API proxy — point your app here instead of directly at PayPal:
 *
 *   PAYPAL_API_BASE=http://localhost:2999/api/paypal
 *
 * Every request is forwarded to the current target (the emulator offline,
 * the real PayPal sandbox otherwise) and recorded — method, path, status,
 * latency, bodies, and PayPal's debug_id — on the API Requests page. One
 * base URL works in every mode, so switching offline ↔ sandbox never
 * changes your app's config again.
 *
 * Bodies cross as BYTES. Only a textual content-type is decoded, and only for
 * the log; a QR code PNG or a multipart evidence upload reaches the target
 * with every byte intact and is recorded as a placeholder rather than mangled
 * into lossy UTF-8.
 *
 * The one rewrite is a JSON answer's API links (lib/proxy-links.ts, #1133):
 * the emulator mints them on /api/mock and PayPal on api.sandbox.paypal.com,
 * so a client that followed them would leave the proxy after its first call
 * and nothing after it would be recorded. They come back on this route's own
 * base instead, on both targets and on a cassette replay. The API Requests
 * row holds the answer as the caller got it; a cassette keeps the target's
 * bytes as they were, and is rebased again when it is replayed.
 *
 * Nothing credential-bearing is stored: recorded headers mask the caller's
 * Authorization value, and both bodies go through redactForStorage() — so a
 * token exchange through the proxy records `expires_in` and `scope`, not the
 * nine-hour bearer token it just minted.
 *
 * Cassette mode adds record/replay on top of that recording (lib/cassette.ts):
 * recording a sandbox session writes every exchange to a file, and replaying it
 * offline answers from that file — a miss falls through to the emulator, or is
 * refused with a 599 PAYPAL_EMULATOR_CASSETTE_MISS when strict replay is on.
 *
 * Local-only like everything else: the tunnel host gate 404s this route, and
 * a request carrying a non-loopback `Origin` is refused — that Origin means a
 * browser page sent it, and CORS gates reading the answer, not making the
 * call. Server-side clients send no Origin at all.
 */

export const runtime = "nodejs";

const MAX_REQUEST_BODY_STORED = 10_000;
const MAX_RESPONSE_BODY_STORED = 20_000;

/**
 * The proxy is a debugging tap, not an upload service. The same 1MB ceiling
 * the webhook route puts on inbound deliveries: far above any legitimate
 * PayPal payload, and it stops one runaway request from buffering the whole
 * of a local process's memory here.
 */
const MAX_REQUEST_BODY_BYTES = 1_000_000;

/** Response headers worth passing back to the caller. */
const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "paypal-debug-id",
  "retry-after",
  "x-paypal-emulator-idempotent-replay",
];

/**
 * The Orders v2 calls whose answer IS an order: create, capture, authorize.
 * Matched against the normalized path (no leading slash, no query), so
 * `v2/checkout/orders` and `v2/checkout/orders/5O190127TN364715T/capture`
 * both hit and a GET-by-id or a patch does not — a read tells PayPal Emulator nothing
 * it was not already told when the order was written.
 */
const ORDER_WRITE_PATH =
  /^v2\/checkout\/orders(?:\/[^/]+\/(?:capture|authorize))?$/;

/**
 * The create-order call alone: `POST v2/checkout/orders` with no id suffix.
 * The one whose answer mints a NEW order id, which is the focus a recording
 * follows. Capture and authorize name an order that already exists, so they
 * are not where a recording's root is decided (noteFocusOrder in
 * lib/journey-store.ts, and firstCreatedOrderId, which reads the same
 * create-only evidence in memory).
 */
const CREATE_ORDER_PATH = /^v2\/checkout\/orders$/;

/** The OAuth token exchange, the one call whose Basic pair is classified. */
const TOKEN_EXCHANGE_PATH = /^v1\/oauth2\/token\/?$/;

/**
 * What kind of client id the developer's own token exchange sent (#1192),
 * or undefined for every other call. Only the CLASS leaves this function:
 * the decoded pair goes out of scope here, and neither half is logged,
 * stored, returned or put in an error. A call PayPal Emulator sent itself
 * (`origin`), any other path, a Bearer call and a header that does not
 * parse get no stamp.
 */
function developerCredentialKind(
  req: Request,
  path: string,
  origin: string | undefined,
): CredentialKind | undefined {
  if (origin || req.method !== "POST" || !TOKEN_EXCHANGE_PATH.test(path)) {
    return undefined;
  }
  const pair = basicCredentials(req.headers);
  return pair ? classifyClientId(pair.clientId) : undefined;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}${TRUNCATED_SUFFIX}` : text;
}

/**
 * Names the cassette-directory entries replay could not read, on the answer
 * that request got.
 *
 * #254: a dangling symlink beside the cassettes used to throw ENOENT out of
 * the index build, and every replay-mode request answered 500. It is skipped
 * now, which keeps replay serving — but skipping alone would leave the
 * developer holding a file nothing mentions. lib/cassette-store.ts warns once
 * per index load; this header repeats it per answer, so `curl -i` names the
 * file to delete without anyone reading the server's terminal.
 */
function noteUnreadableCassettes(headers: Record<string, string>): void {
  const unreadable = unreadableCassettes();
  if (unreadable.length === 0) return;
  headers["x-paypal-emulator-cassette-unreadable"] = unreadable.join(", ");
}

function setCassetteHeader(
  headers: Record<string, string>,
  value: CassetteHeaderValue,
): void {
  headers["x-paypal-emulator-cassette"] = value;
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

/**
 * Read the request body as bytes with the cap enforced BEFORE buffering: a
 * declared Content-Length over the limit is rejected without reading at all,
 * and a chunked body is abandoned mid-stream the moment it exceeds the cap.
 * Returns null when over the limit.
 */
async function readBodyCapped(
  req: Request,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;

  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

/** The media type alone: "application/json; charset=utf-8" → "application/json". */
function mediaType(contentType: string | null): string {
  return (contentType?.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * The body as the log should hold it. Text is decoded; anything else is
 * described, because a PNG forced through a UTF-8 decoder is neither
 * readable nor recoverable — and the bytes the target got were fine.
 */
function bodyForLog(bytes: Uint8Array, contentType: string | null): string {
  if (bytes.byteLength === 0) return "";
  const type = mediaType(contentType);
  const textual =
    type === "application/json" ||
    type === "application/x-www-form-urlencoded" ||
    type.endsWith("+json") ||
    type.startsWith("text/");
  if (textual) return new TextDecoder().decode(bytes);
  return `<binary ${type || "unknown type"}, ${bytes.byteLength} bytes>`;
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

async function handle(req: Request): Promise<Response> {
  // Only this machine, or a host listed in PAYPAL_EMULATOR_TRUSTED_HOSTS
  // (#1186), may spend PayPal Emulator's sandbox token through the proxy: any
  // other Host or a Cloudflare edge header is refused here and not only in proxy.ts, so a regression there cannot publish it at the tunnel
  // URL (#944). And a browser page the developer visited must not be able to
  // drive PayPal (or the emulator) through the proxy. The Origin header is
  // not forwarded to the target, so this is the only place the check can
  // happen.
  const forbidden = forbiddenLocalControl(req, "API proxy");
  if (forbidden) return forbidden;

  // The sandbox snapshot (#292) forwards nothing and records nothing: a
  // proxied call would reach PayPal, and its api_logs row (and any observed
  // order) would be written into the very file the snapshot shows. Before
  // the body is read, like the Origin gate, because nothing below may run.
  if (sandboxSnapshotActive()) {
    return NextResponse.json(
      {
        name: "PAYPAL_EMULATOR_SANDBOX_SNAPSHOT",
        message: snapshotRefusal("The recording proxy"),
      },
      { status: 409 },
    );
  }

  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/paypal\/?/, "");
  const pathWithQuery = `/${path}${url.search}`;

  const target = (await isOffline()) ? "emulator" : "sandbox";
  const apiBase = await getApiBase();
  const targetUrl = `${apiBase}/${path}${url.search}`;

  /**
   * Every base a target mints its API links on: the emulator's public URL,
   * the base this call is forwarded to (which covers a loopback
   * PAYPAL_EMULATOR_PAYPAL_API_BASE stand-in) and the hosts PayPal's sandbox
   * answers with. One list on either target, because a cassette replayed
   * offline carries the sandbox's links.
   */
  const linkBases = [getMockPublicUrl(), apiBase, ...SANDBOX_LINK_ORIGINS];
  /** An answer's bytes as the caller gets them: a JSON body's API links on the proxy's base. */
  const forCaller = (
    bytes: Uint8Array<ArrayBuffer>,
    contentType: string | null,
  ): Uint8Array<ArrayBuffer> =>
    mediaType(contentType) === "application/json"
      ? rebaseLinkBytes(bytes, linkBases, getProxyBaseUrl())
      : bytes;

  /**
   * The recording session that is open right now, resolved ONCE per proxied
   * request and stamped onto every row `record()` writes below (#444).
   *
   * PayPal Emulator's own id, and PayPal Emulator's alone: it is not in
   * FORWARD_REQUEST_HEADERS and must never be added there. PayPal is never
   * told which local recording a developer happens to be making.
   *
   * A store that cannot answer leaves the stamp ABSENT rather than failing
   * the developer's request: the call is still forwarded and still recorded,
   * it is simply not claimed by a journey. Recording is an observation of
   * the request, so it must never be what breaks it — the same trade the
   * observed-order write below makes.
   */
  const sessionId = await activeRecordingId().catch(() => null);

  /** The row every `record()` below writes, named on the answer too. */
  const logId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  /**
   * The API Explorer test scenario this call was sent under (#351), from
   * PayPal Emulator's own `x-paypal-emulator-scenario` header. Like the session id it is
   * PayPal Emulator's alone: not in FORWARD_REQUEST_HEADERS, so PayPal never sees it.
   *
   * Recorded only when it names a scenario that applies to THIS method and
   * path. The header can arrive from any local caller, and a row labelled
   * "declined card" on a call that never carried one is a record that lies.
   */
  const scenarioHeader = req.headers.get(SCENARIO_HEADER);
  const scenario = scenarioHeader ? scenarioById(scenarioHeader) : null;
  const scenarioId =
    scenario && scenarioOperationFor(scenario, req.method, `/${path}`)
      ? scenario.id
      : undefined;
  /**
   * Which sender inside PayPal Emulator made this call, from `x-paypal-emulator-origin`
   * (#1052): the API Explorer, a replay, a workflow run, a Test Lab scenario
   * or the example store. Absent for the developer's app, which sends no such
   * header. PayPal Emulator's alone like the two stamps above, and a value outside
   * PAYPAL_EMULATOR_ORIGINS is not recorded.
   */
  const origin = parsePayPalEmulatorOrigin(req.headers.get(ORIGIN_HEADER));
  const credentialKind = developerCredentialKind(req, path, origin);

  /** Set once the body has been read — every recording below reads it. */
  let requestLogBody = "";

  /**
   * The single way this route records anything: same id, same masked headers,
   * same redaction pass, same UI nudge, whatever the outcome was.
   */
  const record = async (outcome: {
    status: number;
    durationMs: number;
    responseBody: string;
    debugId?: string;
    /** Overrides the request's target — the poll-verify answer is PayPal Emulator's. */
    target?: string;
    /**
     * The target's own round trip, set only where the proxy made one and got
     * an answer. It is the latency the health history's percentiles read
     * (#353); a call PayPal Emulator answered itself has no round trip to report.
     */
    targetMs?: number;
    /**
     * The headers this answer goes back to the caller with, exactly as the
     * branch hands them to its Response (#1220). Required, so no branch can
     * record without answering for them; filtered to
     * RECORDED_RESPONSE_HEADERS on the way into the row, which is also what
     * keeps LOG_ID_HEADER out of the row it names.
     */
    responseHeaders: Record<string, string>;
  }): Promise<void> => {
    const redacted = redactForStorage({
      path: pathWithQuery,
      requestBody: requestLogBody,
      responseBody: outcome.responseBody,
    });
    // Extracted from the WHOLE redacted answer, before the storage
    // truncation below. A Transaction Search page runs to tens of kilobytes
    // and the stored copy stops mid-string, so JSON.parse of it fails and
    // the ids in it are lost rather than partly kept (found in review).
    // Read once here because the focus stamp below reads the same order id.
    const resourceRefs = extractResourceRefs({
      path: pathWithQuery,
      responseBody: redacted.responseBody,
    });
    const createdAt = nowIso();
    // The copy the log stores, and the copy the health history classifies:
    // the same string, so a call's counted class and the class a later read
    // of its row gives can never disagree.
    const storedResponseBody = truncate(
      redacted.responseBody,
      MAX_RESPONSE_BODY_STORED,
    );
    await addApiLog({
      id: logId,
      method: req.method,
      path: pathWithQuery,
      status: outcome.status,
      durationMs: outcome.durationMs,
      target: outcome.target ?? target,
      debugId: outcome.debugId,
      // The caller's own idempotency key, stored in a column of its own so
      // "which calls carried this id" is an indexed lookup rather than a
      // LIKE over the stored header blob. Sent as-is or not at all: a
      // request with no header records none, never a placeholder, because a
      // placeholder is a value a later reader would match on (issue #283
      // item 14). Trimmed only, never truncated — an id cut short is a
      // different id.
      //
      // ONE log write covers both targets: this route records the forward
      // whether it went to the sandbox or, offline, to the emulator behind
      // /api/mock. The emulator route deliberately does not record — direct
      // calls to it skip the log by design (app/docs/api-proxy/page.mdx) and
      // PayPal Emulator's own sync traffic dials it — so a write there would double
      // every proxied offline call and log PayPal Emulator's own calls as the
      // developer's.
      requestId: req.headers.get("paypal-request-id")?.trim() || undefined,
      // The recording this call belongs to, resolved above. Spread rather
      // than written as `undefined`, so a call recorded with no recording
      // open stores NULL: the absence is the answer (#444).
      ...(sessionId ? { sessionId } : {}),
      ...(scenarioId ? { scenarioId } : {}),
      ...(origin ? { origin } : {}),
      // A cassette answer is a recording, not the target this exchange was
      // meant for, so it carries no stamp and can never raise the hint.
      ...(credentialKind && (outcome.target ?? target) !== "cassette"
        ? { credentialKind }
        : {}),
      requestHeaders: redactedHeaders(req),
      responseHeaders: recordedResponseHeaders(outcome.responseHeaders),
      requestBody: truncate(redacted.requestBody, MAX_REQUEST_BODY_STORED),
      responseBody: storedResponseBody,
      resourceRefs,
      createdAt,
    }).catch(() => undefined);
    // The health history counts what the developer's app did through the
    // proxy (#353), so a call PayPal Emulator sent itself adds no sample, the same
    // way its credential test never does (#1052). The row above is still
    // written: the call happened and the log is where it is inspected.
    if (!origin) {
      await recordHealthSamples(
        apiHealthSamples({
          at: createdAt,
          status: outcome.status,
          responseBody: storedResponseBody,
          ...(outcome.targetMs === undefined
            ? {}
            : { targetMs: outcome.targetMs }),
        }),
      );
    }

    // An order PayPal Emulator watched pass through on its way back to the developer's
    // app is real, and Transaction Search will not report it for hours yet —
    // so it is stored as an OBSERVATION (types/index.ts, PaymentSource)
    // rather than as ledger money, and superseded once the reporting row
    // arrives. No extra PayPal call: the answer already in hand is the order.
    //
    // Sandbox only. Offline the emulator writes its own rows, and a cassette
    // replay is an offline answer too, so the mode's target gates both.
    if (
      target !== "emulator" &&
      outcome.status >= 200 &&
      outcome.status < 300 &&
      req.method === "POST" &&
      ORDER_WRITE_PATH.test(path)
    ) {
      // A truncated body, a PayPal error object, a non-JSON answer or a
      // minimal create (no amount, so nothing to store) maps to null rather
      // than throwing, and a failed write leaves the developer's request
      // exactly as it was: it has already succeeded, and observing it must
      // never be what breaks it. Silent is a different thing from harmless,
      // though. A server started before the payments table grew its source
      // column fails right here, and without this line the docs promise a
      // row, the API log shows the call, and nothing says where the row went.
      const order = orderFromResponseBody(outcome.responseBody);
      if (order) {
        try {
          await insertPayment(order, "proxy");
        } catch (error) {
          // Named with its remedy, because the failure this exists for has
          // one and it is not obvious: `ensureSchema` runs once per
          // environment file per process, so a server that was already
          // running when the payments table gained a column answers
          // "no such column" until it is restarted. Without the sentence
          // the docs promise a row, the API log shows the call, and nothing
          // says where the row went.
          console.warn(
            `[paypal-emulator] could not record observed order ${order.id} from ` +
              `${req.method} ${pathWithQuery}. If this names a missing ` +
              `column, restart PayPal Emulator: the schema is applied once per ` +
              `process.`,
            error,
          );
        }
      }
    }

    // The focus a recording follows, stamped at INGEST the first time a
    // create order call answers on the proxy (#444 review). Done here, where
    // the answer is already parsed, so buildJourneyFor stays read-only: a
    // render reports the focus rather than writing it. Gated on the session
    // this call was stamped with (noteFocusOrder only touches the OPEN
    // recording that carries this id) and on the create endpoint, the same
    // create-only evidence firstCreatedOrderId derives in memory. NOT gated
    // by target: an offline recording's create goes through the emulator
    // too, so unlike the observed-order write above this must fire either
    // way. The order id is read from the extracted refs rather than
    // orderFromResponseBody, because a minimal create carries an id but no
    // amount and so maps to no payment row. A failed stamp leaves the
    // request untouched, the same trade every recording write here makes.
    if (
      sessionId &&
      req.method === "POST" &&
      outcome.status >= 200 &&
      outcome.status < 300 &&
      CREATE_ORDER_PATH.test(path)
    ) {
      const createdOrderId = resourceRefs.find(
        (ref) => ref.kind === "order" && ref.source === "response",
      )?.id;
      if (createdOrderId) {
        await noteFocusOrder(sessionId, createdOrderId).catch(() => undefined);
      }
    }

    eventBus.emit(REFRESH_UI);

    // The typed half of the same nudge (#523): the generic frame above
    // still drives the refresh; this one says WHAT moved — a call from the
    // developer's app out through the proxy — so listeners can paint the
    // transfer rather than re-reading to find it.
    emitTransfer({
      kind: "api-request",
      direction: "outbound",
      outcome: outcome.status >= 200 && outcome.status < 400 ? "ok" : "failed",
    });
  };

  // Forward the request as-is (selected headers only, no hop-by-hop noise).
  // content-length is deliberately absent: fetch derives it from the body we
  // hand it, so it can never disagree with the bytes actually sent.
  const forwardHeaders: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) forwardHeaders[name] = value;
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const requestBytes = hasBody
    ? await readBodyCapped(req, MAX_REQUEST_BODY_BYTES)
    : new ArrayBuffer(0);
  if (requestBytes === null) {
    const message = `Request body exceeds the proxy's ${MAX_REQUEST_BODY_BYTES}-byte limit`;
    requestLogBody = "<request body over the proxy limit, not stored>";
    const responseBody = JSON.stringify({
      name: "PAYPAL_EMULATOR_PAYLOAD_TOO_LARGE",
      message,
    });
    const headers = {
      "content-type": "application/json",
      [LOG_ID_HEADER]: logId,
    };
    await record({
      status: 413,
      durationMs: 0,
      responseBody,
      responseHeaders: headers,
    });
    return new NextResponse(responseBody, { status: 413, headers });
  }
  requestLogBody = bodyForLog(
    new Uint8Array(requestBytes),
    req.headers.get("content-type"),
  );

  // Poll-mode verification: PayPal never delivered a polled event, so PayPal
  // cannot verify it — but PayPal Emulator signed the forward, so PayPal Emulator can. When a
  // verify-webhook-signature call carries a PAYPAL-EMULATOR-POLL- transmission id,
  // answer it locally (real HMAC check — tampering still FAILs) instead of
  // forwarding a doomed request to PayPal. Every other verification passes
  // through untouched. The x-paypal-emulator-verified-by header makes this explicit.
  if (
    req.method === "POST" &&
    path === "v1/notifications/verify-webhook-signature"
  ) {
    // The one branch that needs the body as text for its own sake rather than
    // for the log, so it is the one branch that decodes whatever the type.
    const requestText = new TextDecoder().decode(requestBytes);
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(requestText) as Record<string, unknown>;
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
      const headers = {
        "content-type": "application/json",
        "x-paypal-emulator-verified-by": "paypal-emulator-poll-signature",
        [LOG_ID_HEADER]: logId,
      };
      await record({
        status: 200,
        durationMs: 0,
        responseBody,
        // Verified by PayPal Emulator's signing contract, not by the mode's target
        target: "emulator",
        responseHeaders: headers,
      });
      return new NextResponse(responseBody, { status: 200, headers });
    }
  }

  // ── Cassette: replay before the call, record after it ────────────────────
  //
  // Replay is offline-only and record is real-target-only, so the two never
  // contend: offline serves what a sandbox session recorded, and a cassette
  // miss simply falls through to the emulator below — unless strict replay is
  // on, in which case an unrecorded call is refused rather than answered by a
  // different implementation (that is the CI contract).
  //
  // A hit is the NEXT unconsumed take of that key, not "the" recording: a
  // polled call recorded PENDING then COMPLETED replays in that order, and an
  // exhausted sequence keeps serving its last take (#283 item 3). The lookup
  // therefore advances a cursor, so it runs once per request and its result is
  // reused below rather than re-read.
  const cassetteMode = await getCassetteMode();
  const exchange: Exchange = {
    method: req.method,
    path: pathWithQuery,
    requestBytes: new Uint8Array(requestBytes),
    contentType: req.headers.get("content-type"),
  };
  const cassetteKey = cassetteMode === "off" ? "" : keyFor(exchange);
  const replaying = cassetteMode === "replay" && target === "emulator";
  if (replaying) {
    const hit = findRecording(cassetteKey);
    if (hit) {
      const contentType = hit.headers["content-type"] ?? null;
      const bytes = forCaller(
        hit.encoding === "base64"
          ? Buffer.from(hit.body, "base64")
          : new TextEncoder().encode(hit.body),
        contentType,
      );
      const replayBody = bodyForLog(bytes, contentType);
      const headers: Record<string, string> = { ...hit.headers };
      setCassetteHeader(headers, "replay");
      noteUnreadableCassettes(headers);
      headers[LOG_ID_HEADER] = logId;
      await record({
        status: hit.status,
        durationMs: 0,
        responseBody: replayBody,
        debugId: hit.headers["paypal-debug-id"],
        // Not the emulator: this answer came off a recording, and the
        // Requests page must say so.
        target: "cassette",
        responseHeaders: headers,
      });
      if (hit.status === 204 || bytes.byteLength === 0) {
        return new NextResponse(null, { status: hit.status, headers });
      }
      return new NextResponse(bytes, { status: hit.status, headers });
    }
    if (await isStrictReplay()) {
      const responseBody = JSON.stringify(
        cassetteMissBody({
          method: req.method,
          path: pathWithQuery,
          key: cassetteKey,
        }),
      );
      const headers: Record<string, string> = {
        "content-type": "application/json",
        [LOG_ID_HEADER]: logId,
      };
      setCassetteHeader(headers, "miss");
      noteUnreadableCassettes(headers);
      await record({
        status: CASSETTE_MISS_STATUS,
        durationMs: 0,
        responseBody,
        target: "cassette",
        responseHeaders: headers,
      });
      return new NextResponse(responseBody, {
        status: CASSETTE_MISS_STATUS,
        headers,
      });
    }
  }

  // The clock starts and stops around the forward and nothing else, so the
  // figure the Requests page shows is the target's own round trip. PayPal Emulator's
  // writes (the API log row, and the observed order above) happen inside
  // `record` after the stop and are deliberately NOT in it: a developer
  // reads this number to judge PayPal, and folding local SQLite writes into
  // it would make a slow answer and a slow disk look the same. The Requests
  // page says so in its header, so the exclusion is stated where it is read
  // rather than only here (#339).
  const start = Date.now();
  let res: Response;
  let responseBuffer: ArrayBuffer;
  try {
    res = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      ...(requestBytes.byteLength > 0 ? { body: requestBytes } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      // Same fence as the PayPal client (lib/paypal-http.ts): a redirect is a
      // FAILURE, not a hop. targetUrl is built from getApiBase(), so a
      // loopback PAYPAL_EMULATOR_PAYPAL_API_BASE stand-in answering 307 could send the
      // developer's request — and the Requests-page row that claims to
      // describe it — to a host PayPal Emulator was never pointed at. Undici drops the
      // caller's Authorization cross-origin, so the hop would arrive
      // unauthenticated; refusing it is both safer and honest about where the
      // call went.
      redirect: "error",
    });
    responseBuffer = await res.arrayBuffer();
  } catch (err) {
    // Recorded and surfaced as a 502 either way. A refused redirect is the
    // target misbehaving rather than the network failing, and undici reports
    // both as "fetch failed" — so it is named instead of reaching the
    // developer as an unexplained gateway error.
    const refusedRedirect = isUnexpectedRedirect(err);
    const message = isTimeout(err)
      ? `Target did not answer within ${UPSTREAM_TIMEOUT_MS / 1000}s`
      : refusedRedirect
        ? `Target answered ${targetUrl} with a redirect, which the proxy ` +
          `refuses to follow: the request would leave the configured PayPal ` +
          `API base, and its credentials would be stripped on the way`
        : err instanceof Error
          ? err.message
          : "Network error";
    // The proxy's own answer, so none of PayPal's headers are on it: the
    // row records exactly the header object the answer is built with.
    const headers = { [LOG_ID_HEADER]: logId };
    await record({
      status: 0,
      durationMs: Date.now() - start,
      responseBody: message,
      responseHeaders: headers,
    });
    return NextResponse.json(
      {
        name: refusedRedirect
          ? "PAYPAL_EMULATOR_PROXY_REDIRECT_REFUSED"
          : "PAYPAL_EMULATOR_PROXY_ERROR",
        message,
      },
      { status: 502, headers },
    );
  }
  const durationMs = Date.now() - start;

  const answerBytes = forCaller(
    new Uint8Array(responseBuffer),
    res.headers.get("content-type"),
  );
  const responseLogBody = bodyForLog(
    answerBytes,
    res.headers.get("content-type"),
  );
  const responseHeaders: Record<string, string> = {};
  for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
    const value = res.headers.get(name);
    if (value) responseHeaders[name] = value;
  }
  responseHeaders[LOG_ID_HEADER] = logId;

  // A miss that fell through to the emulator is still an answer built in
  // replay mode, so it names the unreadable entries too: the request that
  // exposes the bad file is as likely to be a miss as a hit.
  if (replaying) noteUnreadableCassettes(responseHeaders);

  // Recording is only meaningful against a real account: what makes a cassette
  // worth having is that it holds PayPal's own answers, not the emulator's.
  //
  // Before `record()` rather than after it (#1220): the row stores the
  // answer's headers, and the cassette outcome is one of them, so the row
  // can only carry the final outcome once the cassette write has decided it.
  // `durationMs` was measured above, so the clock still stops at the
  // target's answer and the cassette write is no more in it than the log is.
  if (cassetteMode === "record" && target !== "emulator") {
    const outcome = await recordExchange({
      exchange,
      key: cassetteKey,
      status: res.status,
      headers: responseHeaders,
      responseBytes: new Uint8Array(responseBuffer),
      responseContentType: res.headers.get("content-type"),
      environment: target,
    }).catch((error: unknown) => {
      if (!(error instanceof MalformedCassetteError)) {
        const message =
          error instanceof Error
            ? error.message
            : "PayPal Emulator could not record the cassette exchange.";
        const cause =
          error instanceof Error && "cause" in error ? error.cause : error;
        console.error(`[paypal-emulator] ${message}`, cause);
        return "error-recording" as const;
      }
      const message = `[paypal-emulator] ${error.message}`;
      if ("cause" in error) console.warn(message, error.cause);
      else console.warn(message);
      return "error-malformed" as const;
    });
    setCassetteHeader(responseHeaders, outcome);
  }

  await record({
    status: res.status,
    durationMs,
    targetMs: durationMs,
    responseBody: responseLogBody,
    debugId: extractDebugId(responseLogBody, res),
    responseHeaders,
  });

  if (res.status === 204 || answerBytes.byteLength === 0) {
    return new NextResponse(null, {
      status: res.status,
      headers: responseHeaders,
    });
  }
  // The target's bytes with only their API links rebased (forCaller above).
  return new NextResponse(answerBytes, {
    status: res.status,
    headers: responseHeaders,
  });
}

export async function GET(req: Request): Promise<Response> {
  return handle(req);
}
export async function POST(req: Request): Promise<Response> {
  return handle(req);
}
export async function PUT(req: Request): Promise<Response> {
  return handle(req);
}
export async function PATCH(req: Request): Promise<Response> {
  return handle(req);
}
export async function DELETE(req: Request): Promise<Response> {
  return handle(req);
}
