"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import type { ApiLogEntry } from "@/lib/api-log-store";
import {
  apiLogFilterHref,
  apiLogFilterParams,
  hasApiLogFilter,
  isIdOnlyFilter,
  REQUESTS_PATH,
  type ApiLogFilter,
} from "@/lib/request-filters";
import {
  isPaymentRecordKind,
  NO_CALLS_FOR_ID,
  NO_TIMELINE_SHORT,
  PAYMENT_SEARCH_LABEL,
  paymentSearchHref,
  resourceRefKey,
  compareWithEmulatorHref,
  RESOURCE_KIND_LABELS,
  RESOURCE_SOURCE_LABELS,
  type ResourceRef,
} from "@/lib/request-correlation";
import { scenarioById, scenarioOperationFor } from "@/lib/sandbox-scenarios";
import {
  RECORDED_ORIGIN_LABELS,
  VERIFICATION_REASON_HEADER,
} from "@/lib/proxy-headers";
import {
  isVerificationFailureReason,
  VERIFICATION_FAILURE_TEXT,
} from "@/lib/webhook-policy";
import type { AuthAssertionClaims } from "@/lib/redact";
import { buildCurlCommand } from "@/lib/curl";
import { buildHar, exportFileName } from "@/lib/har";
import { buildPostmanCollection } from "@/lib/postman";
import {
  CONNECTION_TEST_LOG_ID_PREFIX,
  ERROR_INBOX_HREF,
} from "@/lib/error-groups";
import {
  explainPayPalError,
  linksSandboxStatus,
  PAYMENTS_V1_UPGRADE_GUIDE,
  showsLegacyPaymentsV1Chip,
} from "@/lib/paypal-errors";
import { chipStyles } from "@/components/ui/badge";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import {
  ErrorExplanationCard,
  SandboxStatusLink,
} from "@/components/dashboard/error-explanation-card";
import { CheckPayPalStatusButton } from "@/components/dashboard/check-paypal-status";
import { methodStyle } from "@/components/dashboard/request-styles";
import { EnvironmentChip } from "@/components/ui/environment-chip";
import { InspectJourneyLink } from "@/components/dashboard/inspect-journey-link";
import {
  formatHeaderLines,
  isTokenExchange,
  REPLAY_METHODS,
} from "@/lib/replay";
import { replayRecordedRequest } from "@/app/actions/requests";
import { useTimeout } from "@/lib/use-timeout";
import { ARRIVAL_FEEDBACK_MS } from "@/lib/motion";
import { IconChevron } from "@/components/ui/icons";
import { Button, ButtonLink } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { EmptyRow } from "@/components/ui/empty-state";
import { AddToWorkflow } from "@/components/dashboard/workflows/add-to-workflow";
import { FIELD_CLASS, Input } from "@/components/ui/input";
import { JsonBlock } from "@/components/ui/json-view";
import { RovingRow, RovingRowsProvider } from "@/components/ui/roving-rows";
import { Select } from "@/components/ui/select";
import { useServerAction } from "@/components/ui/use-server-action";
import { SectionLabel } from "@/components/ui/section-label";
import { Pagination } from "@/components/ui/pagination";

/**
 * Loaded when "Show code" is first pressed on a row: the SDK operation model
 * it renders from is 29 kB gzipped, and most visits never ask for code.
 */
const GeneratedCode = dynamic(
  () =>
    import("@/components/dashboard/generated-code").then(
      (mod) => mod.GeneratedCode,
    ),
  {
    loading: () => (
      <p role="status" className="text-xs text-zinc-400">
        Loading the generated code…
      </p>
    ),
  },
);

/**
 * The origin the recorded paths hang off. `window` is absent during the
 * server render pass, so the dev-port fallback is what a server render would
 * produce — but it never reaches the user. The callers build clipboard text
 * and downloads, never markup: a row a `?log=` link expands is rendered on
 * the server, but its copy buttons only read their text when clicked, after
 * hydration, when this answers with the real origin.
 */
function proxyOrigin(): string {
  return typeof window !== "undefined"
    ? window.location.origin
    : "http://localhost:2999";
}

/**
 * Rebuild a recorded request as a runnable curl command against the proxy.
 * The stored Authorization value is redacted, so the command reads the token
 * from $PAYPAL_ACCESS_TOKEN (or, for the token exchange's Basic credential,
 * $PAYPAL_CLIENT_ID and $PAYPAL_CLIENT_SECRET), which the shell expands —
 * safe to paste anywhere.
 */
function curlFor(log: ApiLogEntry): string {
  return buildCurlCommand({
    method: log.method,
    url: `${proxyOrigin()}/api/paypal${log.path}`,
    headers: log.requestHeaders,
    body: log.requestBody || undefined,
  });
}

/**
 * The absolute link to one recorded call: `?log=<id>`, which narrows the
 * list to that call and opens it. Absolute because it is for pasting into
 * another tab, a chat or an issue.
 */
function logLink(log: ApiLogEntry): string {
  return `${proxyOrigin()}${apiLogFilterHref({ log: log.id })}`;
}

/** Save `text` as a file, the way the diagnostic bundle does (#84). */
function download(fileName: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * How long a row introduced by a prop update keeps its arrival tint. Reduced
 * motion keeps the same state change without transitioning between colours.
 */

/** `freshIds` at rest: one shared empty Set, so clearing it never re-renders. */
const NO_FRESH: ReadonlySet<string> = new Set();

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * Plain-language explanation of a failed request, rendered under the
 * response body: what the error means, the likely cause, and the fix —
 * so deciphering INSTRUMENT_DECLINED never needs a search engine. A sandbox
 * call PayPal did not answer, or answered with a 5xx, links PayPal's status
 * page once, after every card: it is a fact about the call, not about any
 * one identifier its body named (#1033).
 */
function ErrorExplainer({ log }: { log: ApiLogEntry }) {
  const explanations = explainPayPalError(log.status, log.responseBody, {
    path: log.path,
    target: log.target,
    credentialKind: log.credentialKind,
  });
  if (explanations.length === 0) return null;

  return (
    <section>
      <SectionLabel as="p" className="mb-1.5">
        What this error means
      </SectionLabel>
      <div className="space-y-2">
        {explanations.map((e) => (
          <ErrorExplanationCard key={e.code} explanation={e} />
        ))}
      </div>
      {linksSandboxStatus(log.target, log.status) && (
        <div className="mt-2">
          <SandboxStatusLink />
          <CheckPayPalStatusButton />
        </div>
      )}
    </section>
  );
}

function Body({ title, text }: { title: string; text: string }) {
  if (!text) return null;
  return (
    <section>
      <div className="mb-1.5 flex items-center justify-between">
        <SectionLabel as="p">{title}</SectionLabel>
        <CopyButton text={text} label="Copy" />
      </div>
      <JsonBlock
        text={pretty(text)}
        label={title}
        className="max-h-64 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs"
      />
    </section>
  );
}

/**
 * The answer's headers the row recorded (#1220), in the request headers'
 * style. Two absences read differently: `{}` is an answer that carried none
 * of the recorded headers, and no field at all is a row written without
 * them, either before PayPal Emulator kept them or by its own credential
 * check, which reads PayPal's answer through its HTTP client rather than
 * the proxy.
 */
function ResponseHeaders({ log }: { log: ApiLogEntry }) {
  const text = log.responseHeaders
    ? Object.entries(log.responseHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n") || "(none of the recorded headers were sent)"
    : log.id.startsWith(CONNECTION_TEST_LOG_ID_PREFIX)
      ? "Not recorded: PayPal Emulator's own credential checks do not store response headers."
      : "Not recorded: this call was logged before PayPal Emulator stored response headers.";
  return (
    <section>
      <SectionLabel as="p" className="mb-1.5">
        Response headers
      </SectionLabel>
      <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
        {text}
      </pre>
    </section>
  );
}

/**
 * Why a verify-webhook-signature call answered FAILURE (#1268), from the
 * reason header the row recorded: the header is listed with the others
 * above, and this says what it means. Nothing for any other row, or for a
 * code this build does not know.
 */
function VerificationReason({ log }: { log: ApiLogEntry }) {
  const code = log.responseHeaders?.[VERIFICATION_REASON_HEADER] ?? "";
  if (!isVerificationFailureReason(code)) return null;
  return (
    <p className="text-xs text-zinc-300" data-testid="verification-reason">
      <span className="font-medium text-red-300">Why FAILURE:</span>{" "}
      {VERIFICATION_FAILURE_TEXT[code]}
    </p>
  );
}

/** Where the proxy's forwarded-header list, and what it drops, is explained. */
const FORWARDED_HEADERS_DOCS = "/docs/api-proxy#forwarded-headers";

/**
 * The sentence a recorded `PayPal-Auth-Assertion` reads as (#1243): the
 * merchant it named, who issued it, and whether it was signed. Only the
 * claims the recorder kept are here; the token never left the proxy.
 */
function authAssertionSentence(claims: AuthAssertionClaims): string {
  if (claims.unreadable) {
    return "Sent with a PayPal-Auth-Assertion that is not a readable JWT. The proxy does not forward this header.";
  }
  const merchant = claims.payer_id
    ? `for payer_id ${claims.payer_id}`
    : claims.email
      ? `for email ${claims.email}`
      : "for no merchant";
  const issuer = claims.iss ? `, issued by ${claims.iss}` : "";
  const signature = claims.signed
    ? claims.alg
      ? ` (signed, ${claims.alg})`
      : " (signed)"
    : " (unsigned)";
  return (
    `Sent with PayPal-Auth-Assertion ${merchant}${issuer}${signature}. ` +
    "The proxy does not forward this header, so the call was answered as " +
    "the account that owns the access token, not as that merchant."
  );
}

/**
 * Which client sent the call, and which merchant it meant to act for
 * (#1243). Each line only when the row recorded it: a call PayPal Emulator
 * sent itself, a call that carried neither header and a row recorded before
 * the columns existed all show nothing here.
 */
function CallerLines({ log }: { log: ApiLogEntry }) {
  return (
    <>
      {log.userAgent && (
        <p className="text-zinc-400">
          User-Agent:{" "}
          <span className="font-mono break-all text-zinc-300">
            {log.userAgent}
          </span>
        </p>
      )}
      {log.authAssertion && (
        <p className="break-words text-zinc-400">
          {authAssertionSentence(log.authAssertion)}{" "}
          <ButtonLink
            href={FORWARDED_HEADERS_DOCS}
            variant="link"
            className="text-blue-400 hover:text-blue-300"
          >
            See which headers are forwarded
          </ButtonLink>
        </p>
      )}
    </>
  );
}

/**
 * What this call is correlated with: the id the caller sent it under, and the
 * PayPal resources it named.
 *
 * Explicit ids only — every line here is a value that is in the path or in
 * the response body above, and the sentence beside it says which (issues #283
 * and #356: no edge without an inspectable source). Nothing is matched by
 * amount or by timestamp, and an id is never read for meaning.
 *
 * Both absences are stated rather than left blank, because "no id was sent"
 * and "this build did not record one" look identical on an empty row.
 */
function Correlation({
  log,
  refs,
  rowKeys,
}: {
  log: ApiLogEntry;
  refs: readonly ResourceRef[];
  rowKeys: Record<string, string>;
}) {
  // The scenario the call was sent under, and the Explorer operation it
  // re-opens in. The proxy only records a scenario that applies to the
  // call's own method and path, so the operation is always found; a row
  // from a build that knew a scenario this one does not says so plainly.
  const scenario = log.scenarioId ? scenarioById(log.scenarioId) : null;
  const scenarioOperation = scenario
    ? scenarioOperationFor(scenario, log.method, log.path.split("?")[0] ?? "")
    : null;
  return (
    <section>
      <SectionLabel as="p" className="mb-1.5">
        Correlation
      </SectionLabel>
      <div className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs">
        <p className="text-zinc-400">
          {log.requestId ? (
            <>
              Sent with{" "}
              <span className="font-mono text-zinc-300">
                PayPal-Request-Id: {log.requestId}
              </span>{" "}
              <span className="inline-flex align-middle">
                <CopyButton
                  text={log.requestId}
                  label="Copy request id"
                  ariaLabel={`Copy request id ${log.requestId}`}
                />
              </span>{" "}
              <ButtonLink
                href={`/dashboard/requests?requestId=${encodeURIComponent(log.requestId)}`}
                variant="link"
                className="text-blue-400 hover:text-blue-300"
              >
                Show this attempt and its retries
              </ButtonLink>
            </>
          ) : (
            "Sent with no PayPal-Request-Id, so this call has no idempotency key to group it by."
          )}
        </p>
        {log.scenarioId && (
          <p className="text-zinc-400">
            {scenario && scenarioOperation ? (
              <>
                Sent from the API Explorer as the test scenario{" "}
                <span className="text-zinc-300">{scenario.label}</span>.{" "}
                <ButtonLink
                  href={`/dashboard/explorer?op=${encodeURIComponent(scenarioOperation)}&scenario=${encodeURIComponent(scenario.id)}`}
                  variant="link"
                  className="text-blue-400 hover:text-blue-300"
                  aria-label={`Open the scenario ${scenario.label} in the API Explorer`}
                >
                  Open the scenario
                </ButtonLink>
              </>
            ) : (
              <>
                Sent as the test scenario{" "}
                <span className="font-mono text-zinc-300">
                  {log.scenarioId}
                </span>
                , which this version of PayPal Emulator no longer lists.
              </>
            )}
          </p>
        )}
        {/* Who sent it, when it was PayPal Emulator (#1052): the reason this row is
            missing from Health's API card and does not tick the Overview's
            Connect your app step. A sender this build does not know is
            still PayPal Emulator's, and says so the way an unlisted scenario does. */}
        {log.origin && (
          <p className="text-zinc-400">
            {log.origin === "unlisted"
              ? "Sent by a part of PayPal Emulator this version does not list"
              : `Sent by PayPal Emulator (${RECORDED_ORIGIN_LABELS[log.origin]})`}
            , not by your app, so Health and the Overview&apos;s first session
            card do not count it.
          </p>
        )}
        <CallerLines log={log} />
        {refs.length === 0 ? (
          <p className="text-zinc-400">
            No order, authorization, capture, refund, subscription or reported
            transaction id appears in this call&apos;s path or response body, so
            it is linked to no timeline.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {refs.map((ref) => {
              // The row key the link opens, resolved on the server for the
              // kind this call named the id AS. Absent means no single
              // stored record answers to the pair, and the id itself is not
              // a substitute: one string can be an order id and a reporting
              // row's transaction_id at once (issue #384).
              const rowKey = isPaymentRecordKind(ref.kind)
                ? rowKeys[resourceRefKey(ref.kind, ref.id)]
                : undefined;
              return (
                <li
                  key={resourceRefKey(ref.kind, ref.id)}
                  className="text-zinc-400"
                >
                  <span className="text-zinc-300">
                    {RESOURCE_KIND_LABELS[ref.kind]}
                  </span>{" "}
                  <span className="font-mono break-all text-zinc-300">
                    {ref.id}
                  </span>{" "}
                  <span>({RESOURCE_SOURCE_LABELS[ref.source]})</span>{" "}
                  {/* Each label repeats down the list, so each carries the id
                      it acts on: "Open timeline" three times in a row says
                      nothing to a screen reader. Each name opens with its
                      visible words (WCAG 2.5.3, Label in Name). */}
                  {rowKey && (
                    <>
                      <ButtonLink
                        href={`/dashboard/payments/${encodeURIComponent(rowKey)}`}
                        variant="link"
                        className="text-blue-400 hover:text-blue-300"
                        aria-label={`Open timeline for ${ref.id}`}
                      >
                        Open timeline
                      </ButtonLink>{" "}
                    </>
                  )}
                  {isPaymentRecordKind(ref.kind) && !rowKey && (
                    <>
                      {/* The short form, because one row can list twenty ids
                          and none of them resolves before a sync. The
                          Payments page filtered to the id is the way out,
                          and it carries the id for the same reason the
                          links do. */}
                      <span>{NO_TIMELINE_SHORT}</span>{" "}
                      <ButtonLink
                        href={paymentSearchHref(ref.id)}
                        variant="link"
                        className="text-blue-400 hover:text-blue-300"
                        aria-label={`${PAYMENT_SEARCH_LABEL}: ${ref.id}`}
                      >
                        {PAYMENT_SEARCH_LABEL}
                      </ButtonLink>{" "}
                    </>
                  )}
                  <ButtonLink
                    href={`/dashboard/requests?resource=${encodeURIComponent(ref.id)}`}
                    variant="link"
                    className="text-blue-400 hover:text-blue-300"
                    aria-label={`All calls for this id: ${ref.id}`}
                  >
                    All calls for this id
                  </ButtonLink>{" "}
                  {/* The same evidence as one story: the calls, the deliveries
                      that named this id and every forwarding attempt, in the
                      order they happened (#356, #447). */}
                  <InspectJourneyLink id={ref.id} />
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

/**
 * Edit and resend a recorded request.
 *
 * The fields open on what was recorded — method, path with its query,
 * forwarded headers, body — and everything is editable, because the point is
 * to change one thing and see what that does. The Authorization header is
 * absent on purpose: the log holds a mask, and the action mints a real token
 * for the replay the same way PayPal Emulator mints its own.
 *
 * The resend goes through the proxy, so it is recorded too: the answer shows
 * here, and the replay itself appears as a new row above.
 */
function ReplayEditor({ log }: { log: ApiLogEntry }) {
  const [method, setMethod] = useState(log.method.toUpperCase());
  const [path, setPath] = useState(log.path);
  const [headerLines, setHeaderLines] = useState(
    formatHeaderLines(log.requestHeaders),
  );
  const [body, setBody] = useState(log.requestBody);
  const [answer, setAnswer] = useState<{
    status: number;
    body: string;
    debugId?: string;
  } | null>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not replay that request. Check the log above for a new " +
      "row, then send it again.",
  });

  function send() {
    setAnswer(null);
    run(() => replayRecordedRequest({ method, path, headerLines, body }), {
      onSuccess: (result) =>
        setAnswer({
          status: result.status ?? 0,
          body: result.responseBody ?? "",
          ...(result.debugId ? { debugId: result.debugId } : {}),
        }),
    });
  }

  return (
    <section
      aria-label="Replay request"
      className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4"
    >
      <SectionLabel as="p">Replay</SectionLabel>
      <p className="mt-1 text-xs text-zinc-400">
        Edit anything and resend through the proxy. PayPal Emulator mints the
        bearer token (the recorded one was never stored) and records the replay
        as a new request.
      </p>

      <div className="mt-3 grid gap-3 sm:grid-cols-[8rem_1fr]">
        <label className="block text-xs text-zinc-400">
          Method
          <Select
            aria-label="Replay method"
            value={method}
            onChange={(e) => setMethod(e.target.value)}
          >
            {REPLAY_METHODS.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </label>
        <label className="block text-xs text-zinc-400">
          Path
          <Input
            aria-label="Replay path"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            spellCheck={false}
          />
        </label>
      </div>

      <label className="mt-3 block text-xs text-zinc-400">
        Headers (one per line)
        <textarea
          aria-label="Replay headers"
          value={headerLines}
          onChange={(e) => setHeaderLines(e.target.value)}
          rows={4}
          spellCheck={false}
          className={`${FIELD_CLASS} resize-y`}
        />
      </label>

      <label className="mt-3 block text-xs text-zinc-400">
        Body
        <textarea
          aria-label="Replay body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={6}
          spellCheck={false}
          className={`${FIELD_CLASS} resize-y`}
        />
      </label>

      <div className="mt-3 flex items-center gap-3">
        <Button variant="primary" onClick={send} disabled={isPending}>
          {isPending ? "Sending…" : "Send replay"}
        </Button>
        {answer && (
          <span className="font-mono text-xs">
            <span className={httpStatusClass(answer.status)}>
              {answer.status}
            </span>
            {answer.debugId && (
              <span className="ml-2 inline-flex items-center gap-1.5 text-zinc-400">
                {answer.debugId}
                <CopyButton
                  text={answer.debugId}
                  label="Copy debug id"
                  ariaLabel={`Copy debug id ${answer.debugId}`}
                />
              </span>
            )}
          </span>
        )}
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-red-400">
          {error}
        </p>
      )}
      {answer &&
        (answer.body ? (
          <JsonBlock
            text={pretty(answer.body)}
            label="Replay response body"
            className="mt-2 max-h-64 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs"
          />
        ) : (
          <p className="mt-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs text-zinc-400">
            This answer had an empty body.
          </p>
        ))}
    </section>
  );
}

/**
 * The export toolbar: what a developer hands to support (HAR) and what they
 * re-run themselves (a Postman collection).
 *
 * Both files are built here, in the browser, from rows the page already
 * holds — no round trip, no endpoint, and the same client-side blob download
 * the diagnostic bundle uses. Credentials cannot travel: the builders put
 * every body back through PayPal Emulator's redaction and rewrite the Authorization
 * header (lib/har.ts, lib/postman.ts).
 */
function ExportToolbar({
  logs,
  selected,
  onSelectNone,
  version,
}: {
  logs: ApiLogEntry[];
  selected: Set<string>;
  onSelectNone: () => void;
  version: string;
}) {
  // Nothing ticked exports the page: "all" is the common case, and a toolbar
  // that refuses until you tick 100 checkboxes is a worse default.
  const chosen = useMemo(
    () => (selected.size === 0 ? logs : logs.filter((l) => selected.has(l.id))),
    [logs, selected],
  );

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 px-5 py-3">
      <span className="text-xs text-zinc-400">
        {selected.size === 0
          ? `Export all ${logs.length} shown`
          : `Export ${selected.size} selected`}
      </span>
      <Button
        onClick={() =>
          download(
            exportFileName("har"),
            `${JSON.stringify(
              buildHar(chosen, { origin: proxyOrigin(), version }),
              null,
              2,
            )}\n`,
            "application/json",
          )
        }
        disabled={chosen.length === 0}
        title="HAR 1.2: imports into browser devtools, Charles or a support ticket"
      >
        Export HAR
      </Button>
      <Button
        onClick={() =>
          download(
            exportFileName("postman_collection.json"),
            `${JSON.stringify(
              buildPostmanCollection(chosen, {
                origin: proxyOrigin(),
                name: `PayPal Emulator: ${chosen.length} recorded requests`,
              }),
              null,
              2,
            )}\n`,
            "application/json",
          )
        }
        disabled={chosen.length === 0}
        title="Postman Collection v2.1: runnable once you set PAYPAL_ACCESS_TOKEN, or PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET for a token exchange"
      >
        Export Postman
      </Button>
      {selected.size > 0 && (
        <Button variant="ghost" onClick={onSelectNone}>
          Clear selection
        </Button>
      )}
    </div>
  );
}

export function RequestsClient({
  logs,
  version,
  resourceRefs,
  timelineRowKeys,
  filter,
  page,
  pageSize,
  total,
}: {
  logs: ApiLogEntry[];
  /** PayPal Emulator's version, stamped into the HAR's `creator` block. */
  version: string;
  /** The explicit resource ids each shown row named, keyed by log id. */
  resourceRefs: Record<string, ResourceRef[]>;
  /**
   * PayPal Emulator's row key for each (kind, id) pair above that addresses one
   * stored payment, keyed by resourceRefKey(). A pair that is absent has no
   * single record to open, and the panel says so instead of linking: the id
   * itself is not a URL, since one string can be an order id AND a reporting
   * row's transaction_id (issue #384).
   */
  timelineRowKeys: Record<string, string>;
  /** What this list is narrowed to; `{}` for the newest calls. */
  filter: ApiLogFilter;
  page: number;
  pageSize: number;
  /** Matching calls in the whole table, or every recorded call unfiltered. */
  total: number;
}) {
  // A `?log=` link names one call: open it, so the response the link was
  // shared for is on screen. Seeded once; the page keys this component on
  // `filter.log` so following another `?log=` link seeds afresh (#187's
  // props-seeded state). A click never writes `?log=` back: the parameter
  // narrows the list to one call, so a refresh would hide the rest.
  const [expandedId, setExpandedId] = useState<string | null>(() =>
    filter.log !== undefined && logs.some((l) => l.id === filter.log)
      ? filter.log
      : null,
  );
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [codeId, setCodeId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(NO_FRESH);
  const seenIds = useRef<Set<string> | null>(null);
  const scheduleFade = useTimeout();

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  const allSelected = logs.length > 0 && selected.size === logs.length;

  // Which rows arrived while the table was on screen. The dashboard layout's
  // SSE listener re-renders this page through router.refresh(), so an id this
  // update introduced IS a call that landed while the developer was looking:
  // it keeps a blue tint for the shared arrival window and then settles back.
  // The first render is the baseline: its rows arrived before the page did, so
  // none of them is "new".
  useEffect(() => {
    const ids = new Set(logs.map((l) => l.id));
    const known = seenIds.current;
    seenIds.current = ids;
    if (known === null) return;
    const arrived = [...ids].filter((id) => !known.has(id));
    if (arrived.length === 0) return;
    setFreshIds((prev) => {
      const next = new Set(prev);
      for (const id of arrived) next.add(id);
      return next;
    });
    // One timer, superseded by each later arrival: when it fires, every id
    // in the set is at least ARRIVAL_FEEDBACK_MS old, so clearing them all is
    // the same as expiring each at its own deadline.
    scheduleFade(() => setFreshIds(NO_FRESH), ARRIVAL_FEEDBACK_MS);
  }, [logs, scheduleFade]);

  // Which "nothing here" the list is showing. A `?page=` past the end is a
  // fault in the REQUEST and must not read as "these filters matched
  // nothing", which is a claim about the data (the same distinction the
  // Payments table draws).
  const filtered = hasApiLogFilter(filter);
  const idOnly = isIdOnlyFilter(filter);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const pageOutOfRange = total > 0 && page > lastPage;
  const filterHref = apiLogFilterHref(filter);
  // An error group alone has its own empty state: the group is the inbox's,
  // and the way back is there rather than to the whole log.
  const groupOnly = idOnly && filter.errorGroup !== undefined;
  // So has a Health count alone: the count outlives the rows, and the way
  // back is the Health page.
  const healthOnly = idOnly && filter.health !== undefined;
  // What a `?page=` past the end had to choose from. Unfiltered there is no
  // filter to have matched anything, so the count is the whole log's.
  const calls = total === 1 ? "call" : "calls";
  const outOfRangeCount = !filtered
    ? `PayPal Emulator has ${total} recorded ${calls}`
    : `${groupOnly ? "this group has" : healthOnly ? "this window has" : idOnly ? "this id matched" : "these filters matched"} ${total} ${calls}`;

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900">
      <ExportToolbar
        logs={logs}
        selected={selected}
        onSelectNone={() => setSelected(new Set())}
        version={version}
      />
      {/* @container: the expanded detail panel below sizes itself to this
          scroll port (100cqw) instead of the wide table, so it reads without
          horizontal scrolling. */}
      <div className="@container overflow-x-auto">
        <table className="w-full min-w-[48rem] text-sm">
          <thead>
            <tr className="border-b border-zinc-800">
              <th className="w-8 px-3 py-3.5">
                <input
                  type="checkbox"
                  aria-label="Select all requests"
                  checked={allSelected}
                  onChange={() =>
                    setSelected(
                      allSelected ? new Set() : new Set(logs.map((l) => l.id)),
                    )
                  }
                  className="h-3.5 w-3.5 accent-blue-500"
                />
              </th>
              {/* Named for a screen reader only: each row's expand button
                  carries its own label, so the visible header stays empty,
                  but an unnamed column is announced as nothing (axe
                  empty-table-header, #640; payments did the same in #514).
                  `relative` makes this cell the sr-only label's containing
                  block, as on the webhooks feed: without it the absolutely
                  positioned label escapes the overflow-x-auto wrapper, and
                  only this column's place near the left edge keeps it from
                  scrolling the whole document sideways on a phone. */}
              <th className="relative w-8 px-3 py-3.5">
                <span className="sr-only">Details</span>
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Request
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Status
              </th>
              <th className="px-4 py-3.5 text-right font-medium text-zinc-400">
                Duration
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Target
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Debug ID
              </th>
              <th className="px-4 py-3.5 text-left font-medium text-zinc-400">
                Time
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800">
            {logs.length === 0 &&
              (pageOutOfRange ? (
                <EmptyRow
                  colSpan={8}
                  message={`Page ${page} doesn't exist: ${outOfRangeCount} across ${lastPage} ${lastPage === 1 ? "page" : "pages"}.`}
                  hint={
                    <ButtonLink
                      href={filterHref}
                      variant="link"
                      className="text-blue-400 hover:text-blue-300"
                    >
                      Go to page 1
                    </ButtonLink>
                  }
                />
              ) : groupOnly ? (
                <EmptyRow
                  colSpan={8}
                  message="No recorded call belongs to this error group now."
                  hint={
                    <ButtonLink
                      href={ERROR_INBOX_HREF}
                      variant="link"
                      className="text-blue-400 hover:text-blue-300"
                    >
                      Open recurring errors
                    </ButtonLink>
                  }
                />
              ) : healthOnly ? (
                <EmptyRow
                  colSpan={8}
                  // The count outlives the rows: the history keeps fourteen
                  // days, this log the newest calls only (#353).
                  message="No retained call matches this count. PayPal Emulator keeps only the newest recorded calls, so these have been pruned from the log."
                  hint={
                    <ButtonLink
                      href="/dashboard/health"
                      variant="link"
                      className="text-blue-400 hover:text-blue-300"
                    >
                      Back to health
                    </ButtonLink>
                  }
                />
              ) : idOnly ? (
                <EmptyRow
                  colSpan={8}
                  // The stated empty state for a correlation lookup: the id
                  // is real, nothing recorded names it, and saying so beats
                  // an empty table that reads as a broken filter.
                  message={NO_CALLS_FOR_ID}
                  hint={
                    <ButtonLink
                      href={REQUESTS_PATH}
                      variant="link"
                      className="text-blue-400 hover:text-blue-300"
                    >
                      Clear this filter
                    </ButtonLink>
                  }
                />
              ) : filtered ? (
                <EmptyRow
                  colSpan={8}
                  // Every filter is ANDed, so the way out of an empty answer
                  // is always fewer or wider filters. The search runs over
                  // every call PayPal Emulator keeps, so an older call being gone is
                  // the one other reason worth naming.
                  message="No recorded calls match every active filter."
                  hint={
                    <>
                      Remove a filter above, pick a longer time window, or
                      search for part of an id instead of all of it. PayPal
                      Emulator keeps the newest 500 calls, so an older one is no
                      longer here to find.{" "}
                      <ButtonLink
                        href={REQUESTS_PATH}
                        variant="link"
                        className="text-blue-400 hover:text-blue-300"
                      >
                        Clear all filters
                      </ButtonLink>
                    </>
                  }
                />
              ) : (
                <EmptyRow
                  colSpan={8}
                  message="No requests recorded yet."
                  hint="Point your app's PAYPAL_API_BASE at /api/paypal and every call lands here."
                />
              ))}
            <RovingRowsProvider count={logs.length}>
              {logs.map((log, i) => {
                const isOpen = expandedId === log.id;
                const isFresh = freshIds.has(log.id);
                const toggle = () =>
                  setExpandedId((prev) => (prev === log.id ? null : log.id));
                return (
                  <Fragment key={log.id}>
                    {/* Row choreography: hover and the keyboard cursor get the
                        same zinc tint, an arrival gets the blue one for its
                        window (it wins while it lasts), and `group` lets the
                        row's copy chips stay quiet until hover or focus lands
                        inside. Reduced motion keeps every tint but drops the
                        fades. */}
                    <RovingRow
                      index={i}
                      onOpen={toggle}
                      label={`${log.method} ${log.path}`}
                      className={`group transition-colors motion-reduce:transition-none ${
                        isFresh
                          ? "bg-blue-900/40"
                          : isOpen
                            ? "bg-zinc-800/60"
                            : "hover:bg-zinc-800/40 focus-visible:bg-zinc-800/40"
                      }`}
                    >
                      <td className="px-3 py-3.5">
                        <input
                          type="checkbox"
                          aria-label={`Select request ${log.method} ${log.path}`}
                          checked={selected.has(log.id)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleSelected(log.id)}
                          className="h-3.5 w-3.5 accent-blue-500"
                        />
                      </td>
                      <td className="px-3 py-3.5">
                        <Button
                          variant="ghost"
                          size="none"
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedId((prev) =>
                              prev === log.id ? null : log.id,
                            );
                          }}
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? "Collapse" : "Expand"} request ${log.method} ${log.path}`}
                          className="h-11 w-11 rounded sm:h-auto sm:w-auto sm:p-1"
                        >
                          <IconChevron open={isOpen} />
                        </Button>
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`mr-2 rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold ${methodStyle(log.method)}`}
                        >
                          {log.method}
                        </span>
                        <span className="font-mono text-xs text-zinc-300">
                          {log.path}
                        </span>
                        {/* On the sandbox, or a cassette replaying it, a v1
                            payment call succeeds, so nothing else on the row
                            says PayPal is retiring the API it uses (#1032).
                            Offline the 404's own explanation says it instead.
                            stopPropagation keeps following the link from
                            toggling the row. */}
                        {showsLegacyPaymentsV1Chip(log.target, log.path) && (
                          <a
                            href={PAYMENTS_V1_UPGRADE_GUIDE}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className={`ml-2 inline-flex min-h-6 items-center gap-1 rounded border px-1.5 text-[10px] font-medium underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500 ${chipStyles.waiting}`}
                          >
                            Legacy Payments v1 <span aria-hidden="true">↗</span>
                            <span className="sr-only">
                              (opens in a new tab)
                            </span>
                          </a>
                        )}
                      </td>
                      <td className="px-4 py-3.5">
                        <span
                          className={`font-mono text-xs font-semibold ${log.status === 0 ? "text-red-400" : httpStatusClass(log.status)}`}
                        >
                          {log.status === 0 ? "network error" : log.status}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs text-zinc-400">
                        {log.durationMs}ms
                      </td>
                      <td className="px-4 py-3.5">
                        <EnvironmentChip target={log.target}>
                          {log.target}
                        </EnvironmentChip>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11px] text-zinc-400">
                        {log.debugId ? (
                          <span className="flex items-center gap-1.5">
                            {log.debugId}
                            {/* Revealed by row hover or by focus landing
                                anywhere inside the row, so the chip is quiet
                                on a dense table and still one Tab stop away.
                                stopPropagation keeps copying from toggling
                                the row open. */}
                            <span
                              onClick={(e) => e.stopPropagation()}
                              className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 motion-reduce:transition-none"
                            >
                              <CopyButton
                                text={log.debugId}
                                label="Copy debug id"
                                ariaLabel={`Copy debug id ${log.debugId}`}
                              />
                            </span>
                          </span>
                        ) : (
                          "not reported"
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-xs text-zinc-400">
                        {fmtTimeWithSeconds(log.createdAt)}
                      </td>
                    </RovingRow>
                    {isOpen && (
                      <tr className="bg-zinc-900/80">
                        <td colSpan={8} className="p-0">
                          {/* Trace expansion enters over 200ms: fading in and
                              settling down from a 4px rise. `starting:` is
                              the insertion style, so the transition runs only
                              when the panel mounts — there is nothing to
                              unmount or time. Every part sits behind
                              motion-safe, so reduced motion renders the same
                              panel with no travel at all. */}
                          <div className="sticky left-0 w-[100cqw] space-y-4 px-5 pb-5 pt-3 motion-safe:transition-[opacity,translate] motion-safe:duration-200 motion-safe:ease-out motion-safe:starting:opacity-0 motion-safe:starting:-translate-y-1">
                            <section>
                              <div className="mb-1.5 flex items-center justify-between">
                                <SectionLabel as="p">
                                  Request headers{" "}
                                  <span className="normal-case tracking-normal text-zinc-400">
                                    (credentials redacted)
                                  </span>
                                </SectionLabel>
                                <div className="flex items-center gap-2">
                                  <CopyButton
                                    text={curlFor(log)}
                                    label="Copy as curl"
                                  />
                                  <CopyButton
                                    text={logLink(log)}
                                    label="Copy link"
                                    ariaLabel={`Copy link to call ${log.id}`}
                                  />
                                  <Button
                                    onClick={() =>
                                      setCodeId((prev) =>
                                        prev === log.id ? null : log.id,
                                      )
                                    }
                                    aria-expanded={codeId === log.id}
                                    aria-controls={`request-code-${log.id}`}
                                  >
                                    {codeId === log.id
                                      ? "Hide code"
                                      : "Show code"}
                                  </Button>
                                  {isTokenExchange(log.path) ? (
                                    <span
                                      className="text-xs text-zinc-400"
                                      title="PayPal's token calls authenticate with a Basic pair PayPal Emulator never stores, and the token a terminate ends is masked in the log, so neither can be replayed from it."
                                    >
                                      Not replayable
                                    </span>
                                  ) : (
                                    <>
                                      <Button
                                        onClick={() =>
                                          setAddingId((prev) =>
                                            prev === log.id ? null : log.id,
                                          )
                                        }
                                        aria-expanded={addingId === log.id}
                                      >
                                        {addingId === log.id
                                          ? "Hide add to workflow"
                                          : "Add to workflow"}
                                      </Button>
                                      <Button
                                        onClick={() =>
                                          setReplayingId((prev) =>
                                            prev === log.id ? null : log.id,
                                          )
                                        }
                                        aria-expanded={replayingId === log.id}
                                      >
                                        {replayingId === log.id
                                          ? "Hide replay"
                                          : "Replay"}
                                      </Button>
                                    </>
                                  )}
                                  {/* A sandbox answer, or a cassette replay
                                      of one, can be held against the
                                      emulator's answer to the same
                                      operation (#358). The page says why
                                      when this one cannot be. */}
                                  {(log.target === "sandbox" ||
                                    log.target === "cassette") && (
                                    <ButtonLink
                                      href={compareWithEmulatorHref(log.id)}
                                    >
                                      Compare with the emulator
                                    </ButtonLink>
                                  )}
                                </div>
                              </div>
                              <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-xs leading-relaxed text-zinc-400">
                                {Object.entries(log.requestHeaders)
                                  .map(([k, v]) => `${k}: ${v}`)
                                  .join("\n") || "(none)"}
                              </pre>
                            </section>
                            <ResponseHeaders log={log} />
                            {codeId === log.id && (
                              <section id={`request-code-${log.id}`}>
                                <SectionLabel as="p" className="mb-1.5">
                                  Code
                                </SectionLabel>
                                <GeneratedCode
                                  request={{
                                    method: log.method,
                                    path: log.path,
                                    headers: log.requestHeaders,
                                    ...(log.requestBody
                                      ? { body: log.requestBody }
                                      : {}),
                                  }}
                                  curl={curlFor(log)}
                                  idPrefix={`request-code-${log.id}`}
                                />
                              </section>
                            )}
                            {addingId === log.id && (
                              <AddToWorkflow
                                source={{ kind: "recorded", logId: log.id }}
                                className="rounded-lg border border-zinc-800 bg-zinc-950 p-3"
                              />
                            )}
                            {replayingId === log.id && (
                              <ReplayEditor log={log} />
                            )}
                            <Body title="Request body" text={log.requestBody} />
                            <VerificationReason log={log} />
                            <Body
                              title="Response body"
                              text={log.responseBody}
                            />
                            <ErrorExplainer log={log} />
                            <Correlation
                              log={log}
                              refs={resourceRefs[log.id] ?? []}
                              rowKeys={timelineRowKeys}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </RovingRowsProvider>
          </tbody>
        </table>
      </div>
      <Pagination
        page={page}
        pageSize={pageSize}
        total={total}
        basePath={REQUESTS_PATH}
        label="recorded calls"
        hint={
          filtered
            ? "click a row for headers, bodies and what it is correlated with"
            : "newest first, the newest 500 are kept, click a row for headers and bodies"
        }
        extraParams={apiLogFilterParams(filter)}
      />
    </div>
  );
}
