/**
 * Webhooks v1 — endpoint management, the stored deliveries, the signing
 * certificate, and signature verification.
 * https://developer.paypal.com/docs/api/webhooks/v1/
 *
 * Four surfaces an integration touches offline:
 *   • endpoints — register, list and delete them programmatically. Offline
 *     DELIVERY still goes to PAYPAL_EMULATOR_FORWARD_URL; registered endpoints are
 *     stored and listable, matching how PayPal Emulator's own UI manages them.
 *   • events — read a delivery back and ask for it again (`self` and
 *     `resend`, the two links every delivery carries).
 *   • certs — the certificate `PAYPAL-CERT-URL` points at, so a handler can
 *     verify a delivery ITSELF, with no API call, exactly as PayPal's own
 *     Node sample does.
 *   • verify-webhook-signature — real work, not a stub: PayPal Emulator signs every
 *     delivery, so an untampered one verifies and any modification fails.
 */

import { isDeepStrictEqual } from "node:util";
import {
  getSyncedWebhookEndpoints,
  insertWebhookEndpoint,
  removeWebhookEndpoint,
} from "@/lib/sync-store";
import { resendWebhookDelivery } from "@/lib/emulator/events";
import { getEvent, recordWebhookCertFetch } from "@/lib/webhook-store";
import {
  explainVerificationFailure,
  readVerifyPostback,
  stampHandlerVerdict,
} from "@/lib/handler-verification";
import {
  ORIGIN_HEADER,
  parsePayPalEmulatorOrigin,
  VERIFICATION_REASON_HEADER,
} from "@/lib/proxy-headers";
import {
  decideForward,
  FAULT_CASES,
  FORWARD_BLOCK_REASONS,
} from "@/lib/webhook-policy";
import {
  isEmulatorCertUrl,
  PAYPAL_AUTH_ALGO,
  verifyCertDelivery,
  verifyWebhookDelivery,
} from "@/lib/emulator/signature";
import { signingMaterial } from "@/lib/emulator/cert";
import {
  conforms,
  invalid,
  invalidRequest,
  required,
  requiredList,
  validate,
  validationFailure,
} from "@/lib/emulator/validate";
import { MALFORMED_BODY } from "@/lib/emulator/openapi/schema";
import {
  asObject,
  asString,
  buildWebhookEndpoint,
  debugId,
  legacyNotFound,
  legacyRefusal,
  notFound,
  randomId,
  serverError,
  type EmulatorResponse,
  type Json,
  type LegacyDetail,
} from "@/lib/emulator/wire";
import { nowIso } from "@/lib/now";

/** True only for an absolute http(s) URL — PayPal accepts nothing else. */
function isDeliverableUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function handleCreateWebhookEndpoint(
  body: Json,
): Promise<EmulatorResponse> {
  const invalid = validate([
    required(
      "/url",
      body.url,
      "The endpoint PayPal delivers events to. Real PayPal requires HTTPS; the emulator also accepts http:// for localhost work.",
    ),
    conforms(
      "/url",
      body.url,
      isDeliverableUrl,
      "The url must be an absolute http(s) URL.",
    ),
    requiredList(
      "/event_types",
      body.event_types,
      'The event types to subscribe to, e.g. [{ "name": "PAYMENT.CAPTURE.COMPLETED" }]. Use [{ "name": "*" }] for all of them.',
    ),
  ]);
  if (invalid) return invalid;

  const url = String(body.url);
  const eventTypes = (body.event_types as Array<{ name?: string }>)
    .map((event) => String(event?.name ?? ""))
    .filter(Boolean);

  const endpoint = {
    id: `WH-MOCK-EP-${randomId(10)}`,
    url,
    events: eventTypes.length > 0 ? eventTypes : ["*"],
    createdAt: nowIso(),
  };
  await insertWebhookEndpoint(endpoint);

  return {
    status: 201,
    body: buildWebhookEndpoint({
      id: endpoint.id,
      url: endpoint.url,
      events: endpoint.events,
    }),
  };
}

/**
 * `GET /v1/notifications/webhooks/{id}` — the endpoint its own `self` link
 * points at, and the read PayPal's own console follows after a create.
 * https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_get
 *
 * Served because the endpoint ADVERTISES it: every registration answers with
 * a `self` link, and a link to a route the emulator does not route is the
 * drift this module already learned once with the event `resend` links.
 */
export async function handleGetWebhookEndpoint(
  id: string,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  const endpoint = endpoints.find((e) => e.id === id);
  if (!endpoint) return legacyNotFound();
  return {
    status: 200,
    body: buildWebhookEndpoint({
      id: endpoint.id,
      url: endpoint.url,
      events: endpoint.events,
      // A read — PayPal reports each event type's status here and on the list.
      read: true,
    }),
  };
}

export async function handleListWebhookEndpoints(): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  return {
    status: 200,
    body: {
      webhooks: endpoints.map((e) =>
        buildWebhookEndpoint({
          id: e.id,
          url: e.url,
          events: e.events,
          // A read, like the single-endpoint GET: PayPal reports each event
          // type's status on both, and on neither the create nor the PATCH.
          read: true,
        }),
      ),
    },
  };
}

/**
 * The six operation names RFC 6902 defines, which is the enum PayPal's
 * document publishes for `op`. The vendored slice hands the field to this
 * handler (`handlerOwned` in scripts/vendor-openapi.mjs, #692), so the enum
 * is re-stated here rather than lost.
 */
const PATCH_OPERATIONS: Record<string, true> = {
  add: true,
  remove: true,
  replace: true,
  move: true,
  copy: true,
  test: true,
};

/**
 * PayPal Emulator's own sentence for both no-change answers, an empty array and a
 * patch whose result equals what is stored. Sandbox says "No change in
 * webhook" (#613, #692); `legacyRefusal` in lib/emulator/wire.ts says why
 * the message here is the one that names the next step.
 */
const NO_CHANGE_MESSAGE =
  "The patch request changes nothing on this endpoint. Send a replace or " +
  "add for /url or /event_types with a value it does not already hold.";

function isStructure(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

/**
 * Sandbox's answer when applying the patch to the endpoint fails, message
 * verbatim: the legacy envelope, with an empty `details[]` (#613, #692).
 */
function malformedPatch(): EmulatorResponse {
  return legacyRefusal(
    400,
    "INVALID_WEBHOOK_PATCH_REQUEST",
    "The patch request is malformed",
  );
}

/**
 * The deserializer's refusal of one member: `400 INVALID_REQUEST`,
 * MALFORMED_REQUEST_JSON, no `value` echoed and `links: []` (#692 measured
 * the empty `links` for both `op` and a structured `path`), which is
 * `invalidRequest`'s null decoration.
 */
function malformedMember(field: string): EmulatorResponse {
  return invalidRequest(
    [invalid("MALFORMED_REQUEST_JSON", field, MALFORMED_BODY)],
    null,
  );
}

/**
 * Where a patch pointer lands on the endpoint's own JSON, `{ id, url,
 * event_types: [{ name }] }`, the document sandbox applies the patch to as
 * RFC 6902 (#692's probe, recorded on #760): `/event_types/-` and
 * `/event_types/0/name` both answered 200 there. `unknown` is a top-level
 * member the endpoint does not have (`/nope`); `null` from `targetOf` is a
 * pointer that cannot be applied at all (`url`, `""`, `/url/x`, an index
 * with a leading zero, or an entry member other than `name`, which no probe
 * reached).
 */
type PatchTarget =
  | { kind: "id" | "url" | "eventTypes" | "unknown" }
  | { kind: "entry"; index: number | "-" }
  | { kind: "name"; index: number };

/** RFC 6901's array index: `0`, or digits with no leading zero. */
const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

function targetOf(pointer: string): PatchTarget | null {
  if (!pointer.startsWith("/")) return null;
  // RFC 6901 unescapes `~1` before `~0`, so `~01` reads as `~1`, not `/`.
  const segments = pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  const [member = "", index, field, ...below] = segments;
  if (index === undefined) {
    if (member === "id") return { kind: "id" };
    if (member === "url") return { kind: "url" };
    if (member === "event_types") return { kind: "eventTypes" };
    return member === "" ? null : { kind: "unknown" };
  }
  if (member !== "event_types" || below.length > 0) return null;
  if (index === "-" && field === undefined) return { kind: "entry", index };
  if (!ARRAY_INDEX.test(index)) return null;
  if (field === undefined) return { kind: "entry", index: Number(index) };
  return field === "name" ? { kind: "name", index: Number(index) } : null;
}

/**
 * The endpoint as the patch is applied to it, still unvalidated: `url` may
 * hold a number until rule 3 refuses it. A `copy` of an entry leaves the
 * same object in the list twice. That is harmless only because entries are
 * replaced, never mutated in place (`addAt` and `removeAt` build a new
 * object for a `name` change), so keep it that way.
 */
interface PatchDraft {
  readonly id: string;
  url: unknown;
  eventTypes: unknown[];
}

/** `valueAt`'s answer for a pointer the draft does not hold. */
const ABSENT: unique symbol = Symbol("absent");

function valueAt(draft: PatchDraft, target: PatchTarget): unknown {
  switch (target.kind) {
    case "id":
      return draft.id;
    case "url":
      return draft.url;
    case "eventTypes":
      return draft.eventTypes;
    case "unknown":
      return ABSENT;
    case "entry":
      return target.index !== "-" && target.index < draft.eventTypes.length
        ? draft.eventTypes[target.index]
        : ABSENT;
    case "name": {
      if (target.index >= draft.eventTypes.length) return ABSENT;
      const entry = asObject(draft.eventTypes[target.index]);
      return Object.hasOwn(entry, "name") ? entry.name : ABSENT;
    }
  }
}

/**
 * An event type entry sandbox can read: an object whose `name` is not
 * itself a structure. `42`, a string, an array and `{ name: {} }` all
 * measured malformed as `/event_types` entries (#692).
 */
function isReadableEntry(entry: unknown): boolean {
  return (
    isStructure(entry) &&
    !Array.isArray(entry) &&
    !isStructure(asObject(entry).name)
  );
}

/**
 * RFC 6902 `add`. A `value` that is `null` or absent never arrives here
 * (#692 measured both malformed whatever the path).
 */
function addAt(
  draft: PatchDraft,
  target: PatchTarget,
  value: unknown,
): EmulatorResponse | null {
  switch (target.kind) {
    // The id is read, never written: a scalar is dropped, so on its own it
    // is a no-change; a structure is malformed.
    case "id":
      return isStructure(value) ? malformedPatch() : null;
    // A number or a boolean reaches validation as the URL it is not
    // (`Not a valid webhook URL`); an object or an array cannot be read as
    // a url at all.
    case "url":
      if (isStructure(value)) return malformedPatch();
      draft.url = value;
      return null;
    // A list of readable entries or nothing. `[null]` is inferred into the
    // same answer: sandbox fails it with a plain-text 500, a fault
    // WEBHOOK_PATCH_FAULTS_NOT_COPIED records rather than copies.
    case "eventTypes":
      if (!Array.isArray(value) || !value.every(isReadableEntry)) {
        return malformedPatch();
      }
      draft.eventTypes = [...value];
      return null;
    // Dropped on the way back to the endpoint (`/nope` alone is a
    // no-change, beside a url replace it is a 200).
    case "unknown":
      return null;
    case "entry": {
      const at = target.index === "-" ? draft.eventTypes.length : target.index;
      if (at > draft.eventTypes.length || !isReadableEntry(value)) {
        return malformedPatch();
      }
      draft.eventTypes.splice(at, 0, value);
      return null;
    }
    case "name":
      if (target.index >= draft.eventTypes.length || isStructure(value)) {
        return malformedPatch();
      }
      draft.eventTypes[target.index] = {
        ...asObject(draft.eventTypes[target.index]),
        name: value,
      };
      return null;
  }
}

/** RFC 6902 `replace`: an `add` at a pointer that must already exist. */
function replaceAt(
  draft: PatchDraft,
  target: PatchTarget,
  value: unknown,
): EmulatorResponse | null {
  if (valueAt(draft, target) === ABSENT) return malformedPatch();
  if (target.kind === "entry" && target.index !== "-") {
    if (!isReadableEntry(value)) return malformedPatch();
    draft.eventTypes[target.index] = value;
    return null;
  }
  return addAt(draft, target, value);
}

/**
 * RFC 6902 `remove`. Removing the id changes nothing, as replacing it does
 * (`400 WEBHOOK_PATCH_REQUEST_NO_CHANGE`, measured), and a pointer the
 * endpoint does not have cannot be removed (`/nope`, measured malformed).
 *
 * Removing `/url` or `/event_types` is a `500 INTERNAL_SERVICE_ERROR` at
 * sandbox (measured): a fault, which tells a client to retry a request that
 * can never succeed. So it keeps the refusal this route has always given,
 * the nearest 4xx, as `handlePatchTracker` does for its own sandbox 500
 * (lib/emulator/handlers/tracking.ts), and WEBHOOK_PATCH_FAULTS_NOT_COPIED
 * in lib/emulator/compatibility-matrix.ts records it. `op` is the member's
 * own: a `move` off `/url` removes it too, which is inferred from RFC
 * 6902's remove-then-add rather than measured.
 */
function removeAt(
  draft: PatchDraft,
  target: PatchTarget,
  op: string,
  pointer: string,
): EmulatorResponse | null {
  if (valueAt(draft, target) === ABSENT) return malformedPatch();
  switch (target.kind) {
    case "url":
    case "eventTypes":
      return validationFailure(
        invalid(
          "INVALID_PATCH_OPERATION",
          "op",
          `The operation cannot be honored: a webhook cannot be left without ${pointer}. Send a replace with the new value instead.`,
          op,
        ),
      );
    case "entry":
      if (target.index !== "-") draft.eventTypes.splice(target.index, 1);
      return null;
    case "name": {
      const entry = { ...asObject(draft.eventTypes[target.index]) };
      delete entry.name;
      draft.eventTypes[target.index] = entry;
      return null;
    }
    // The id is dropped, like a replace of it. `unknown` never reaches
    // here, because `valueAt` answered ABSENT for it above.
    case "id":
    case "unknown":
      return null;
  }
}

/**
 * One patch member applied to the draft, or the refusal that ends the
 * request. Measured on sandbox for #760 (#692's probe): a member with no
 * `op`, a `remove` of `/nope` and a `test` of a value that is not the
 * stored one are all INVALID_WEBHOOK_PATCH_REQUEST, and a `move` or `copy`
 * of `/url` onto itself is a no-change. A `move` onto its own pointer
 * changes nothing before it removes anything, which is why that row is not
 * the remove fault. The rest of each operation is RFC 6902, inferred.
 */
function applyMember(draft: PatchDraft, member: Json): EmulatorResponse | null {
  const { op, path, value, from } = member;
  // A scalar, `null`, or no `path` at all (#613).
  if (typeof path !== "string") return malformedPatch();
  const target = targetOf(path);
  if (target === null) return malformedPatch();

  if (op === "add" || op === "replace" || op === "test") {
    // A `value` that is `null` or absent, whatever the path (#692).
    if (value === undefined || value === null) return malformedPatch();
    if (op === "add") return addAt(draft, target, value);
    if (op === "replace") return replaceAt(draft, target, value);
    const current = valueAt(draft, target);
    return current !== ABSENT && isDeepStrictEqual(current, value)
      ? null
      : malformedPatch();
  }
  if (op === "remove") return removeAt(draft, target, op, path);
  if (op === "move" || op === "copy") {
    const source = typeof from === "string" ? targetOf(from) : null;
    if (source === null) return malformedPatch();
    const moved = valueAt(draft, source);
    if (moved === ABSENT) return malformedPatch();
    if (op === "move") {
      if (from === path) return null;
      // RFC 6902 4.4: a location cannot be moved into one of its children.
      if (path.startsWith(`${String(from)}/`)) return malformedPatch();
      const removed = removeAt(draft, source, op, String(from));
      if (removed) return removed;
    }
    return addAt(draft, target, moved);
  }
  // No `op` at all: rule 1 let it through, and it cannot be applied.
  return malformedPatch();
}

/**
 * Sandbox's `VALIDATION_ERROR` rules for the patched endpoint, in its own
 * prose and its own order, `event_types` ahead of `url` (#692, measured
 * credentialed on 2026-10-02). An entry whose `name` is a string is not
 * checked against PayPal's catalogue here: sandbox refuses an unknown name
 * `event_types[0].name` "Not a valid event name", and this route and the
 * create both accept one. #760 chose to record that rather than refuse on a
 * list nobody has measured sandbox against (WEBHOOK_PATCH_ANY_EVENT_NAME and
 * WEBHOOK_CREATE_ANY_EVENT_NAME in lib/emulator/compatibility-matrix.ts);
 * #1146 measures the list and owns the refusal.
 */
function endpointValidation(
  url: unknown,
  eventTypes: readonly unknown[],
): LegacyDetail[] {
  const details: LegacyDetail[] = [];
  const detail = (field: string, issue: string): void => {
    details.push({ field, location: "body", issue });
  };

  if (eventTypes.length === 0) {
    detail("event_types", "Minimum one event is required");
  }
  eventTypes.forEach((entry, index) => {
    const name = asObject(entry).name;
    if (typeof name === "string" && name.trim() !== "") return;
    const field = `event_types[${index}].name`;
    detail(field, "Not a valid event name");
    // A number or a boolean is a name that is wrong but not blank; absent,
    // `null` and a blank string are both.
    if (typeof name !== "number" && typeof name !== "boolean") {
      detail(field, "Required field cannot be blank");
    }
  });

  if (typeof url === "string" && url.trim() === "") {
    detail("url", "Required field cannot be blank");
    detail("url", "Not a valid webhook URL");
  } else if (typeof url !== "string" || !isDeliverableUrl(url)) {
    detail("url", "Not a valid webhook URL");
  }
  return details;
}

/**
 * `PATCH /v1/notifications/webhooks/{id}` — edit a registered endpoint in
 * place, keeping its id.
 * https://developer.paypal.com/docs/api/webhooks/v1/#webhooks_update
 *
 * PayPal's own description says the endpoint "supports only the `replace`
 * operation", against `/url` (a string) or `/event_types` (a list of
 * `{ name }`). Sandbox is wider than that sentence, and an integration meets
 * sandbox, so the rules below are the MEASURED ones (#613, #692 and #760,
 * credentialed, up to three probe rounds a row, the same answer every
 * round; the PR for #692 lists each reading):
 *
 *   1. every member is deserialized first, so an `op` outside the RFC 6902
 *      enum or a structured `path` is refused at its own index before any
 *      member is applied;
 *   2. the members are applied in order, as RFC 6902 applies them to the
 *      endpoint's own JSON (`applyMember`), and a member that cannot be
 *      applied is the legacy INVALID_WEBHOOK_PATCH_REQUEST;
 *   3. the result is validated, in sandbox's VALIDATION_ERROR envelope;
 *   4. a result equal to what is stored is WEBHOOK_PATCH_REQUEST_NO_CHANGE.
 *
 * A 200 carrying the updated endpoint, exactly as PayPal answers it: the
 * caller's next list must agree with what it was just handed. A JSON Patch
 * is atomic, so any refusal writes nothing.
 */
export async function handlePatchWebhookEndpoint(
  id: string,
  body: Json,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  const endpoint = endpoints.find((e) => e.id === id);
  if (!endpoint) return legacyNotFound();

  // The patch body is a JSON ARRAY, exactly as PATCH /v1/billing/plans is —
  // readBody hands arrays through unchanged.
  const operations: unknown[] = Array.isArray(body) ? body : [];

  // One of two patch routes that refuse a no-op, and PayPal's own name for
  // it: sandbox answers `[]` here with `400 WEBHOOK_PATCH_REQUEST_NO_CHANGE`
  // while the plan, subscription and product patches answer 204 (#418,
  // credentialed, three probe rounds). So the refusal stays and the three
  // others went, which is why this rule is per handler rather than shared:
  // a shared one would have flattened the difference the probe found. The
  // other refusal is the tracker patch, `handlePatchTracker` in
  // lib/emulator/handlers/tracking.ts, which sandbox answers `[]` with
  // `400 INVALID_REQUEST` at `/op`, MISSING_REQUIRED_PARAMETER (#433).
  //
  // The 400 wears this family's LEGACY envelope, where the code is the
  // `name` and `details[]` is empty. #418 inferred that from this family's
  // own 404 (#218 B.2), and #613's probe observed it. lib/emulator/wire.ts
  // `legacyRefusal` carries the split.
  if (operations.length === 0) {
    return legacyRefusal(
      400,
      "WEBHOOK_PATCH_REQUEST_NO_CHANGE",
      NO_CHANGE_MESSAGE,
    );
  }

  // Rule 1, the deserializer, across every member before any is applied
  // and in member order: `[{path: "/nope"}, {op: 42}]` is `/1/op`, not the
  // first member's application failure. Within a member `op` answers ahead
  // of `path` (`{op: 42, path: {}}` is `/0/op`). `42`, `"banana"` and
  // `"Replace"` are all MALFORMED_REQUEST_JSON at `/0/op` at sandbox, where
  // the gate used to say INVALID_PARAMETER_VALUE (#692), and `{}` and
  // `["/url"]` as a `path` are the same refusal at `/0/path` (#613). The
  // gate still refuses a member that is not an object (`/0`). A member with
  // no `op` at all is not this rule's: sandbox answers it the legacy
  // INVALID_WEBHOOK_PATCH_REQUEST (#760), so rule 2 refuses it in member
  // order, and the gate no longer requires `op` (`handlerOwnedPresence` in
  // scripts/vendor-openapi.mjs).
  for (const [index, raw] of operations.entries()) {
    const member = asObject(raw);
    const { op } = member;
    if (
      op !== undefined &&
      (typeof op !== "string" || !Object.hasOwn(PATCH_OPERATIONS, op))
    ) {
      return malformedMember(`/${index}/op`);
    }
    if (isStructure(member.path)) return malformedMember(`/${index}/path`);
  }

  // Rule 2.
  const draft: PatchDraft = {
    id: endpoint.id,
    url: endpoint.url,
    eventTypes: endpoint.events.map((name) => ({ name })),
  };
  for (const raw of operations) {
    const refusal = applyMember(draft, asObject(raw));
    if (refusal) return refusal;
  }

  // Rule 3.
  const details = endpointValidation(draft.url, draft.eventTypes);
  if (details.length > 0) {
    return legacyRefusal(
      400,
      "VALIDATION_ERROR",
      "Invalid data provided",
      details,
    );
  }

  // Rule 4. Validation has proved every value a string by now.
  const nextUrl = asString(draft.url);
  const nextEvents = draft.eventTypes.map((entry) =>
    asString(asObject(entry).name),
  );
  const unchanged =
    nextUrl === endpoint.url &&
    nextEvents.length === endpoint.events.length &&
    nextEvents.every((name, index) => name === endpoint.events[index]);
  if (unchanged) {
    return legacyRefusal(
      400,
      "WEBHOOK_PATCH_REQUEST_NO_CHANGE",
      NO_CHANGE_MESSAGE,
    );
  }

  // Stored by upsert (insertWebhookEndpoint is INSERT OR REPLACE), so the id
  // and create time survive the edit — which is the point of PATCH over
  // delete-and-recreate.
  await insertWebhookEndpoint({
    ...endpoint,
    url: nextUrl,
    events: nextEvents,
  });

  return {
    status: 200,
    body: buildWebhookEndpoint({
      id: endpoint.id,
      url: nextUrl,
      events: nextEvents,
    }),
  };
}

export async function handleDeleteWebhookEndpoint(
  id: string,
): Promise<EmulatorResponse> {
  const endpoints = await getSyncedWebhookEndpoints();
  if (!endpoints.some((e) => e.id === id)) return legacyNotFound();
  await removeWebhookEndpoint(id);
  return { status: 204, body: null };
}

// ─── Webhook event notifications ─────────────────────────────────────────────
//
// The two routes every delivery links to. Emitting `self` and `resend` links
// that 404 was the drift; serving them means a handler can re-read the event
// it was sent, and ask for it again.

/**
 * `GET /v1/notifications/webhooks-events/{id}` — the delivery as PayPal
 * stored it. PayPal Emulator keeps the exact body it signed, so this returns the
 * envelope byte-for-byte rather than rebuilding it. That holds on /api/mock
 * only: through the recording proxy the `self`/`resend` links and the
 * `resource.links[]` inside it move onto the proxy's base like every other API
 * link (lib/proxy-links.ts, #1133), so a handler re-verifying the delivered
 * signature must use the delivered bytes, not this re-read. The path is
 * deliberately not exempt from that rewrite: following `self` or `resend`
 * would otherwise leave the proxy.
 * https://developer.paypal.com/docs/api/webhooks/v1/#event_get
 */
export async function handleGetWebhookEvent(
  id: string,
): Promise<EmulatorResponse> {
  const event = await getEvent(id);
  // `notFound`, not the legacy envelope the ENDPOINT routes answer with: the
  // legacy shape was observed for `/v1/notifications/webhooks/{id}` on
  // sandbox (issue #218 B.2) and this route was never probed, so mirroring it
  // here would be guessing that the two share a gateway. Left as it is,
  // knowingly, until a credentialed run says otherwise.
  if (!event) return notFound(`Webhook event ${id} not found`);

  // The two forged fault tests (#359), tampered body and invalid signature,
  // are events PayPal never sent: PayPal Emulator built them on this machine to be
  // refused, applied neither to its own data, and stored them unprocessed.
  // Serving one here would tell a handler that re-reads the event to check it
  // that the forgery is genuine. Not found is the honest answer: PayPal holds
  // no record of it.
  if (event.faultCase && FAULT_CASES[event.faultCase].testsRefusal) {
    return notFound(
      `Webhook event ${id} not found. It is a PayPal Emulator-generated ` +
        `${FAULT_CASES[event.faultCase].label} test, built to fail ` +
        "signature verification, so PayPal holds no record of it.",
    );
  }

  // A stored body is not guaranteed to be JSON. The ingest route keeps an
  // unparseable delivery VERBATIM on purpose — the malformed bytes are the
  // evidence a developer needs (app/api/webhooks/paypal/route.ts) — so this
  // read has to survive one.
  //
  // 500, not the 422 this module answers a bad request with: nothing is
  // wrong with the call. PayPal holds a resource it cannot serialise, which
  // is a server fault and is exactly what its INTERNAL_SERVER_ERROR means.
  // Nor `parseJson(rawBody, {})`: answering 200 with an empty envelope would
  // report a delivery PayPal Emulator DOES hold as one carrying nothing, which is a
  // lie an integration cannot debug.
  try {
    const envelope: unknown = JSON.parse(event.rawBody);
    return { status: 200, body: envelope };
  } catch {
    return serverError(
      `Webhook event ${id} is stored with a body that is not JSON, so it ` +
        "cannot be served as an event envelope. PayPal Emulator keeps a malformed " +
        "delivery exactly as it arrived. Read the raw body on the Webhooks " +
        "page.",
    );
  }
}

/**
 * `POST /v1/notifications/webhooks-events/{id}/resend` — re-deliver a stored
 * event to PAYPAL_EMULATOR_FORWARD_URL and record the attempt against it. 202
 * Accepted with no body, exactly like production: the delivery is
 * asynchronous, so the caller polls the event rather than reading a result
 * here.
 * https://developer.paypal.com/docs/api/webhooks/v1/#event_resend
 */
export async function handleResendWebhookEvent(
  id: string,
): Promise<EmulatorResponse> {
  const event = await getEvent(id);
  if (!event) return notFound(`Webhook event ${id} not found`);

  // The SAME forward policy the Webhooks drawer's Retry forward obeys
  // (retryForward in lib/webhook-ingest.ts). This route re-signs the stored
  // body VALIDLY, so without it a delivery whose signature failed, a
  // tampered-body fault test included, would go out as a genuine
  // paypal-emulator-signed delivery of bytes PayPal Emulator never applied. The development
  // bypass is deliberately not consulted: it relays a refused delivery with
  // its ORIGINAL headers, and a resend would have to forge new ones.
  const decision = decideForward({
    verification: event.verification ?? "unverified",
    origin: event.origin ?? "unknown",
  });
  if (!decision.forward) {
    // PayPal Emulator's own refusal, under the name and status the retry route uses
    // (403 PAYPAL_EMULATOR_FORWARD_BLOCKED), because PayPal has no error for this: it
    // never holds a forged event to refuse. Laid out like this family's
    // legacy v1 envelope (legacyRefusal), minus the information_link, which
    // would point into PayPal's docs for a name PayPal does not define.
    return {
      status: 403,
      body: {
        name: "PAYPAL_EMULATOR_FORWARD_BLOCKED",
        message: decision.blockReason
          ? FORWARD_BLOCK_REASONS[decision.blockReason]
          : "PayPal Emulator will not forward this delivery.",
        debug_id: debugId(),
        details: [],
        links: [],
      },
    };
  }

  // Fire-and-forget, like the webhooks the money-moving endpoints emit: a
  // slow handler must never stall the API response. A resend that fails
  // still leaves a log line naming the event, never its body (#869).
  resendWebhookDelivery(event.id, event.type, event.rawBody).catch(
    (error: unknown) => {
      console.warn(
        "[paypal-emulator] emulated webhook could not be resent",
        { eventId: event.id, eventType: event.type },
        error,
      );
    },
  );
  return { status: 202, body: null };
}

// ─── The signing certificate ────────────────────────────────────────────────

/**
 * `GET /v1/notifications/certs/{id}` — the PEM certificate every emulator
 * delivery's `PAYPAL-CERT-URL` points at.
 *
 * Unauthenticated, like PayPal's certificate CDN: the handler fetching it is
 * in the middle of verifying a delivery and has no bearer token to offer (the
 * official Node sample fetches the URL and caches it to disk, nothing more).
 * Served as `application/x-pem-file` text, not JSON — `await res.text()` has
 * to yield something OpenSSL can parse.
 *
 * A request for any other id 404s rather than serving the current
 * certificate: a handler holding a certificate from a previous install has to
 * learn that it is stale, not silently verify against a new key.
 *
 * A fetch over HTTP (`headers` present) is noted as the developer's handler
 * verifying by PayPal's self-verification method (#1268): the delivery in
 * flight when it happened is stamped `self-verified` once the handler
 * accepts it, and the first-session card ticks its verify row. A fetch
 * PayPal Emulator sent itself (the API Explorer, a replay, a workflow: the
 * proxy passes their `x-paypal-emulator-origin` on) is served and not
 * noted, as the verify handler below stamps nothing for one. Noting it
 * must never cost the handler its certificate, so a store fault is logged
 * and the PEM served anyway.
 */
export async function handleGetWebhookCert(
  id: string,
  headers?: Headers,
): Promise<EmulatorResponse> {
  const { certId, certPem } = signingMaterial();
  if (id !== certId) return notFound(`Certificate ${id} not found`);
  if (headers && !parsePayPalEmulatorOrigin(headers.get(ORIGIN_HEADER))) {
    await recordWebhookCertFetch().catch((error: unknown) => {
      console.warn(
        "[paypal-emulator] could not note the signing certificate fetch",
        error,
      );
    });
  }
  return {
    status: 200,
    body: certPem,
    headers: {
      "content-type": "application/x-pem-file",
      // Immutable: the id is the certificate's own fingerprint, so this body
      // can never change. Encourages the caching PayPal asks handlers to do.
      "cache-control": "public, max-age=31536000, immutable",
    },
  };
}

// ─── Webhook signature verification ─────────────────────────────────────────────

/**
 * `POST /v1/notifications/verify-webhook-signature`, answered by recomputing
 * the signature (see below), with two additions that never touch the wire
 * body (#1268):
 *
 *   • on FAILURE, the `x-paypal-emulator-verification-reason` header names
 *     why (lib/emulator/verification-diagnosis.ts). Worked out only after
 *     the verdict is FAILURE, so a SUCCESS costs no extra read;
 *   • a call that arrived over HTTP (`headers` present) and carries no
 *     PayPal Emulator origin is the developer's handler asking, so the
 *     delivery it names is stamped with the verdict. An in-process caller
 *     passes no headers, and the proxy passes the origin of a call PayPal
 *     Emulator sent itself (the API Explorer, a workflow), so neither
 *     stamps.
 *
 * A request missing a field still answers the 400 below, with neither.
 */
export async function handleVerifyWebhookSignature(
  body: Json,
  headers?: Headers,
): Promise<EmulatorResponse> {
  // All seven fields are required at real PayPal, and an emulator that
  // answers SUCCESS to a request missing four of them is the worst possible
  // lie: the integration ships a verification call that can never pass.
  const invalid = validate([
    required(
      "/auth_algo",
      body.auth_algo,
      "The algorithm PayPal used to sign the delivery: the PAYPAL-AUTH-ALGO header.",
    ),
    required(
      "/cert_url",
      body.cert_url,
      "The signing certificate URL: the PAYPAL-CERT-URL header.",
    ),
    required(
      "/transmission_id",
      body.transmission_id,
      "The delivery's id: the PAYPAL-TRANSMISSION-ID header.",
    ),
    required(
      "/transmission_sig",
      body.transmission_sig,
      "The delivery's signature: the PAYPAL-TRANSMISSION-SIG header.",
    ),
    required(
      "/transmission_time",
      body.transmission_time,
      "The delivery's timestamp: the PAYPAL-TRANSMISSION-TIME header.",
    ),
    required(
      "/webhook_id",
      body.webhook_id,
      "The id of the webhook endpoint PayPal delivered to.",
    ),
    required(
      "/webhook_event",
      body.webhook_event,
      "The delivery body you received, unmodified.",
    ),
  ]);
  if (invalid) return invalid;

  const postback = readVerifyPostback(body);

  // Two schemes, and the delivery itself says which one it wears. A cert_url
  // pointing at the emulator's certificate route means the certificate
  // scheme: SHA256withRSA over
  // `transmission_id|transmission_time|webhook_id|crc32(body)`, the string
  // the delivery was really signed with — so webhook_id is CHECKED here, not
  // merely required. Anything else (a poll-mode forward, a replayed sample)
  // is judged against PayPal Emulator's offline HMAC, which does not cover the
  // webhook id: those forwards belong to no registered endpoint.
  //
  // Either way this endpoint does real work: an untampered delivery verifies
  // SUCCESS and ANY modification — payload, transmission id, timestamp,
  // webhook id, signature — returns FAILURE, exactly like production. Pass
  // the parsed body you received as webhook_event, unmodified.
  // The algorithm has to say SHA256withRSA as well: a delivery claiming some
  // other algorithm was not signed the way this scheme verifies.
  const ok =
    isEmulatorCertUrl(postback.certUrl) &&
    postback.authAlgo === PAYPAL_AUTH_ALGO
      ? verifyCertDelivery({
          transmissionId: postback.transmissionId,
          transmissionTime: postback.transmissionTime,
          transmissionSig: postback.transmissionSig,
          webhookId: postback.webhookId,
          rawBody: JSON.stringify(postback.webhookEvent),
        })
      : verifyWebhookDelivery({
          transmissionId: postback.transmissionId,
          transmissionTime: postback.transmissionTime,
          transmissionSig: postback.transmissionSig,
          webhookEvent: postback.webhookEvent,
        });
  const reason = ok ? null : await explainVerificationFailure(postback);
  if (headers && !parsePayPalEmulatorOrigin(headers.get(ORIGIN_HEADER))) {
    await stampHandlerVerdict(postback, ok ? "verified" : "failed", reason);
  }
  return {
    status: 200,
    body: { verification_status: ok ? "SUCCESS" : "FAILURE" },
    ...(reason ? { headers: { [VERIFICATION_REASON_HEADER]: reason } } : {}),
  };
}
