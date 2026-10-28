"use server";

/**
 * The API Explorer's two Server Actions: hand one operation's published
 * contract to the page, and send one request the developer authored against
 * it.
 *
 * The send goes through PayPal Emulator's own recording proxy (`/api/paypal`) on
 * loopback rather than straight at the target, for the same two reasons the
 * replay does (app/actions/requests.ts): the proxy is where the header
 * allow-list and the redaction live, so an Explorer request is forwarded and
 * stored under exactly the rules every other request through PayPal Emulator gets; and
 * the proxy RECORDS the call, so a request sent from this page lands on the
 * API Requests page as a row beside the developer's own traffic instead of
 * being an exchange only the Explorer ever saw. A page that bypassed the proxy
 * would need its own copy of both, and a copy is what drifts.
 *
 * Nothing about the request comes from the browser except the values: the
 * method and the path template are read out of the pinned catalog, the token
 * is minted here, and the draft is validated against the published document
 * before anything leaves the machine. Gated with `assertLocalRequest` for the
 * reason the replay is: this drives an outbound call from the developer's
 * machine with their credentials attached, so a tunnelled or cross-origin
 * invocation is refused here and not left to proxy.ts alone.
 */

import { headers } from "next/headers";
import {
  assertLocalRequest,
  fail,
  failMint,
  failProxyUnreachable,
  LOOPBACK_TIMEOUT_MS,
  refreshDashboard,
  type ActionResult,
  refuseInSnapshot,
} from "@/app/actions/result";
import { isOffline } from "@/lib/env";
import { getPayPalToken } from "@/lib/paypal-api";
import { paypalEmulatorOriginHeader } from "@/lib/proxy-headers";
import { redactForStorage } from "@/lib/redact";
import {
  CATALOG_INDEX,
  catalogOperation,
  catalogOperationDetail,
  enforceableParameterSchema,
} from "@/lib/explorer/catalog";
import { blankRequiredFields } from "@/lib/explorer/form";
import {
  buildExplorerRequest,
  type ExplorerDraft,
} from "@/lib/explorer/request";
import type {
  CatalogOperationDetail,
  ExplorerViolation,
} from "@/lib/explorer/types";
import { FAMILY_ISSUES } from "@/lib/emulator/openapi";
import {
  bodyViolations,
  parameterViolations,
} from "@/lib/emulator/openapi/schema";
import {
  invalid,
  SHAPE_NAMED_ISSUES,
  type ValidationDetail,
} from "@/lib/emulator/validate";
import { resolveTestLabMode, type TestLabTarget } from "@/lib/test-lab";
import {
  changedScenarioValues,
  SCENARIO_HEADER,
  scenarioForOperation,
} from "@/lib/sandbox-scenarios";

/**
 * An operation id is a key into a fixed table of 102 entries, and the longest
 * one the generator emits is 68 characters. A browser can send any string, so
 * the key is capped before the lookup: an unbounded string is otherwise an
 * unbounded key.
 */
const MAX_OPERATION_ID = 200;

/**
 * The largest body the Explorer will parse. The proxy's own ceiling is 1 MB
 * (MAX_REQUEST_BODY_BYTES in app/api/paypal/[...path]/route.ts) and has to
 * cover a multipart upload; a body typed into a textarea is orders of
 * magnitude under it, so this is the honest limit for THIS surface, and it
 * keeps an unbounded string from a browser out of JSON.parse.
 */
const MAX_BODY_AUTHORED = 100_000;

/**
 * How much of the answer the response pane shows. The replay stops at 4 000
 * because its new row on the API Requests page holds the rest; here reading
 * the whole answer is the point of the page, so this matches what the proxy
 * itself stores (MAX_RESPONSE_BODY_STORED).
 */
const MAX_RESPONSE_SHOWN = 20_000;

/**
 * The one refusal both actions can reach, so an id the catalog does not
 * publish reads the same wherever it is noticed.
 */
function unknownOperation(id: string): string {
  return (
    `${id} is not in the pinned catalog, so PayPal Emulator has no published contract ` +
    "for it. Pick an operation from the list, or run node " +
    "scripts/vendor-openapi.mjs to rebuild the catalog from PayPal's " +
    "specifications."
  );
}

/** The id cap's refusal, or null when the id is short enough to look up. */
function operationIdProblem(id: string): string | null {
  if (id.length <= MAX_OPERATION_ID) return null;
  return (
    `That operation id is ${id.length.toLocaleString("en-US")} characters, ` +
    `over the ${MAX_OPERATION_ID}-character limit, so nothing was looked ` +
    "up. Pick an operation from the list."
  );
}

export type ExplorerOperationResult = ActionResult<{
  detail?: CatalogOperationDetail;
}>;

/**
 * One operation's contract: the operation itself plus only the `$ref` table it
 * reaches. Loaded on demand rather than shipped with the page, because the
 * whole catalog is 1.7 MB of schemas and a form needs one operation's worth.
 */
export async function loadExplorerOperation(
  operationId: string,
): Promise<ExplorerOperationResult> {
  await assertLocalRequest("API Explorer");

  const idProblem = operationIdProblem(operationId);
  if (idProblem) return fail(idProblem);

  const detail = catalogOperationDetail(operationId);
  if (!detail) return fail(unknownOperation(operationId));

  return { success: true, detail };
}

/**
 * What an answered send carries: the success member of {@link ExplorerSendResult}.
 * Required exactly where the action's one success `return` always sets the
 * field; optional only where it spreads the field in when present.
 */
type ExplorerAnswerFields = {
  /** The HTTP status the target answered with. Every answer has one. */
  status: number;
  /** What the target answered, as text, redacted and truncated for display. */
  responseBody: string;
  /** PayPal's debug id, when the answer carried one. */
  debugId?: string;
  /** The round trip through the loopback proxy, in milliseconds. */
  durationMs: number;
  /** The idempotency key that was sent, so the UI can deep-link the row. */
  requestId?: string;
  /** Where the proxy forwarded the request, read when the answer came back. */
  target: TestLabTarget;
};

/**
 * Split on `success`, so `status` is required exactly where the action sets
 * it: every answer reports `res.status`, and a send that could not happen is
 * `success: false`. Each member names the other's fields as `?: undefined`
 * rather than leaving them out (the answer's `error`, the refusal's answer
 * fields), so a caller can still read `result.status` or `result.error`
 * before narrowing and gets `number | undefined` or `string | undefined`
 * instead of a type error, while neither member can be built carrying them.
 *
 * The members are plain object types, not wrapped in `ActionResult<>`: the
 * wrapper would add nothing to the refusal, whose `success` and `error` are
 * already declared more tightly, and would let the answer carry an
 * `error?: string` that the action's one success `return` never sets. Both
 * members still satisfy `useServerAction`'s
 * `{ success: boolean; error?: string }`.
 */
export type ExplorerSendResult =
  | ({
      success: true;
      error?: undefined;
      violations?: undefined;
    } & ExplorerAnswerFields)
  | ({
      success: false;
      error: string;
      /** Populated only on a refusal this gate produced, never on an HTTP answer. */
      violations?: ExplorerViolation[];
    } & { [K in keyof ExplorerAnswerFields]?: undefined });

/**
 * Send one authored request and report what came back.
 *
 * A non-2xx answer is a SUCCESS here: an HTTP status is the thing the page
 * exists to show, and a 422 that the Explorer reported as its own failure
 * would teach the developer nothing about the API. `success: false` means
 * PayPal Emulator refused to send or could not send at all.
 */
export async function sendExplorerRequest(
  draft: ExplorerDraft,
): Promise<ExplorerSendResult> {
  await assertLocalRequest("API Explorer");
  const frozen = refuseInSnapshot("Sending an API Explorer request");
  if (frozen) return frozen;

  const idProblem = operationIdProblem(draft.operationId);
  if (idProblem) return fail(idProblem);

  // The catalog is the authority for WHAT is called. The method and the path
  // template are read from the entry, never taken from the draft, so a
  // browser can choose an operation and fill in values and cannot address an
  // endpoint PayPal does not publish.
  const operation = catalogOperation(draft.operationId);
  if (!operation) return fail(unknownOperation(draft.operationId));

  // Deliberately the same call the preview made in the browser. The preview is
  // a DISPLAY: it can be stale, and it can be skipped entirely by anything
  // that posts to this action directly. This run is the gate.
  const built = buildExplorerRequest(operation, draft);
  if (!built.ok) return fail(built.error);
  const request = built.request;

  // A scenario is refused rather than dropped when PayPal does not document
  // it for this endpoint: recording the call against it would claim a test
  // that was never run, and sending it without one would hide that the
  // pairing was wrong. The picker offers no such pairing, so this is the
  // gate for anything that posts here directly (#351).
  const scenario =
    draft.scenarioId === undefined
      ? null
      : scenarioForOperation(draft.scenarioId, operation.id);
  if (draft.scenarioId !== undefined && !scenario) {
    return fail(
      `PayPal does not document that test scenario for ${operation.id}, so ` +
        "the request was not sent. Pick a scenario from the list for this " +
        "operation, or detach it and send the request as it is.",
    );
  }

  if (operation.requestBody?.kind === "unsupported") {
    return fail(
      `${operation.id} takes a ` +
        `${operation.requestBody.mediaTypes.join(" or ")} body, which the ` +
        "Explorer cannot author: it sends application/json only. The " +
        "operation is listed so it reads as published rather than missing. " +
        "Send this one from your own app through PayPal Emulator's proxy, which " +
        "forwards any content type and records it the same way.",
    );
  }

  // undefined, not null: `bodyViolations` treats an absent body as absent and
  // reports nothing, where a null body is a scalar where the document says
  // object and earns MALFORMED_REQUEST_JSON. An operation the developer has
  // not typed a body for yet is the first case, not the second.
  let parsedBody: unknown;
  if (request.body !== undefined) {
    if (request.body.length > MAX_BODY_AUTHORED) {
      return fail(
        "The request body is " +
          `${request.body.length.toLocaleString("en-US")} characters, over ` +
          `the ${MAX_BODY_AUTHORED.toLocaleString("en-US")}-character limit ` +
          "the Explorer parses. Shorten it, or send a body this large from " +
          "your own app through PayPal Emulator's proxy.",
      );
    }
    try {
      parsedBody = JSON.parse(request.body);
    } catch (err) {
      return fail(
        `The request body is not valid JSON: ${
          err instanceof Error ? err.message : "it could not be parsed"
        }.`,
      );
    }
  }

  // The one `required` in the document the gate used to leave to the round
  // trip. A required query or header parameter is refused in
  // `buildExplorerRequest`, and the walker below says nothing at all about an
  // ABSENT body, so an emptied textarea on `POST /v2/checkout/orders` went to
  // the target with no body and no Content-Type and came back a 400 the
  // document had already answered.
  if (
    operation.requestBody?.kind === "json" &&
    operation.requestBody.required &&
    parsedBody === undefined
  ) {
    return fail(
      "This operation requires a JSON body, so the request was not sent. " +
        "Add a body and send again.",
    );
  }

  // The pairing above is all the proxy can check, so the values are checked
  // here: a scenario still attached after its card name, its body or its
  // mock header was edited away would be recorded against a test the
  // request no longer runs. Read off what is sent, the built headers and
  // the parsed body, not off the draft as typed.
  if (scenario) {
    const changed = changedScenarioValues(scenario, {
      body: parsedBody,
      headers: request.headers,
    });
    if (changed.length > 0) {
      return fail(
        `The values the test scenario ${scenario.label} inserted were ` +
          `changed (${changed.join(", ")}), so the request was not sent: ` +
          "it would be recorded as a test it no longer runs. Insert the " +
          "values again, or detach the scenario and send the request as it is.",
      );
    }
  }

  // Same BY_ID table `catalogOperation` just answered from, so this is the
  // `$ref` closure for an operation already found rather than a second lookup
  // that can disagree. The null branch is refused rather than asserted away:
  // `!` here is how an empty schema table, and with it a gate that reports no
  // violations, would get past review.
  const detail = catalogOperationDetail(draft.operationId);
  if (!detail) return fail(unknownOperation(draft.operationId));

  // Keyed by the slice's own `source`, exactly as lib/emulator/openapi does
  // it: the upstream path is the one field that names the family and cannot
  // drift out of step with the file. Absent from the table means the family's
  // refusals are named after the shape that caught them.
  const family = CATALOG_INDEX.families.find(
    (entry) => entry.key === operation.family,
  );
  const vocabulary =
    (family ? FAMILY_ISSUES[family.source] : undefined) ?? SHAPE_NAMED_ISSUES;

  // Validated against the published document BEFORE anything is sent, and
  // this runs against the sandbox too, not just the emulator: it is the same
  // contract PayPal publishes, the refusal names the field, and a round trip
  // that comes back MISSING_REQUIRED_PARAMETER teaches nothing the document
  // already said. The rules are `specViolations`' rules (the emulator's
  // pre-dispatch gate), applied to a draft instead of to an inbound request.
  const details: ValidationDetail[] = [];
  if (operation.requestBody?.kind === "json") {
    details.push(
      ...bodyViolations(
        operation.requestBody.schema,
        parsedBody,
        detail.schemas,
        vocabulary,
      ),
    );
    // The presence rule the published document does not carry: `walk` counts
    // `""` as present, so a required string with no `minLength`, `pattern` or
    // `enum` reaches the target blank and is refused there instead
    // (`isBlank`, lib/emulator/validate.ts). `url` on
    // `POST /v1/notifications/webhooks` is one, and the form seeds exactly
    // that blank, so the page would promise a pre-dispatch refusal it did not
    // make.
    for (const blank of blankRequiredFields(
      operation.requestBody.schema,
      detail.schemas,
      parsedBody,
    )) {
      // A field some other published rule already refuses keeps THAT
      // refusal, so one blank field never reports twice: a blank past
      // `minLength` is INVALID_STRING_LENGTH and a blank against a `pattern`
      // is INVALID_PARAMETER_SYNTAX. Asked of the walker rather than guessed
      // from the keywords, because a pattern that matches the empty string
      // catches nothing.
      const already = bodyViolations(
        blank.schema,
        "",
        detail.schemas,
        vocabulary,
      );
      if (already.length > 0) continue;
      details.push(
        invalid(
          "MISSING_REQUIRED_PARAMETER",
          blank.pointer,
          "A required field was left blank. Type a value and send again.",
        ),
      );
    }
  }
  for (const parameter of operation.parameters) {
    // A header has no `location` in PayPal's `details[]` vocabulary, and the
    // required ones are already refused by `buildExplorerRequest` above.
    if (parameter.in === "header") continue;

    const raw =
      parameter.in === "path"
        ? draft.pathParams[parameter.name]
        : draft.queryParams[parameter.name];

    // The same two skips the emulator's gate makes. An absent parameter is
    // not this gate's business: `required` is enforced where the parameter's
    // other rules live, which for a path parameter is `buildExplorerRequest`
    // and for a query parameter is the target. An empty query value is absent
    // for the reason it is at PayPal: `?dispute_state=` is a filter that was
    // not applied, and it is dropped before the request is built.
    if (raw === undefined || (parameter.in === "query" && raw.trim() === "")) {
      continue;
    }

    // Relaxed first: the catalog keeps PayPal's parameter `pattern` verbatim
    // for the developer to read, and enforcing it here would refuse
    // `ORD-4KJ2M9` against Orders v2's own `^[A-Z0-9]+$` — every id the
    // emulator mints. `enforceableParameterSchema` is where that reasoning
    // lives, and it is the same relaxation the emulator's slices make.
    //
    // Trimmed, because trimmed is what `buildExplorerRequest` puts on the
    // wire; undecorated by percent-encoding, because a published rule
    // describes the id and not its URL spelling.
    details.push(
      ...parameterViolations(
        enforceableParameterSchema(parameter.schema, detail.schemas),
        raw.trim(),
        parameter.name,
        parameter.in,
        detail.schemas,
        vocabulary,
      ),
    );
  }

  if (details.length > 0) {
    const violations: ExplorerViolation[] = details.map((entry) => ({
      // PayPal's own MALFORMED_REQUEST_JSON example carries no field, and the
      // walker starts a body at the empty pointer. The UI needs a key either
      // way, and "/" is the pointer the body's own refusal already uses.
      field:
        entry.field === undefined || entry.field === "" ? "/" : entry.field,
      location: entry.location,
      issue: entry.issue,
      description: entry.description,
    }));
    const one = violations.length === 1;
    return {
      success: false,
      error:
        `${violations.length} ${one ? "field does" : "fields do"} not match ` +
        "the contract PayPal publishes for this operation, so the request " +
        `was not sent: correct ${one ? "it" : "them"} and send again.`,
      violations,
    };
  }

  let token: string;
  try {
    token = await getPayPalToken();
  } catch (err) {
    return await failMint("the request", err);
  }

  // Loopback, and validated as such by assertLocalRequest above — so the
  // request reaches this PayPal Emulator's own proxy whatever port it runs on.
  const host = (await headers()).get("host");

  const startedAt = Date.now();
  let res: Response;
  let text: string;
  try {
    res = await fetch(`http://${host}/api/paypal${request.path}`, {
      method: operation.method,
      headers: {
        ...request.headers,
        authorization: `Bearer ${token}`,
        ...(draft.scenarioId ? { [SCENARIO_HEADER]: draft.scenarioId } : {}),
        // PayPal Emulator sent this, not the developer's app, so Health and the
        // Overview leave it out of "your app" (#1052).
        ...paypalEmulatorOriginHeader("explorer"),
      },
      ...(request.body === undefined ? {} : { body: request.body }),
      cache: "no-store",
      signal: AbortSignal.timeout(LOOPBACK_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    // A timeout names the bounded wait; undici's other failures say `fetch
    // failed` and nothing else. The request never left the machine: this
    // hop is loopback to PayPal Emulator's own proxy, so the dev server going away IS
    // the case, and the developer is the person who can start it again.
    return failProxyUnreachable(host, err);
  }
  const durationMs = Date.now() - startedAt;

  // The proxy recorded the call, so the API Requests page has a new row.
  refreshDashboard({ paths: ["/dashboard/requests"] });

  // The response pane is a display surface like the log is, so it gets the
  // log's redaction: a vault or card answer carries a `number`, and no part
  // of PayPal Emulator has ever shown one.
  const { responseBody } = redactForStorage({
    path: request.path,
    requestBody: "",
    responseBody: text,
  });
  const debugId = res.headers.get("paypal-debug-id");
  // Read back out of the built headers rather than the draft: the build is
  // what decided the case and whether the header was sent at all, and the
  // idempotency key is what deep-links the recorded row.
  const requestId = Object.entries(request.headers).find(
    ([name]) => name.toLowerCase() === "paypal-request-id",
  )?.[1];

  return {
    success: true,
    status: res.status,
    responseBody:
      responseBody.length > MAX_RESPONSE_SHOWN
        ? `${responseBody.slice(0, MAX_RESPONSE_SHOWN)}… [truncated]`
        : responseBody,
    target: resolveTestLabMode({ offline: await isOffline() }).target,
    durationMs,
    ...(debugId ? { debugId } : {}),
    ...(requestId ? { requestId } : {}),
  };
}
