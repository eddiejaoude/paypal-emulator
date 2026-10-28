/**
 * Turning an Explorer draft into the request that goes on the wire.
 *
 * The preview pane and the Server Action both call `buildExplorerRequest`, so
 * what the developer reads before pressing Send is the request that is sent
 * rather than a second rendering of it that can drift. The Server Action
 * re-runs it on the server for the same reason every other action re-derives
 * its work there: the draft arrives from a browser and nothing in it is
 * trusted, least of all the path.
 *
 * Client-safe: pure functions over the catalog types, no `fetch`, no state.
 */

import type {
  CatalogOperation,
  CatalogParameter,
  ExplorerMethod,
} from "@/lib/explorer/types";

/** The draft the form holds and the Server Action receives. */
export interface ExplorerDraft {
  operationId: string;
  /** One entry per `{brace}` in the template. */
  pathParams: Record<string, string>;
  queryParams: Record<string, string>;
  headers: Record<string, string>;
  /** The body as authored, JSON text. Absent for an operation with no body. */
  body?: string;
  /**
   * The test scenario whose values were inserted (lib/sandbox-scenarios.ts).
   * Not part of the request PayPal sees: the Server Action names it to the
   * recording proxy so the recorded row links back to it.
   */
  scenarioId?: string;
}

/**
 * The headers the Explorer lets a developer set, in the case PayPal's own
 * documentation spells them.
 *
 * The list is `FORWARD_REQUEST_HEADERS` (lib/proxy-headers.ts) minus the
 * three the developer does not own: `authorization`, which PayPal Emulator mints;
 * `content-type`, which follows from the body; and `accept`, which is
 * `application/json` on every call the Explorer can author. Anything the form
 * offered beyond the shared list would be dropped by the proxy without saying
 * so, and a control that does nothing is worse than no control, which is what
 * `tests/unit/explorer-request.test.ts` holds the two lists to.
 */
export const EXPLORER_HEADERS = [
  "PayPal-Request-Id",
  "Prefer",
  "PayPal-Partner-Attribution-Id",
  "PayPal-Mock-Response",
] as const;

export type ExplorerHeader = (typeof EXPLORER_HEADERS)[number];

/** The same list, lowercased, for matching what a draft spells any way it likes. */
const ALLOWED_HEADERS: Record<string, true> = Object.fromEntries(
  EXPLORER_HEADERS.map((name) => [name.toLowerCase(), true]),
);

/** Methods that carry a body and earn an idempotency key. */
const MUTATING_METHODS: Record<string, true> = {
  POST: true,
  PUT: true,
  PATCH: true,
};

export function isMutating(method: string): boolean {
  return MUTATING_METHODS[method] === true;
}

/** The `{name}`s in a path template, in order. */
export function pathParameterNames(template: string): string[] {
  return [...template.matchAll(/\{([^}]+)\}/g)].map((match) => match[1] ?? "");
}

/**
 * A path parameter value that cannot change which endpoint is called.
 *
 * `encodeURIComponent` already escapes `/`, `?` and `#`, so this is about
 * refusing a value rather than quietly sending a different request than the
 * one the preview showed: an id with a slash in it is a mistake, not a nested
 * path, and an empty one would collapse the template.
 *
 * A value that is only dots is the same class of mistake and needs its own
 * refusal, because `encodeURIComponent` leaves a dot alone and the WHATWG URL
 * parser resolves the segment before the request leaves: the Server Action
 * builds `http://${host}/api/paypal${path}`, and
 * `new URL("http://h/api/paypal/v2/checkout/orders/../capture").pathname` is
 * `/api/paypal/v2/checkout/capture`. It cannot climb above `/api/paypal`, but
 * it would send, and record, a request under a path the preview never showed.
 * A dot INSIDE an id is fine and stays allowed: `INV2-XXXX.1` is a real
 * invoice number, and only a segment that is nothing but dots is resolved
 * away.
 */
export function pathParameterProblem(
  name: string,
  raw: string | undefined,
): string | null {
  const value = raw?.trim() ?? "";
  if (value === "") return `${name} is required: it is part of the path.`;
  // A control character is never part of a real PayPal id, and it would
  // survive `encodeURIComponent` into a request nobody meant to send.
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return `${name} contains a control character.`;
  }
  if (value.includes("/")) {
    return `${name} contains a slash, which would address a different endpoint.`;
  }
  if (/^\.+$/.test(value)) {
    return `${name} is only dots, which would address a different endpoint.`;
  }
  return null;
}

/**
 * RFC 9110's token, which is every character a header name may be built
 * from. Anything else is refused by `Headers.append` as an invalid header
 * name.
 */
const HEADER_NAME_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Every C0 character except HTAB, plus DEL: the characters a header value
 * cannot carry.
 *
 * HTAB is left out on purpose. RFC 9110 allows it in a field value and
 * undici really sends it (measured on Node v26.8.2: `x-a: a\tb` arrives
 * intact at a loopback server, while `a\u0001b` and `a\u007fb` throw with
 * cause `invalid x-a header`), so refusing it would refuse a recorded
 * request the developer replayed without editing it. That is why this is not
 * `pathParameterProblem`'s class, which refuses a tab as well: there a tab
 * is never part of an id, here it is a value HTTP defines.
 */
const REFUSED_IN_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/**
 * A character outside printable ASCII, which a header name cannot hold. A
 * plain space is deliberately outside this class: the sentence for a name
 * that merely holds one already says "with no spaces", which is findable,
 * while `U+0020` would be the one code point nobody needs told.
 *
 * `u` because this is the one pattern here whose MATCH is read rather than
 * just tested: without it an astral character matches one UTF-16 code unit
 * and the sentence below names a surrogate half (`U+D83D` for an emoji the
 * developer can plainly see). The two patterns above are only ever tested,
 * and no code unit of a surrogate pair falls inside either class, so they
 * answer the same with or without the flag.
 */
const OUTSIDE_PRINTABLE_ASCII = /[^\u0020-\u007e]/u;

/**
 * A header the request can really carry, or the reason it cannot. The same
 * shape as `pathParameterProblem` above, and used by every path that lets a
 * developer type a header: the Explorer's build below, and the Requests
 * page's replay.
 *
 * Refused here rather than at the fetch, where undici answers
 * `Headers.append: "..." is an invalid header value` and the developer reads
 * an internal instead of which field is wrong. The name is checked as well
 * as the value, because both halves are rejectable: a value carrying NUL,
 * CR or LF fails `Headers.append`, a value carrying any other C0 character
 * or DEL fails later at dispatch with `invalid <name> header`, and a name
 * outside the token set fails `Headers.append` as an invalid header name. A
 * newline in a value is also how a request gets a second header nobody
 * authored, which is why the value class stays as wide as it can: see
 * `REFUSED_IN_HEADER_VALUE` for the one character it leaves out and why.
 */
export function headerProblem(name: string, raw: string): string | null {
  // Unreachable from either caller today (`parseHeaderLines` drops a nameless
  // line, and the Explorer's allow-list never holds an empty key), and kept
  // as this exported function's own contract, the way `pathParameterProblem`
  // answers an empty value rather than leaving its sentence to read oddly.
  if (name === "") return "A header needs a name before its value.";
  if (!HEADER_NAME_TOKEN.test(name)) {
    // The name is echoed back so the developer can find the field it came
    // from, which says nothing when the offending character is one they
    // cannot see: a no-break space or a zero width space pasted out of a
    // document reads as a name that plainly holds letters. So the code point
    // is named as well, which also covers the visible non-ASCII case, where
    // "cannot be seen" would have been untrue.
    const outside = name.match(OUTSIDE_PRINTABLE_ASCII);
    if (outside) {
      const point = (outside[0].codePointAt(0) ?? 0)
        .toString(16)
        .toUpperCase()
        .padStart(4, "0");
      return (
        `${name} holds a character a header name cannot have (U+${point}), ` +
        "and it may not be visible: retype the header name."
      );
    }
    return (
      `${name} is not a header name a request can carry: header names hold ` +
      "letters, digits, and HTTP's punctuation, with no spaces."
    );
  }
  if (REFUSED_IN_HEADER_VALUE.test(raw.trim())) {
    return `${name} contains a control character.`;
  }
  return null;
}

export interface BuiltRequest {
  method: ExplorerMethod;
  /** Path under the proxy, query string included: `/v2/checkout/orders?x=1`. */
  path: string;
  /** Header name to value, in the case the proxy forwards. */
  headers: Record<string, string>;
  /** The body as it will be sent, or undefined when there is none. */
  body?: string;
}

export type BuildResult =
  { ok: true; request: BuiltRequest } | { ok: false; error: string };

/**
 * The request `operation` plus `draft` describe, or the first reason it cannot
 * be built. Unknown parameters and headers are dropped rather than forwarded:
 * the catalog is the contract, and a field the document does not declare has
 * no meaning to send.
 */
export function buildExplorerRequest(
  operation: CatalogOperation,
  draft: ExplorerDraft,
): BuildResult {
  const declared = new Map<string, CatalogParameter>(
    operation.parameters.map((parameter) => [
      `${parameter.in}:${parameter.name}`,
      parameter,
    ]),
  );

  let path = operation.path;
  for (const name of pathParameterNames(operation.path)) {
    const raw = draft.pathParams[name];
    const problem = pathParameterProblem(name, raw);
    if (problem) return { ok: false, error: problem };
    path = path.replace(`{${name}}`, encodeURIComponent((raw ?? "").trim()));
  }

  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(draft.queryParams)) {
    if (value.trim() === "") continue;
    if (!declared.has(`query:${name}`)) continue;
    query.set(name, value.trim());
  }
  for (const parameter of operation.parameters) {
    if (parameter.in !== "query" || !parameter.required) continue;
    if (!query.has(parameter.name)) {
      return {
        ok: false,
        error: `${parameter.name} is required by the published contract.`,
      };
    }
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(draft.headers)) {
    const sent = value.trim();
    if (sent === "") continue;
    if (ALLOWED_HEADERS[name.toLowerCase()] !== true) continue;
    const problem = headerProblem(name, sent);
    if (problem) return { ok: false, error: problem };
    headers[name] = sent;
  }
  for (const parameter of operation.parameters) {
    if (parameter.in !== "header" || !parameter.required) continue;
    const sent = Object.keys(headers).some(
      (name) => name.toLowerCase() === parameter.name.toLowerCase(),
    );
    if (!sent) {
      return {
        ok: false,
        error: `${parameter.name} is required by the published contract.`,
      };
    }
  }

  const sendsBody =
    operation.requestBody?.kind === "json" && operation.method !== "GET";
  const body = sendsBody ? (draft.body ?? "").trim() : "";
  if (sendsBody && body !== "") headers["Content-Type"] = "application/json";

  const search = query.toString();
  return {
    ok: true,
    request: {
      method: operation.method,
      path: search ? `${path}?${search}` : path,
      headers,
      ...(body === "" ? {} : { body }),
    },
  };
}

/**
 * A fresh idempotency key.
 *
 * PayPal keys a retry of the same `PayPal-Request-Id` to the first answer, so
 * the Explorer generates one per logical operation and keeps it across
 * retries of the same draft: that is what makes "send it again" safe on a
 * capture. A new logical operation asks for a new key.
 */
export function newRequestId(): string {
  return `paypal-emulator-${crypto.randomUUID()}`;
}
