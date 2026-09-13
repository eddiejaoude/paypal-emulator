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
}

/**
 * The headers the Explorer lets a developer set.
 *
 * The list is `FORWARD_REQUEST_HEADERS` in `app/api/paypal/[...path]/route.ts`
 * minus `authorization`, which Studio mints, and minus `content-type`, which
 * follows from the body. Anything else the form offers would be dropped by
 * the proxy without saying so, and a control that does nothing is worse than
 * no control.
 */
export const EXPLORER_HEADERS = [
  "PayPal-Request-Id",
  "Prefer",
  "PayPal-Partner-Attribution-Id",
] as const;

export type ExplorerHeader = (typeof EXPLORER_HEADERS)[number];

const ALLOWED_HEADERS: Record<string, true> = {
  "paypal-request-id": true,
  prefer: true,
  "paypal-partner-attribution-id": true,
};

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
    if (value.trim() === "") continue;
    if (ALLOWED_HEADERS[name.toLowerCase()] !== true) continue;
    headers[name] = value.trim();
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
  return `studio-${crypto.randomUUID()}`;
}
