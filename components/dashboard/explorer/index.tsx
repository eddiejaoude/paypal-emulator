"use client";

/**
 * The API Explorer's client root: the operation picker, the one draft every
 * pane reads, and the send that goes through PayPal Emulator's recording proxy.
 *
 * All state lives here. The panes below it are presentational, so there is
 * exactly one answer to "what would be sent": the draft this component holds,
 * which the preview renders and the Server Action receives unchanged.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";

import { MODE_CONTROL_LOCATION, MODE_LABEL } from "@/lib/mode-copy";
import { EXPLORER_ID_PARAM, isInspectableId } from "@/lib/inspect-id";
import type { TestLabTarget } from "@/lib/test-lab";
import {
  buildExplorerRequest,
  EXPLORER_HEADERS,
  isMutating,
  newRequestId,
  pathParameterNames,
  pathParameterProblem,
  type ExplorerDraft,
} from "@/lib/explorer/request";
import {
  EXPLORER_QUICK_OPERATION_IDS,
  type CatalogIndex,
  type ExplorerViolation,
  type CatalogOperationDetail,
  type CatalogOperationSummary,
  type CatalogParameter,
} from "@/lib/explorer/types";
import { plainText, seedRequired } from "@/lib/explorer/form";
import {
  loadExplorerOperation,
  sendExplorerRequest,
} from "@/app/actions/explorer";
import { SchemaForm } from "@/components/dashboard/explorer/schema-form";
import {
  MethodChip,
  OperationPath,
  OperationPicker,
} from "@/components/dashboard/explorer/operation-picker";
import { RequestPreview } from "@/components/dashboard/explorer/request-preview";
import { AddToWorkflow } from "@/components/dashboard/workflows/add-to-workflow";
import {
  ResponsePane,
  type ExplorerAnswer,
} from "@/components/dashboard/explorer/response-pane";
import { ScenarioPicker } from "@/components/dashboard/scenario-picker";
import {
  applyScenario,
  MOCK_OPERATION_EXPLORER_ID,
  MOCK_RESPONSE_HEADER,
  scenarioById,
  scenarioForOperation,
  scenariosFor,
} from "@/lib/sandbox-scenarios";
import { Button } from "@/components/ui/button";
import { FIELD_CLASS, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { SectionLabel } from "@/components/ui/section-label";
import { onTabKeyDown } from "@/components/ui/tab-keys";
import { cn } from "@/lib/cn";
import { useServerAction } from "@/components/ui/use-server-action";

/** Whether the proxy forwards a header the catalog declares. */
function isForwarded(name: string): boolean {
  const lower = name.toLowerCase();
  return EXPLORER_HEADERS.some((header) => header.toLowerCase() === lower);
}

/**
 * Why a header the catalog declares has no control.
 *
 * The proxy's allow-list (`FORWARD_REQUEST_HEADERS` in lib/proxy-headers.ts)
 * is a reviewed security boundary, so the answer is never to widen it. It is
 * to say where the header went: a developer reading PayPal's page for
 * `PayPal-Auth-Assertion` needs to know PayPal Emulator drops it, not to wonder why
 * the field is missing.
 */
function headerRefusal(name: string): string {
  return name.toLowerCase() === "authorization"
    ? "PayPal Emulator mints the token for every call, so this header is not yours to set."
    : "PayPal Emulator's proxy does not forward this header.";
}

/**
 * The idempotency-key row for a mutating operation whose document does not
 * declare the header. PayPal honours it on every write, and an Explorer that
 * only offered it where the document mentions it would leave the developer
 * with no way to make a retry safe on the endpoints that need it most.
 */
const REQUEST_ID_PARAMETER: CatalogParameter = {
  name: "PayPal-Request-Id",
  in: "header",
  required: false,
  schema: { type: "string" },
};

/**
 * The negative-testing row, on the operations PayPal documents the header
 * for. No published document declares it, so without this row a scenario
 * would write a header the form never showed, and the developer could not
 * edit or remove the value that decides the answer.
 * https://developer.paypal.com/tools/sandbox/negative-testing/request-headers/
 */
const MOCK_RESPONSE_PARAMETER: CatalogParameter = {
  name: MOCK_RESPONSE_HEADER,
  in: "header",
  required: false,
  description:
    "PayPal's negative-testing switch: the sandbox, and the local emulator, " +
    'answer with the error it names, as in {"mock_application_codes":' +
    '"INSTRUMENT_DECLINED"}. Leave it empty for a normal answer.',
  schema: { type: "string" },
};

/** The operations the negative-testing row belongs on. */
const MOCK_OPERATION_IDS: readonly string[] = Object.values(
  MOCK_OPERATION_EXPLORER_ID,
);

/** An order PayPal Emulator already holds, offered for an Orders `{id}`. */
export interface KnownOrder {
  id: string;
  status: string;
}

interface Props {
  index: CatalogIndex;
  /**
   * Where the requests point, resolved on the SERVER (lib/test-lab.ts) and
   * handed down. Never recomputed here: a browser-derived target would be a
   * label with nothing behind it.
   */
  target: TestLabTarget;
  /** The operation named by `?op=`, already validated against the catalog. */
  initialOperationId?: string;
  /**
   * The newest orders PayPal Emulator holds, so an Orders `{id}` can be filled with
   * one that exists rather than typed from memory.
   */
  knownOrders?: readonly KnownOrder[];
}

export function ExplorerClient({
  index,
  target,
  initialOperationId,
  knownOrders = [],
}: Props) {
  const searchParams = useSearchParams();

  // The selection IS `?op=`, not a copy of it: `window.history.pushState`
  // integrates with the App Router (Next's linking-and-navigating guide), so
  // useSearchParams re-renders this component on a pick AND on Back, which a
  // second piece of state would have to be kept in step with by hand. The
  // server validated the id it handed down; a hand-typed one is validated
  // here for the same reason, so a stale link opens the picker instead of
  // asking the action for an operation nothing published.
  const fromUrl = searchParams.get("op");
  const operationId =
    fromUrl !== null &&
    index.operations.some((candidate) => candidate.id === fromUrl)
      ? fromUrl
      : (initialOperationId ?? null);
  // `?id=` fills the operation's one path parameter, so an object page's
  // Open in API Explorer lands on its GET ready to send (#1223). Only an
  // id-shaped value is taken (lib/inspect-id.ts) and only into a path with
  // exactly one parameter; anything else is ignored and the form opens as
  // it always has. A body or a header is never read from the URL.
  const fromUrlId = searchParams.get(EXPLORER_ID_PARAM);
  const pathIdFromUrl =
    fromUrlId !== null && isInspectableId(fromUrlId) ? fromUrlId : undefined;

  const [detail, setDetail] = useState<CatalogOperationDetail | null>(null);
  const [pathParams, setPathParams] = useState<Record<string, string>>({});
  const [queryParams, setQueryParams] = useState<Record<string, string>>({});
  const [headers, setHeaders] = useState<Record<string, string>>({});
  /** The one body value. The JSON text below is its serialised twin. */
  const [bodyValue, setBodyValue] = useState<unknown>(undefined);
  const [bodyText, setBodyText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [bodyView, setBodyView] = useState<"form" | "json">("form");
  const [exampleName, setExampleName] = useState("");
  const [savingStep, setSavingStep] = useState(false);
  const [violations, setViolations] = useState<ExplorerViolation[]>([]);
  const [answer, setAnswer] = useState<ExplorerAnswer | null>(null);
  /**
   * Bumped by "Try again" after the ref is cleared, which is what turns a
   * failed load back into a load: without a render there is nothing for the
   * effect below to run in.
   */
  const [retryCount, setRetryCount] = useState(0);
  /**
   * The scenario the developer picked for the open operation, "" for none,
   * or null before they have picked at all, when `?scenario=` decides.
   */
  const [scenarioChoice, setScenarioChoice] = useState<string | null>(null);
  /**
   * The scenario whose values were last inserted. This, not the picker's
   * choice, is what the recorded request links back to: a scenario only
   * describes the request once its values are in it.
   */
  const [appliedScenarioId, setAppliedScenarioId] = useState<string | null>(
    null,
  );

  const searchRef = useRef<HTMLInputElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  /** The id whose detail has been requested, so the load runs once per pick. */
  const requestedId = useRef<string | null>(null);

  const loading = useServerAction({
    // The surface completes this: the loading.error block below appends what
    // it affected ("stays off screen until its contract loads") and renders a
    // Try again button as the next step, so the sentence stays what happened
    // alone (#415 review). explorer-client.test.tsx:199,213 pins it.
    fallbackError:
      "PayPal Emulator could not read that operation from the catalog.",
  });
  const sending = useServerAction({
    // Renders under the bold "PayPal Emulator did not send this request" heading the
    // sending.error block renders, which owns what happened, so the body
    // carries only what it affected and the next step, not the subject again.
    fallbackError:
      "Nothing came back from PayPal Emulator. Check the API Requests page for a " +
      "recorded row before sending it again.",
  });

  const operation = detail?.operation ?? null;
  const body = operation?.requestBody ?? null;
  const examples = body?.kind === "json" ? body.examples : [];
  // Curated order rather than catalog order: the empty state is a short path
  // into the common surfaces, not another rendering of all 102 operations.
  // Memoized because every field edit re-renders this root.
  const quickOperations = useMemo<CatalogOperationSummary[]>(
    () =>
      EXPLORER_QUICK_OPERATION_IDS.flatMap((id) => {
        const found = index.operations.find((candidate) => candidate.id === id);
        return found ? [found] : [];
      }),
    [index.operations],
  );

  /**
   * Open a freshly loaded operation on an empty draft, with `pathId` in its
   * path parameter when it has exactly one.
   */
  function seedDraft(loaded: CatalogOperationDetail, pathId?: string) {
    const loadedOperation = loaded.operation;
    const names = pathParameterNames(loadedOperation.path);
    const nextPath: Record<string, string> = {};
    for (const name of names) {
      nextPath[name] = names.length === 1 && pathId ? pathId : "";
    }
    const nextQuery: Record<string, string> = {};
    for (const parameter of loadedOperation.parameters) {
      if (parameter.in === "query") nextQuery[parameter.name] = "";
    }
    const nextHeaders: Record<string, string> = {};
    // PayPal keys a retry of the same PayPal-Request-Id to the first answer,
    // so the id is generated once per logical operation and left alone while
    // the draft is retried: that is what makes a repeated capture idempotent
    // instead of a second charge. "Generate a new id" is the only other way
    // it changes.
    if (isMutating(loadedOperation.method)) {
      // Keyed by the name the document uses where it declares one, so the
      // seeded value lands in the field the developer can see rather than in
      // a second header beside it.
      const declared = loadedOperation.parameters.find(
        (parameter) =>
          parameter.in === "header" &&
          parameter.name.toLowerCase() === "paypal-request-id",
      );
      nextHeaders[declared?.name ?? REQUEST_ID_PARAMETER.name] = newRequestId();
    }
    setPathParams(nextPath);
    setQueryParams(nextQuery);
    setHeaders(nextHeaders);
    setScenarioChoice(null);
    setAppliedScenarioId(null);

    if (loadedOperation.requestBody?.kind === "json") {
      const seeded = seedRequired(
        loadedOperation.requestBody.schema,
        loaded.schemas,
      );
      setBodyValue(seeded);
      setBodyText(JSON.stringify(seeded, null, 2));
      setExampleName(loadedOperation.requestBody.examples[0]?.name ?? "");
    } else {
      setBodyValue(undefined);
      setBodyText("");
      setExampleName("");
    }
    setJsonError(null);
    setBodyView("form");
    setViolations([]);
    setAnswer(null);
    setDetail(loaded);
  }

  // One loading path for a pick, a permalink, a Back and a retry: whenever
  // the URL names an operation whose detail has not been asked for, ask for
  // it.
  //
  // The ref, not the dependency list, is what makes this run once per pick.
  // `loading` is a fresh object on every render, so the list below cannot
  // narrow anything; it is there because the rule is right that an effect
  // calling `setDetail` with no list at all is one edit away from a loop.
  // `retryCount` is in it for the reader rather than for React: "Try again"
  // clears the ref and bumps it, and this is where that lands.
  useEffect(() => {
    if (!operationId) {
      // Back to the bare `/dashboard/explorer`. The URL is the selection, so
      // an operation it no longer names has no form on screen either.
      if (requestedId.current !== null) {
        requestedId.current = null;
        setDetail(null);
      }
      return;
    }
    if (requestedId.current === operationId) return;
    requestedId.current = operationId;
    setDetail(null);
    // The `?id=` this load was asked with, so a later edit of the URL cannot
    // fill a form it did not ask for.
    const pathId = pathIdFromUrl;
    loading.run(() => loadExplorerOperation(operationId), {
      onSuccess: (result) => {
        if (!result.detail) return;
        // A second pick while the first was still in flight: the answer for
        // an operation the URL no longer names is dropped, so A's form (and
        // A's Send) is never on screen under `?op=B`.
        if (result.detail.operation.id !== requestedId.current) return;
        seedDraft(result.detail, pathId);
      },
    });
  }, [operationId, pathIdFromUrl, loading, retryCount]);

  function selectOperation(id: string) {
    if (id === operationId) return;
    // The URL follows the selection without a server round trip, the way the
    // Test Lab's tab strip does it, so a permalink can be copied from the
    // address bar. Bodies and headers stay out of it: they carry customer data.
    const query = new URLSearchParams(searchParams.toString());
    query.set("op", id);
    // A scenario handed over for one operation says nothing about another,
    // and neither does the id an object page opened it with.
    query.delete("scenario");
    query.delete(EXPLORER_ID_PARAM);
    window.history.pushState(null, "", `/dashboard/explorer?${query}`);
  }

  /**
   * THE correctness rule on this page: the form and the JSON editor are two
   * views of ONE value, and a JSON edit only reaches the form once it parses.
   * An unparseable draft leaves the last valid value alone and blocks Send, so
   * a half-typed brace can never silently discard the object the developer
   * built in the form.
   */
  function editJson(text: string) {
    setBodyText(text);
    if (text.trim() === "") {
      setJsonError(null);
      setBodyValue(undefined);
      return;
    }
    try {
      setBodyValue(JSON.parse(text) as unknown);
      setJsonError(null);
    } catch (error) {
      setJsonError(
        error instanceof Error
          ? error.message
          : "The body is not valid JSON yet.",
      );
    }
  }

  /** A form edit serialises into the JSON view immediately. */
  function editForm(next: unknown) {
    setBodyValue(next);
    setBodyText(JSON.stringify(next, null, 2));
    setJsonError(null);
  }

  function loadExample() {
    const chosen =
      examples.find((example) => example.name === exampleName) ?? examples[0];
    if (!chosen) return;
    editForm(chosen.value);
  }

  const draft: ExplorerDraft = useMemo(
    () => ({
      operationId: operation?.id ?? "",
      pathParams,
      queryParams,
      headers,
      ...(bodyText.trim() === "" ? {} : { body: bodyText }),
      ...(appliedScenarioId ? { scenarioId: appliedScenarioId } : {}),
    }),
    [operation, pathParams, queryParams, headers, bodyText, appliedScenarioId],
  );

  /**
   * Write the chosen scenario's values into the draft, where they stay
   * visible and editable until Send: the body through the same path a form
   * edit takes, so the form and the JSON view both show them, and the
   * header into its own row.
   *
   * Refused while the JSON view holds text that does not parse: `bodyValue`
   * is then the last value that DID parse, and writing the scenario into it
   * would replace the developer's edit in progress with that older body.
   */
  function insertScenario() {
    if (jsonError) return;
    const scenario = scenarioById(shownScenarioId);
    if (!scenario) return;
    const next = applyScenario(scenario, { body: bodyValue, headers });
    if (next.body !== bodyValue) editForm(next.body);
    setHeaders(next.headers);
    setAppliedScenarioId(scenario.id);
  }

  const build = useMemo(
    () => (operation ? buildExplorerRequest(operation, draft) : null),
    [operation, draft],
  );

  // Why Send cannot run, in the order a developer would fix them. Every reason
  // is on screen: a disabled button with no explanation is the bug this list
  // exists to prevent.
  const blockers: string[] = [];
  if (operation) {
    if (jsonError) {
      // The sentence is stable on purpose: this list is a polite live region,
      // and the engine's message carries a character position that changes on
      // nearly every keystroke, which would re-announce the whole list each
      // time. The engine's own words sit beside the field instead.
      blockers.push(
        "The request body is not valid JSON yet. Nothing is sent until it parses.",
      );
    }
    if (body?.kind === "unsupported") {
      blockers.push(
        `PayPal Emulator can only author JSON bodies, and this operation takes ${body.mediaTypes.join(", ")}. Send it with curl or your own client instead.`,
      );
    }
    if (!operation.emulated && target === "emulator") {
      blockers.push(
        `The local emulator does not serve ${operation.method} ${operation.path}. Switch to ${MODE_LABEL.sandbox} with ${MODE_CONTROL_LOCATION} to send it.`,
      );
    }
    if (build && !build.ok) blockers.push(build.error);
  }

  function send() {
    if (!operation || blockers.length > 0 || sending.isPending) return;
    setAnswer(null);
    sending.run(
      async () => {
        const result = await sendExplorerRequest(draft);
        // Read straight off the result: a refusal's field-level violations
        // are the payload, and `run`'s failure path only carries the message.
        setViolations(result.violations ?? []);
        return result;
      },
      {
        onSuccess: (result) => {
          setAnswer({
            status: result.status,
            body: result.responseBody,
            target: result.target,
            durationMs: result.durationMs,
            ...(result.debugId ? { debugId: result.debugId } : {}),
            ...(result.requestId ? { requestId: result.requestId } : {}),
          });
        },
      },
    );
  }

  // A failed submit moves focus to the summary, so the reason is the next
  // thing read rather than something to hunt for above the button.
  useEffect(() => {
    if (sending.error) summaryRef.current?.focus();
  }, [sending.error]);

  const family = index.families.find(
    (candidate) => candidate.key === operation?.family,
  );
  const pathNames = operation ? pathParameterNames(operation.path) : [];
  const queryParameters: CatalogParameter[] = operation
    ? operation.parameters.filter((parameter) => parameter.in === "query")
    : [];
  const headerRows = useMemo<CatalogParameter[]>(() => {
    if (!operation) return [];
    const declared = operation.parameters.filter(
      (parameter) => parameter.in === "header",
    );
    const declares = (name: string) =>
      declared.some(
        (parameter) => parameter.name.toLowerCase() === name.toLowerCase(),
      );
    // The idempotency key belongs on every mutating call, whether or not the
    // document happens to declare the header for this endpoint, and the
    // negative-testing switch on every endpoint PayPal documents it for. One
    // list, so the forwarded and the refused rows cannot drift into two
    // renderings.
    return [
      ...(isMutating(operation.method) && !declares(REQUEST_ID_PARAMETER.name)
        ? [REQUEST_ID_PARAMETER]
        : []),
      ...declared,
      ...(MOCK_OPERATION_IDS.includes(operation.id) &&
      !declares(MOCK_RESPONSE_HEADER)
        ? [MOCK_RESPONSE_PARAMETER]
        : []),
    ];
  }, [operation]);
  const scenarios = operation ? scenariosFor(operation.id) : [];
  // `?scenario=` preselects a scenario, which is how the Test Lab and a
  // recorded request hand one over: only one PayPal documents for this
  // operation, and only picked, so its values wait for "Insert values".
  const linkedScenario = searchParams.get("scenario");
  const shownScenarioId =
    scenarioChoice ??
    (linkedScenario &&
    operation &&
    scenarioForOperation(linkedScenario, operation.id)
      ? linkedScenario
      : "");
  const appliedScenario = appliedScenarioId
    ? scenarioById(appliedScenarioId)
    : null;
  // PayPal Emulator's own orders are offered for the `{id}` of every Orders call
  // that addresses one: the only resource ids PayPal Emulator holds a list of.
  const ordersPath =
    operation?.path.startsWith("/v2/checkout/orders/{id}") === true;

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_26rem] xl:grid-cols-[minmax(0,1fr)_32rem]">
      {/* Request above answer, both in one sticky rail: the exact outgoing
          call stays on screen while a field eight levels down is edited,
          which is the whole reason the preview exists and is what Square's
          explorer and Stripe's Workbench both do. The answer sits under it
          so a send does not move either one.

          On a phone the rail comes FIRST, so the last answer stays near the
          picker instead of below a form that can be a screen and a half.

          A plain div, not an <aside>: the nav rail is already a
          complementary landmark, and a second unlabelled one is a landmark a
          screen-reader user cannot tell apart (axe landmark-unique). Both
          panes are labelled regions in their own right, which is the
          landmark that earns its place here. */}
      <div className="order-1 flex min-w-0 flex-col gap-5 lg:order-2 lg:sticky lg:top-6 lg:self-start">
        {build && <RequestPreview build={build} />}
        <ResponsePane answer={answer} pending={sending.isPending} />
      </div>

      <div className="order-2 flex min-w-0 flex-col gap-5 lg:order-1">
        <OperationPicker
          operations={index.operations}
          families={index.families}
          selectedId={operationId}
          onSelect={selectOperation}
          inputRef={searchRef}
        />

        {loading.error && (
          <div
            role="alert"
            className="rounded-lg border border-red-800 bg-red-950/50 px-4 py-3"
          >
            <p className="text-sm text-red-400">
              {loading.error} The operation stays off screen until its contract
              loads.
            </p>
            {operationId !== null && (
              <Button
                className="mt-3"
                onClick={() => {
                  requestedId.current = null;
                  setRetryCount((count) => count + 1);
                }}
              >
                Try again
              </Button>
            )}
          </div>
        )}

        {/* Keyed off the URL rather than off `isPending`: on a permalink load
            the first render happens before the transition starts, and reading
            the pending flag there flashed the "Search for an operation" empty
            state for a frame. */}
        {!operation && operationId !== null && !loading.error && (
          <p
            role="status"
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4 text-sm text-zinc-400"
          >
            Loading {operationId} from the catalog…
          </p>
        )}

        {!operation && operationId === null && !loading.error && (
          <section
            aria-labelledby="explorer-quick-requests"
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-6"
          >
            <h2
              id="explorer-quick-requests"
              className="text-sm font-semibold text-zinc-100"
            >
              Quick requests
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              Choose a common GET request. It opens ready to send, with no
              required inputs.
            </p>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {quickOperations.map((quickOperation) => (
                <Button
                  key={quickOperation.id}
                  size="none"
                  // Opens with the face's own words in its order (method,
                  // summary, path) so a speech-input user can say what they
                  // see (WCAG 2.5.3, Label in Name); the verb follows.
                  aria-label={`${quickOperation.method} ${quickOperation.summary} ${quickOperation.path}: build request`}
                  onClick={() => selectOperation(quickOperation.id)}
                  className="min-h-16 w-full flex-col items-start gap-1 p-3 text-left"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <MethodChip method={quickOperation.method} />{" "}
                    <span className="text-xs font-medium text-zinc-200">
                      {quickOperation.summary}
                    </span>
                  </span>
                  <OperationPath
                    path={quickOperation.path}
                    className="text-[11px] text-zinc-400"
                  />
                </Button>
              ))}
            </div>
            <div className="mt-5 border-t border-zinc-800 pt-4">
              <p className="text-xs text-zinc-400">
                Search all {index.operations.length} operations from
                PayPal&apos;s published API documents, pinned at commit{" "}
                <code className="font-mono text-zinc-300">
                  {index.commit.slice(0, 7)}
                </code>
                .
              </p>
              <Button
                className="mt-3"
                onClick={() => searchRef.current?.focus()}
              >
                Search all operations
              </Button>
            </div>
          </section>
        )}

        {/* `detail &&` as well as `operation &&`: the schema table the body
            form needs lives on the detail, and narrowing the derived
            `operation` does not narrow what it was derived from. */}
        {detail && operation && (
          <>
            <section
              aria-labelledby="explorer-operation-title"
              className="rounded-lg border border-zinc-800 bg-zinc-900"
            >
              <div className="border-b border-zinc-800 px-5 py-4">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <MethodChip method={operation.method} />
                  <OperationPath
                    path={operation.path}
                    className="min-w-0 text-sm text-zinc-200"
                  />
                </div>
                <h2
                  id="explorer-operation-title"
                  className="mt-2 text-sm font-semibold text-zinc-100"
                >
                  {operation.summary}
                </h2>
                {operation.description && (
                  <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                    {plainText(operation.description)}
                  </p>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <span className="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
                    {family
                      ? `${family.title} v${family.version}`
                      : operation.family}
                  </span>
                  {operation.emulated ? (
                    <span className="rounded border border-violet-900/50 bg-violet-950/30 px-1.5 py-0.5 text-[10px] font-medium text-violet-300">
                      The local emulator serves this operation
                    </span>
                  ) : (
                    <span className="rounded border border-amber-900/50 bg-amber-950/30 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
                      Needs the {MODE_LABEL.sandbox}
                    </span>
                  )}
                  {operation.deprecated && (
                    <span className="rounded border border-red-900/50 bg-red-950/30 px-1.5 py-0.5 text-[10px] font-medium text-red-400">
                      Deprecated
                    </span>
                  )}
                  <a
                    href={operation.docs}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="rounded text-xs text-blue-400 underline underline-offset-2 hover:text-blue-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500"
                  >
                    PayPal reference <span aria-hidden="true">↗</span>
                    <span className="sr-only">(opens in a new tab)</span>
                  </a>
                </div>
              </div>
            </section>

            {scenarios.length > 0 && (
              <section
                aria-labelledby="explorer-scenarios-title"
                className="rounded-lg border border-zinc-800 bg-zinc-900 p-5"
              >
                <SectionLabel
                  as="h3"
                  id="explorer-scenarios-title"
                  className="text-[10px]"
                >
                  Test scenarios
                </SectionLabel>
                <p className="mt-2 text-xs text-zinc-400">
                  PayPal&apos;s documented test values for this operation, and
                  only for this one: each is listed where PayPal documents it.
                  Pick one to read the answer to expect, then insert its values
                  into the request below.
                </p>
                <div className="mt-3">
                  <ScenarioPicker
                    idPrefix="explorer"
                    scenarios={scenarios}
                    selectedId={shownScenarioId}
                    onSelect={setScenarioChoice}
                    action={(scenario) => (
                      <>
                        <Button
                          variant="primary"
                          onClick={insertScenario}
                          disabled={jsonError !== null}
                          aria-describedby={
                            jsonError
                              ? "explorer-scenario-insert-blocked"
                              : undefined
                          }
                        >
                          {appliedScenarioId === scenario.id
                            ? "Insert values again"
                            : "Insert values"}
                        </Button>
                        {jsonError && (
                          <p
                            id="explorer-scenario-insert-blocked"
                            className="text-xs text-red-400"
                          >
                            The request body is not valid JSON yet. Fix it in
                            the JSON view to insert these values.
                          </p>
                        )}
                      </>
                    )}
                  />
                </div>
                {/* Always rendered, so the announcement is heard: a live
                    region that mounts with its text already in it is not. */}
                <div role="status" aria-live="polite" className="mt-3">
                  {appliedScenario && (
                    <div className="flex flex-wrap items-center gap-3 rounded border border-violet-900/50 bg-violet-950/30 px-3 py-2">
                      <p className="text-xs text-violet-300">
                        The request below carries the values of{" "}
                        <strong className="font-medium">
                          {appliedScenario.label}
                        </strong>
                        . Review or edit them before you send; the recorded
                        request links back to this scenario.
                      </p>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setAppliedScenarioId(null)}
                      >
                        Detach the scenario
                      </Button>
                    </div>
                  )}
                </div>
              </section>
            )}

            <form
              onSubmit={(event) => {
                event.preventDefault();
                send();
              }}
              // Cmd/Ctrl + Enter sends from anywhere in the form, including
              // from inside the JSON editor where Enter is a newline.
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                if (!event.metaKey && !event.ctrlKey) return;
                event.preventDefault();
                send();
              }}
              className="flex flex-col gap-5"
            >
              {sending.error && (
                <div
                  ref={summaryRef}
                  tabIndex={-1}
                  role="alert"
                  className="rounded-lg border border-red-800 bg-red-950/50 px-4 py-3"
                >
                  <p className="text-sm font-medium text-red-300">
                    PayPal Emulator did not send this request
                  </p>
                  <p className="mt-1 text-xs text-red-400">{sending.error}</p>
                  {violations.length > 0 && (
                    <ul className="mt-2 flex flex-col gap-1 text-xs text-red-400">
                      {violations.map((violation) => (
                        <li
                          key={`${violation.location}:${violation.field}:${violation.issue}`}
                        >
                          <span className="font-mono break-all">
                            {violation.field}
                          </span>{" "}
                          {violation.description}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {pathNames.length > 0 && (
                <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
                  <SectionLabel as="h3" className="text-[10px]">
                    Path parameters
                  </SectionLabel>
                  <div className="mt-3 flex flex-col gap-3">
                    {pathNames.map((name) => {
                      const value = pathParams[name] ?? "";
                      const problem =
                        value.trim() === ""
                          ? null
                          : pathParameterProblem(name, value);
                      const declared = operation.parameters.find(
                        (parameter) =>
                          parameter.in === "path" && parameter.name === name,
                      );
                      return (
                        <div key={name}>
                          <label
                            htmlFor={`explorer-path-${name}`}
                            className="block text-xs font-medium text-zinc-400"
                          >
                            {name}{" "}
                            <span className="font-normal text-zinc-400">
                              (required)
                            </span>
                          </label>
                          <Input
                            id={`explorer-path-${name}`}
                            value={value}
                            spellCheck={false}
                            aria-describedby={`explorer-path-${name}-help`}
                            {...(problem ? { "aria-invalid": true } : {})}
                            onChange={(event) =>
                              setPathParams((previous) => ({
                                ...previous,
                                [name]: event.target.value,
                              }))
                            }
                          />
                          <p
                            id={`explorer-path-${name}-help`}
                            className={`mt-1 text-xs ${problem ? "text-red-400" : "text-zinc-400"}`}
                          >
                            {problem ??
                              (declared?.description
                                ? plainText(declared.description)
                                : "Part of the path, so the request needs it.")}
                          </p>
                          {ordersPath &&
                            name === "id" &&
                            knownOrders.length > 0 && (
                              <div className="mt-2">
                                <label
                                  htmlFor="explorer-known-order"
                                  className="block text-xs font-medium text-zinc-400"
                                >
                                  Known order (optional)
                                </label>
                                <Select
                                  id="explorer-known-order"
                                  value={
                                    knownOrders.some(
                                      (order) => order.id === value,
                                    )
                                      ? value
                                      : ""
                                  }
                                  onChange={(event) =>
                                    setPathParams((previous) => ({
                                      ...previous,
                                      [name]: event.target.value,
                                    }))
                                  }
                                >
                                  <option value="">Choose an order</option>
                                  {knownOrders.map((order) => (
                                    <option key={order.id} value={order.id}>
                                      {order.id} · {order.status}
                                    </option>
                                  ))}
                                </Select>
                              </div>
                            )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {queryParameters.length > 0 && (
                <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
                  <SectionLabel as="h3" className="text-[10px]">
                    Query parameters
                  </SectionLabel>
                  <div className="mt-3 flex flex-col gap-3">
                    {queryParameters.map((parameter) => (
                      <div key={parameter.name}>
                        <label
                          htmlFor={`explorer-query-${parameter.name}`}
                          className="block text-xs font-medium text-zinc-400"
                        >
                          {parameter.name}{" "}
                          <span className="font-normal text-zinc-400">
                            {parameter.required ? "(required)" : "(optional)"}
                          </span>
                        </label>
                        <Input
                          id={`explorer-query-${parameter.name}`}
                          value={queryParams[parameter.name] ?? ""}
                          spellCheck={false}
                          {...(parameter.example
                            ? { placeholder: parameter.example }
                            : {})}
                          {...(parameter.description
                            ? {
                                "aria-describedby": `explorer-query-${parameter.name}-help`,
                              }
                            : {})}
                          onChange={(event) =>
                            setQueryParams((previous) => ({
                              ...previous,
                              [parameter.name]: event.target.value,
                            }))
                          }
                        />
                        {parameter.description && (
                          <p
                            id={`explorer-query-${parameter.name}-help`}
                            className="mt-1 text-xs text-zinc-400"
                          >
                            {plainText(parameter.description)}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
                <SectionLabel as="h3" className="text-[10px]">
                  Headers
                </SectionLabel>
                <div className="mt-3 flex flex-col gap-3">
                  {headerRows.map((parameter) => {
                    const id = `explorer-header-${parameter.name}`;
                    const forwarded = isForwarded(parameter.name);
                    const isRequestId =
                      parameter.name.toLowerCase() === "paypal-request-id";
                    return (
                      <div key={parameter.name}>
                        <label
                          htmlFor={id}
                          className="block text-xs font-medium text-zinc-400"
                        >
                          {parameter.name}{" "}
                          <span className="font-normal text-zinc-400">
                            {parameter.required ? "(required)" : "(optional)"}
                          </span>
                        </label>
                        <Input
                          id={id}
                          value={headers[parameter.name] ?? ""}
                          // `readOnly` and not `disabled`: a disabled field
                          // leaves the tab order, and the refusal underneath
                          // it is tied to the field with `aria-describedby`,
                          // so a keyboard user would never hear why the
                          // header is there and empty.
                          readOnly={!forwarded}
                          aria-disabled={forwarded ? undefined : true}
                          spellCheck={false}
                          aria-describedby={`${id}-help`}
                          className={
                            forwarded ? "" : "bg-zinc-900 text-zinc-400"
                          }
                          onChange={(event) =>
                            setHeaders((previous) => ({
                              ...previous,
                              [parameter.name]: event.target.value,
                            }))
                          }
                        />
                        <p
                          id={`${id}-help`}
                          className="mt-1 text-xs text-zinc-400"
                        >
                          {forwarded
                            ? isRequestId
                              ? "PayPal answers a retry of this id with the first answer, so sending the same draft again is safe."
                              : parameter.description
                                ? plainText(parameter.description)
                                : "Forwarded as it is typed."
                            : headerRefusal(parameter.name)}
                        </p>
                        {forwarded && isRequestId && (
                          <Button
                            size="sm"
                            className="mt-2"
                            onClick={() =>
                              setHeaders((previous) => ({
                                ...previous,
                                [parameter.name]: newRequestId(),
                              }))
                            }
                          >
                            Generate a new id
                          </Button>
                        )}
                      </div>
                    );
                  })}

                  {headerRows.length === 0 && (
                    <p className="text-xs text-zinc-400">
                      This operation declares no headers of its own. PayPal
                      Emulator sends the bearer token it mints and nothing else.
                    </p>
                  )}
                </div>
              </section>

              {body?.kind === "unsupported" && (
                <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
                  <SectionLabel as="h3" className="text-[10px]">
                    Body
                  </SectionLabel>
                  <p className="mt-2 text-xs text-zinc-400">
                    PayPal publishes this body as {body.mediaTypes.join(", ")}.
                    PayPal Emulator authors JSON only, so this operation is here
                    to read rather than to send. The reference link above has
                    the field list.
                  </p>
                </section>
              )}

              {body?.kind === "json" && (
                <section className="rounded-lg border border-zinc-800 bg-zinc-900 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <SectionLabel as="h3" className="text-[10px]">
                      Body
                    </SectionLabel>
                    <div
                      role="tablist"
                      aria-label="Body editor"
                      onKeyDown={onTabKeyDown}
                      className="flex gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1"
                    >
                      {(["form", "json"] as const).map((view) => (
                        <Button
                          key={view}
                          role="tab"
                          id={`explorer-body-tab-${view}`}
                          aria-selected={bodyView === view}
                          aria-controls={`explorer-body-panel-${view}`}
                          tabIndex={bodyView === view ? 0 : -1}
                          variant="ghost"
                          size="none"
                          onClick={() => setBodyView(view)}
                          className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
                            bodyView === view
                              ? "border-zinc-600 bg-zinc-800 text-zinc-50 hover:text-zinc-50"
                              : "border-transparent hover:text-zinc-300"
                          }`}
                        >
                          {view === "form" ? "Form" : "JSON"}
                        </Button>
                      ))}
                    </div>
                  </div>

                  {body.description && (
                    <p className="mt-2 text-xs text-zinc-400">
                      {plainText(body.description)}
                    </p>
                  )}

                  {examples.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-end gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
                      {examples.length > 1 && (
                        <div className="min-w-0 flex-1">
                          <label
                            htmlFor="explorer-example"
                            className="block text-xs font-medium text-zinc-400"
                          >
                            PayPal example
                          </label>
                          <Select
                            id="explorer-example"
                            value={exampleName}
                            onChange={(event) =>
                              setExampleName(event.target.value)
                            }
                          >
                            {examples.map((example) => (
                              <option key={example.name} value={example.name}>
                                {example.summary
                                  ? `${example.summary} (${example.name})`
                                  : example.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                      )}
                      <div className="min-w-0">
                        <Button onClick={loadExample}>
                          Replace the body with this example
                        </Button>
                        <p className="mt-1 text-xs text-zinc-400">
                          {examples.length > 1
                            ? `${examples.length} examples published with this operation. Nothing is loaded until you ask.`
                            : `One example published with this operation: ${examples[0]?.summary ?? examples[0]?.name}. Nothing is loaded until you ask.`}
                        </p>
                      </div>
                    </div>
                  )}

                  <div
                    role="tabpanel"
                    id="explorer-body-panel-form"
                    aria-labelledby="explorer-body-tab-form"
                    hidden={bodyView !== "form"}
                    className="mt-3"
                  >
                    <SchemaForm
                      schema={body.schema}
                      schemas={detail.schemas}
                      value={bodyValue}
                      onChange={editForm}
                      violations={violations}
                      idPrefix="explorer-body"
                    />
                  </div>

                  <div
                    role="tabpanel"
                    id="explorer-body-panel-json"
                    aria-labelledby="explorer-body-tab-json"
                    hidden={bodyView !== "json"}
                    className="mt-3"
                  >
                    <label
                      htmlFor="explorer-body-json"
                      className="block text-xs font-medium text-zinc-400"
                    >
                      Request body as JSON
                    </label>
                    <textarea
                      id="explorer-body-json"
                      value={bodyText}
                      onChange={(event) => editJson(event.target.value)}
                      rows={14}
                      spellCheck={false}
                      aria-describedby={
                        jsonError
                          ? "explorer-body-json-help explorer-body-json-error"
                          : "explorer-body-json-help"
                      }
                      {...(jsonError ? { "aria-invalid": true } : {})}
                      className={cn(
                        FIELD_CLASS,
                        "resize-y aria-invalid:border-red-700",
                      )}
                    />
                    <p
                      id="explorer-body-json-help"
                      className="mt-1 text-xs text-zinc-400"
                    >
                      Edits reach the form as soon as the text parses. Until
                      then the form keeps the last value that did.
                    </p>
                    {/* No `role="alert"`: the engine's message carries a
                        character position, so an assertive region would
                        interrupt a screen-reader user on nearly every
                        keystroke. The stable sentence is announced once by the
                        polite blocker list under Send, and this paragraph is
                        tied to the field with `aria-describedby`, which is
                        what reads it out on focus. */}
                    {jsonError && (
                      <p
                        id="explorer-body-json-error"
                        className="mt-2 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400"
                      >
                        {jsonError}
                      </p>
                    )}
                  </div>
                </section>
              )}

              <div className="flex flex-col gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  disabled={blockers.length > 0 || sending.isPending}
                  aria-describedby="explorer-send-blocked"
                  className="max-w-full font-mono"
                >
                  {sending.isPending ? (
                    "Sending…"
                  ) : (
                    <span className="break-all text-left">
                      {operation.method} {operation.path}
                    </span>
                  )}
                </Button>
                <p className="text-xs text-zinc-400">
                  Cmd or Ctrl with Enter sends from anywhere in this form.
                </p>
                <div id="explorer-send-blocked" aria-live="polite">
                  {blockers.length > 0 && (
                    <ul className="flex flex-col gap-1">
                      {blockers.map((reason) => (
                        <li
                          key={reason}
                          className="rounded border border-amber-900/50 bg-amber-950/30 px-3 py-1.5 text-xs text-amber-400"
                        >
                          {reason}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </form>
            {/* The draft as a reusable step: the same draft Send would send,
                re-built on the server by addStepToWorkflow (#361). Under
                Send, outside the form (it is a form of its own), and NOT in
                the sticky rail: opened there it made the rail taller than
                the dashboard's scroll area (822px against 595px at
                1280x720), and a stuck rail never scrolls its own bottom
                into view, so "Add as a step" sat below the window even
                with keyboard focus on it (#920). Collapsed, and the form
                is mounted only while open, so the saved workflows are read
                when the developer asks to save rather than on every edit
                that makes the draft buildable. Controlled, so a draft that
                stops building and builds again keeps it open. */}
            {build?.ok && (
              <details
                open={savingStep}
                onToggle={(event) => setSavingStep(event.currentTarget.open)}
                className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-3"
              >
                <summary className="cursor-pointer text-sm font-medium text-zinc-200">
                  Save as a workflow step
                </summary>
                {savingStep && (
                  <AddToWorkflow
                    source={{ kind: "explorer", draft }}
                    className="mt-3"
                  />
                )}
              </details>
            )}
          </>
        )}
      </div>
    </div>
  );
}
