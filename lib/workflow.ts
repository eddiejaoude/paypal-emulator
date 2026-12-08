/**
 * Saved API workflows (#361): the declarative format, and the pure half of
 * running one.
 *
 * A PayPal lifecycle is a sequence rather than one request: create an order,
 * send the buyer to approve it, capture it, refund the capture. A workflow is
 * that sequence written down once, as data: ordered steps, `{{variable}}`
 * substitution, values extracted from one answer for the next request, and
 * assertions on each answer. It is deliberately NOT a script. Postman's
 * pre-request and test scripts need a sandboxed JavaScript runtime that
 * somebody maintains; every rule here is a keyword the runner reads, so a
 * workflow cannot do anything this file does not name.
 *
 * What lives here is everything that needs no I/O: parsing and validating a
 * definition, rendering templates, reading JSON pointers and HATEOAS links,
 * and judging the synchronous assertions. The runner
 * (lib/workflow-runner.ts) owns sending, waiting on webhooks and the schema
 * check, and the store (lib/workflow-store.ts) owns persistence. Client-safe:
 * the dashboard renders these types and the definition's own words.
 *
 * Two rules the format itself enforces, because they are the acceptance
 * criteria and a runtime check alone can be routed around by a hand-edited
 * file:
 *
 *   • A step's path is a PATH under PayPal Emulator's recording proxy, never a URL.
 *     The proxy forwards to the local emulator or to the PayPal sandbox and
 *     to nothing else, so a workflow cannot target live PayPal however it is
 *     written. The approval step's link is held to a sandbox or loopback host
 *     for the same reason (`approvalUrlProblem`).
 *   • Credentials are never a variable. PayPal Emulator mints the bearer token for
 *     every step, `Authorization` is not a header a step may set, and values
 *     are extracted from the REDACTED answer, so a token or a card number in
 *     a response body reaches the next step as the mask the log shows.
 */

import { isRecord } from "@/lib/type-guards";
import { EXPLORER_HEADERS, headerProblem } from "@/lib/explorer/request";
import {
  isReplayableMethod,
  isTokenExchange,
  normaliseReplayPath,
  REPLAY_METHODS,
  type ReplayMethod,
} from "@/lib/replay";

// ─── The format ──────────────────────────────────────────────────────────────

/** The `format` every definition file carries, so a stray JSON is refused. */
export const WORKFLOW_FORMAT = "paypal-emulator-workflow";

/** Bumped when a definition written by this build stops meaning the same. */
export const WORKFLOW_VERSION = 1;

/** A workflow long enough for any lifecycle and short enough to read. */
export const MAX_STEPS = 25;
export const MAX_WORKFLOW_NAME = 120;
export const MAX_STEP_NAME = 120;
export const MAX_DESCRIPTION = 1_000;
export const MAX_EXTRACTIONS = 20;
export const MAX_ASSERTIONS = 20;

/**
 * The largest definition the editor will parse: a 25-step workflow with
 * bodies is a few kilobytes, so this is a bound on a pasted string rather
 * than a budget a real workflow approaches.
 */
export const MAX_DEFINITION_CHARS = 200_000;

/**
 * The longest `pattern` a response schema may carry (#1486). A bound on what
 * a shared workflow can ask the server to match, not a budget a real check
 * approaches: of the patterns in PayPal's own documents
 * (lib/emulator/openapi/specs), the longest that is not an email or host
 * address validator is an RFC 3339 date-time at 144 characters, and the four
 * longer ones are those validators, each built from the nested repetition
 * `repeatedRepetition` refuses anyway.
 */
export const MAX_PATTERN_CHARS = 256;

/** The longest wait a webhook assertion may ask for. */
export const MAX_WEBHOOK_WAIT_MS = 60_000;
/** What a webhook assertion waits when it does not say. */
export const DEFAULT_WEBHOOK_WAIT_MS = 15_000;
/** The highest latency ceiling worth asserting: the proxy's own timeout. */
export const MAX_LATENCY_MS = 120_000;

/** Any JSON value, as a request body or an expected field value. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Where a value a later step needs is read from. */
export type Extraction =
  | { variable: string; from: "status" }
  | { variable: string; from: "header"; name: string }
  | { variable: string; from: "json"; pointer: string }
  /**
   * PayPal's HATEOAS `links[]`: the `href` of the entry with this `rel`. `at`
   * points at the object carrying the array when it is not the top level,
   * such as a capture's own links inside an order.
   */
  | { variable: string; from: "link"; rel: string; at?: string };

/** What the developer's own webhook handler must have answered. */
export const HANDLER_OUTCOMES = ["any", "accepted", "rejected"] as const;
export type HandlerOutcome = (typeof HANDLER_OUTCOMES)[number];

/**
 * The response schema subset an assertion may state. The same keyword subset
 * the emulator validates requests with (lib/emulator/openapi/schema.ts), so
 * one walker judges both, and a keyword outside it is refused at save rather
 * than silently ignored at run.
 */
export interface ResponseSchema {
  type?:
    "object" | "array" | "string" | "number" | "integer" | "boolean" | string[];
  required?: string[];
  properties?: Record<string, ResponseSchema>;
  items?: ResponseSchema;
  enum?: JsonValue[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

export type Assertion =
  | { kind: "status"; equals: number }
  | { kind: "field"; pointer: string; equals: JsonValue }
  | { kind: "present"; pointer: string }
  | { kind: "schema"; schema: ResponseSchema }
  | { kind: "latency"; maxMs: number }
  | {
      kind: "webhook";
      eventType: string;
      /** Template for the resource the delivery must name. */
      resourceId: string;
      handler: HandlerOutcome;
      withinMs: number;
    };

export interface RequestStep {
  kind: "request";
  name: string;
  method: ReplayMethod;
  /** Template: a path under the proxy, query string allowed. */
  path: string;
  /** Template values; names limited to `WORKFLOW_HEADERS`. */
  headers: Record<string, string>;
  /** JSON body; every string in it is a template. */
  body?: JsonValue;
  extract: Extraction[];
  assert: Assertion[];
  /** Keep going when this step fails. Off by default: stop on failure. */
  continueOnFailure: boolean;
}

/**
 * A pause for a person. Buyer approval happens in a browser, on PayPal's
 * sandbox checkout or on PayPal Emulator's own approval page, and the runner does not
 * pretend otherwise: it stops, shows the link, and continues when the
 * developer says the buyer approved.
 */
export interface ApprovalStep {
  kind: "approval";
  name: string;
  /** Template for the link to open, usually `{{approve_url}}`. */
  url: string;
}

export type WorkflowStep = RequestStep | ApprovalStep;

export interface WorkflowDefinition {
  format: typeof WORKFLOW_FORMAT;
  version: typeof WORKFLOW_VERSION;
  name: string;
  description?: string;
  steps: WorkflowStep[];
}

/** A definition as the store holds it. */
export interface StoredWorkflow extends WorkflowDefinition {
  id: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * The headers a step may set. The Explorer's list, which is the proxy's
 * forward list minus the three PayPal Emulator owns (lib/explorer/request.ts):
 * `Authorization` is minted per run, `Content-Type` follows from the body,
 * and `Accept` is JSON on every call a workflow can make.
 */
export const WORKFLOW_HEADERS: readonly string[] = EXPLORER_HEADERS;

const HEADER_BY_LOWER: Record<string, string> = Object.fromEntries(
  WORKFLOW_HEADERS.map((name) => [name.toLowerCase(), name]),
);

/** The idempotency header, spelled the way PayPal documents it. */
export const REQUEST_ID_HEADER = "PayPal-Request-Id";

// ─── Variables and templates ─────────────────────────────────────────────────

/**
 * The variables PayPal Emulator defines before the first step. The names are the
 * `run.` and `PayPal Emulator.` namespaces, which an extraction may not write, so a
 * step can never overwrite them.
 */
export const BUILT_IN_VARIABLES = [
  "run.id",
  "paypal-emulator.return_url",
  "paypal-emulator.cancel_url",
] as const;

const RESERVED_PREFIXES = ["run.", "paypal-emulator."];

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
const MAX_VARIABLE_NAME = 64;

/** `{{ name }}`, with optional spaces inside the braces. */
const PLACEHOLDER = /\{\{\s*([^{}\s]*)\s*\}\}/g;

export function isVariableName(name: string): boolean {
  return name.length <= MAX_VARIABLE_NAME && VARIABLE_NAME.test(name);
}

/** Every variable a template names, in order, duplicates kept. */
export function templateVariables(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "");
}

export type RenderResult =
  { ok: true; value: string } | { ok: false; missing: string[] };

/**
 * Substitute every `{{name}}` in `template`. `encode` is applied to each
 * VALUE, never to the template around it, so a path keeps its slashes and an
 * id with a reserved character cannot change which endpoint is called.
 */
export function renderTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
  encode: (value: string) => string = (value) => value,
): RenderResult {
  const missing = templateVariables(template).filter(
    (name) => !Object.hasOwn(variables, name),
  );
  if (missing.length > 0) return { ok: false, missing: [...new Set(missing)] };
  return {
    ok: true,
    value: template.replace(PLACEHOLDER, (_, name: string) =>
      encode(variables[name] ?? ""),
    ),
  };
}

/**
 * Render every string in a JSON body. Keys are left alone: a key is the
 * contract's word, and a templated key is how a body stops matching it.
 */
export function renderJson(
  value: JsonValue,
  variables: Readonly<Record<string, string>>,
): { ok: true; value: JsonValue } | { ok: false; missing: string[] } {
  const missing = new Set<string>();
  const walk = (node: JsonValue): JsonValue => {
    if (typeof node === "string") {
      const rendered = renderTemplate(node, variables);
      if (rendered.ok) return rendered.value;
      for (const name of rendered.missing) missing.add(name);
      return node;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const out: { [key: string]: JsonValue } = {};
      for (const [key, child] of Object.entries(node)) out[key] = walk(child);
      return out;
    }
    return node;
  };
  const rendered = walk(value);
  return missing.size > 0
    ? { ok: false, missing: [...missing] }
    : { ok: true, value: rendered };
}

/** Every variable a JSON body's strings name. */
function jsonVariables(value: JsonValue): string[] {
  if (typeof value === "string") return templateVariables(value);
  if (Array.isArray(value)) return value.flatMap(jsonVariables);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(jsonVariables);
  }
  return [];
}

/**
 * Every variable a step reads, split by WHEN it reads them. `inputs` build
 * the request, so they must come from earlier steps; `checks` are the
 * assertions, which run after the step's own extractions and may read them
 * (a capture's webhook assertion names the capture id that capture returned).
 */
export function stepVariables(step: WorkflowStep): {
  inputs: string[];
  checks: string[];
} {
  if (step.kind === "approval") {
    return { inputs: templateVariables(step.url), checks: [] };
  }
  return {
    inputs: [
      ...templateVariables(step.path),
      ...Object.values(step.headers).flatMap(templateVariables),
      ...(step.body === undefined ? [] : jsonVariables(step.body)),
    ],
    checks: step.assert.flatMap((assertion) => {
      if (assertion.kind === "webhook") {
        return templateVariables(assertion.resourceId);
      }
      if (assertion.kind === "field") return jsonVariables(assertion.equals);
      return [];
    }),
  };
}

// ─── JSON pointers and links ─────────────────────────────────────────────────

/** RFC 6901: `""` is the whole document, anything else starts with `/`. */
export function isJsonPointer(pointer: string): boolean {
  return pointer === "" || pointer.startsWith("/");
}

export type PointerResult = { found: true; value: unknown } | { found: false };

/** Resolve an RFC 6901 pointer, `~1` and `~0` unescaped. */
export function resolvePointer(
  document: unknown,
  pointer: string,
): PointerResult {
  if (pointer === "") return { found: true, value: document };
  if (!pointer.startsWith("/")) return { found: false };
  let node: unknown = document;
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return { found: false };
      const index = Number(token);
      if (index >= node.length) return { found: false };
      node = node[index];
    } else if (node !== null && typeof node === "object") {
      if (!Object.hasOwn(node, token)) return { found: false };
      node = (node as Record<string, unknown>)[token];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: node };
}

/** The `href` of the `links[]` entry with this `rel`, or null. */
export function linkHref(holder: unknown, rel: string): string | null {
  if (holder === null || typeof holder !== "object") return null;
  const links = (holder as { links?: unknown }).links;
  if (!Array.isArray(links)) return null;
  for (const link of links) {
    if (link === null || typeof link !== "object") continue;
    const entry = link as { rel?: unknown; href?: unknown };
    if (entry.rel === rel && typeof entry.href === "string") return entry.href;
  }
  return null;
}

/** A JSON value as a variable holds it: strings verbatim, the rest as JSON. */
export function variableText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The answer a step got, as the pure half reads it. */
export interface StepResponse {
  status: number;
  /** Lowercase names: the headers the proxy passes back. */
  headers: Readonly<Record<string, string>>;
  /** The redacted body text. */
  body: string;
  durationMs: number;
}

/** The body as JSON, or undefined when it is empty or not JSON. */
export function parseResponseJson(body: string): unknown {
  if (body.trim() === "") return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    // Not JSON: an HTML error page or a truncated body. Every reader here
    // treats undefined as "nothing to read", and each says so in its own
    // words, so there is nothing to handle beyond that.
    return undefined;
  }
}

export type ExtractResult =
  { ok: true; value: string } | { ok: false; reason: string };

/** Read one extraction's value out of an answer. */
export function extractValue(
  extraction: Extraction,
  response: StepResponse,
  json: unknown,
): ExtractResult {
  switch (extraction.from) {
    case "status":
      return { ok: true, value: String(response.status) };
    case "header": {
      const value = response.headers[extraction.name.toLowerCase()];
      return value === undefined
        ? {
            ok: false,
            reason: `the response carried no ${extraction.name} header`,
          }
        : { ok: true, value };
    }
    case "json": {
      if (json === undefined) {
        return { ok: false, reason: "the response body is not JSON" };
      }
      const hit = resolvePointer(json, extraction.pointer);
      return hit.found
        ? { ok: true, value: variableText(hit.value) }
        : {
            ok: false,
            reason: `the response body has nothing at ${extraction.pointer || "the root"}`,
          };
    }
    case "link": {
      if (json === undefined) {
        return { ok: false, reason: "the response body is not JSON" };
      }
      const at = extraction.at ?? "";
      const holder = resolvePointer(json, at);
      const href = holder.found ? linkHref(holder.value, extraction.rel) : null;
      return href === null
        ? {
            ok: false,
            reason: `the response has no "${extraction.rel}" link${
              at ? ` at ${at}` : ""
            }`,
          }
        : { ok: true, value: href };
    }
  }
}

// ─── Assertions ──────────────────────────────────────────────────────────────

/** One assertion's verdict, in the words the run record shows. */
export interface AssertionResult {
  label: string;
  passed: boolean;
  expected: string;
  observed: string;
}

/** Structural equality over JSON values. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (
    a !== null &&
    b !== null &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every(
        (key) =>
          Object.hasOwn(b, key) &&
          jsonEqual(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
          ),
      )
    );
  }
  return false;
}

/** How a value reads in an expected or observed cell. */
function shown(value: unknown): string {
  return value === undefined ? "nothing" : JSON.stringify(value);
}

/**
 * Judge the assertions that need nothing but the answer in hand. The schema
 * and webhook assertions need the emulator's walker and the event store, so
 * the runner judges those; this returns null for them.
 */
export function evaluateSyncAssertion(
  assertion: Assertion,
  response: StepResponse,
  json: unknown,
  variables: Readonly<Record<string, string>>,
): AssertionResult | null {
  switch (assertion.kind) {
    case "status":
      return {
        label: "HTTP status",
        passed: response.status === assertion.equals,
        expected: String(assertion.equals),
        observed: String(response.status),
      };
    case "latency":
      return {
        label: "Latency",
        passed: response.durationMs <= assertion.maxMs,
        expected: `at most ${assertion.maxMs} ms`,
        observed: `${response.durationMs} ms`,
      };
    case "present": {
      const hit =
        json === undefined
          ? { found: false as const }
          : resolvePointer(json, assertion.pointer);
      return {
        label: `Field ${assertion.pointer || "(whole body)"}`,
        passed: hit.found,
        expected: "present",
        observed: hit.found ? shown(hit.value) : "missing",
      };
    }
    case "field": {
      const expected = renderJson(assertion.equals, variables);
      const want = expected.ok ? expected.value : assertion.equals;
      const hit =
        json === undefined
          ? { found: false as const }
          : resolvePointer(json, assertion.pointer);
      return {
        label: `Field ${assertion.pointer || "(whole body)"}`,
        passed: expected.ok && hit.found && jsonEqual(hit.value, want),
        expected: shown(want),
        observed: hit.found ? shown(hit.value) : "missing",
      };
    }
    case "schema":
    case "webhook":
      return null;
  }
}

// ─── Live PayPal is not a target ─────────────────────────────────────────────

const LOOPBACK_HOSTS: Record<string, true> = {
  localhost: true,
  "127.0.0.1": true,
  "[::1]": true,
};

/** PayPal's sandbox web hosts: `www.sandbox.paypal.com` and its siblings. */
const SANDBOX_WEB_SUFFIX = ".sandbox.paypal.com";

/**
 * Why an approval link will not be opened, or null when it may be. The only
 * links a run shows are PayPal Emulator's own (the emulator's approve link and the
 * approval page, both loopback) and PayPal's sandbox checkout. Anything else,
 * PayPal's live checkout above all, stops the run instead: a workflow is a
 * sandbox tool, and a live approval link is a real buyer's payment.
 */
export function approvalUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${url || "The approval link"} is not a URL a browser can open.`;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (LOOPBACK_HOSTS[host]) return null;
    if (parsed.protocol === "https:" && host.endsWith(SANDBOX_WEB_SUFFIX)) {
      return null;
    }
  }
  return (
    `${parsed.origin} is neither PayPal Emulator nor PayPal's sandbox, so the run ` +
    "stopped rather than open it. Workflows run against the Local emulator " +
    "or the PayPal sandbox and never against live PayPal."
  );
}

// ─── Parsing a definition ────────────────────────────────────────────────────

export type ParseResult =
  { ok: true; workflow: WorkflowDefinition } | { ok: false; errors: string[] };

export interface ParseOptions {
  /**
   * The webhook event types an assertion may wait for. The server passes
   * PayPal Emulator's catalogue so a typo is refused at save, instead of every run
   * waiting out the timeout for an event PayPal never sends.
   */
  eventTypes?: readonly string[];
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 32) return false;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.every((item) => isJsonValue(item, depth + 1));
  }
  if (isRecord(value)) {
    return Object.values(value).every((item) => isJsonValue(item, depth + 1));
  }
  return false;
}

/** Keys an object may carry, so a misspelt keyword is refused, not ignored. */
function unknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function text(
  value: unknown,
  max: number,
): { ok: true; value: string } | { ok: false } {
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max
    ? { ok: true, value: trimmed }
    : { ok: false };
}

const EVENT_TYPE = /^[A-Z][A-Z0-9_]*(?:\.[A-Z0-9_]+)+$/;

const SCHEMA_KEYS = [
  "type",
  "required",
  "properties",
  "items",
  "enum",
  "pattern",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
] as const;

const SCHEMA_TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
];

/**
 * The first group that repeats while something inside it repeats too, such
 * as `(a+)+`, `(a*)*` or `(\w+\s?)*`, as written, or null. That nesting gives
 * a backtracking engine exponentially many ways to fail a match, and V8's is
 * one: a run matches the pattern against PayPal's answer on the server's
 * only thread (`compilePattern` in lib/emulator/openapi/schema.ts), so
 * `^(a+)+$` against 28 `a`s and a `!` held it for 1.3 seconds, measured,
 * doubling with every character after that (#1486, CodeQL alert 30,
 * js/regex-injection).
 *
 * A heuristic, knowingly. It misses overlapping alternation such as
 * `(a|a)*`, and quantifiers side by side with no repeated group around them,
 * such as `^.*.*.*.*.*.*.*.*!$`, which took 43.7 seconds to fail 60
 * characters in review: polynomial rather than exponential, with the degree
 * set by how many sit side by side (#1507 decides whether to cap them). It
 * also refuses a few nestings that cannot backtrack, such as `(?:\.\w+)*`,
 * where every pass has to start with a dot; those can be written another
 * way. A linear-time engine closes the whole class, and it is a native
 * dependency, which the decision on #1486 turned down.
 *
 * On the outside, any quantifier whose count can exceed 1 counts: `*`, `+`,
 * `{n,}`, `{n,m}` with m above 1, and an exact `{n}` with n above 1, so
 * `(a+){2}` is refused (`^(a+){8}$` took 2.8 seconds on 40 characters).
 * `?`, `{1}` and `{0,1}` do not, so the optional group in `(\.\d+)?` stays
 * legal. On the inside, any quantifier that varies the length counts, `?`
 * included, while an exact count such as `{2}` does not: it gives the engine
 * no choice to backtrack into.
 *
 * Reads a pattern that already compiled with the `u` flag, which is what
 * keeps the scan this small: in unicode mode every group closes, and a `{`
 * outside a class or an escape is always a quantifier.
 */
function repeatedRepetition(pattern: string): string | null {
  interface Group {
    start: number;
    /** Whether anything inside the group varies in length. */
    varies: boolean;
    parent: Group | null;
  }
  let open: Group = { start: 0, varies: false, parent: null };
  // The group a quantifier right here would apply to, if one just closed.
  let closed: Group | null = null;
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "\\") {
      // `\p{…}`, `\P{…}` and `\u{…}` carry braces that are not a quantifier.
      const next = pattern[i + 1];
      i =
        (next === "p" || next === "P" || next === "u") && pattern[i + 2] === "{"
          ? pattern.indexOf("}", i) + 1
          : i + 2;
      closed = null;
    } else if (char === "[") {
      // One atom; inside a class, `(`, `)`, `{` and `*` are literal.
      i += 1;
      while (i < pattern.length && pattern[i] !== "]") {
        i += pattern[i] === "\\" ? 2 : 1;
      }
      i += 1;
      closed = null;
    } else if (char === "(") {
      open = { start: i, varies: false, parent: open };
      i += 1;
      if (pattern[i] === "?") {
        // Past the group's kind: `?:`, `?=`, `?!`, `?<=`, `?<!` or `?<name>`.
        const kind = pattern.slice(i, i + 3);
        if (kind === "?<=" || kind === "?<!") i += 3;
        else if (kind.startsWith("?<")) i = pattern.indexOf(">", i) + 1;
        else i += 2;
      }
      closed = null;
    } else if (char === ")") {
      closed = open;
      open = open.parent ?? open;
      if (closed.varies) open.varies = true;
      i += 1;
    } else if (char === "*" || char === "+" || char === "?" || char === "{") {
      let end = i + 1;
      let min = char === "+" ? 1 : 0;
      let max = char === "?" ? 1 : Infinity;
      if (char === "{") {
        end = pattern.indexOf("}", i) + 1;
        const [low = "", high] = pattern.slice(i + 1, end - 1).split(",");
        min = Number(low);
        max = high === undefined ? min : high === "" ? Infinity : Number(high);
      }
      // A lazy quantifier (`+?`) repeats exactly as the greedy one does.
      if (pattern[end] === "?") end += 1;
      if (closed?.varies && max > 1) return pattern.slice(closed.start, end);
      if (min !== max) open.varies = true;
      closed = null;
      i = end;
    } else {
      closed = null;
      i += 1;
    }
  }
  return null;
}

/** A response schema in the keyword subset, or the first reason it is not. */
function schemaProblem(value: unknown, at: string, depth = 0): string | null {
  if (depth > 16) return `${at} nests deeper than 16 levels.`;
  if (!isRecord(value)) return `${at} must be a JSON object.`;
  const extra = unknownKeys(value, SCHEMA_KEYS);
  if (extra.length > 0) {
    return (
      `${at} uses ${extra.join(", ")}, which the response schema check does ` +
      `not read. It reads ${SCHEMA_KEYS.join(", ")}.`
    );
  }
  const { type } = value;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    if (
      types.length === 0 ||
      !types.every((t) => typeof t === "string" && SCHEMA_TYPES.includes(t))
    ) {
      return `${at}.type must be one of ${SCHEMA_TYPES.join(", ")}.`;
    }
  }
  if (
    value.required !== undefined &&
    !(
      Array.isArray(value.required) &&
      value.required.every((key) => typeof key === "string")
    )
  ) {
    return `${at}.required must be a list of field names.`;
  }
  for (const bound of [
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
  ] as const) {
    const n = value[bound];
    if (n !== undefined && !(Number.isInteger(n) && (n as number) >= 0)) {
      return `${at}.${bound} must be a whole number of zero or more.`;
    }
  }
  for (const bound of ["minimum", "maximum"] as const) {
    const n = value[bound];
    if (n !== undefined && !(typeof n === "number" && Number.isFinite(n))) {
      return `${at}.${bound} must be a number.`;
    }
  }
  if (value.pattern !== undefined) {
    if (typeof value.pattern !== "string") {
      return `${at}.pattern must be a regular expression string.`;
    }
    if (value.pattern.length > MAX_PATTERN_CHARS) {
      return (
        `${at}.pattern is ${value.pattern.length} characters long, over the ` +
        `${MAX_PATTERN_CHARS} a response pattern may have. Shorten it, or ` +
        `check the value with enum or a field assertion instead.`
      );
    }
    try {
      new RegExp(value.pattern, "u");
    } catch {
      return `${at}.pattern is not a regular expression.`;
    }
    const nested = repeatedRepetition(value.pattern);
    if (nested !== null) {
      return (
        `${at}.pattern repeats a group that itself repeats: ${nested}. ` +
        `Matching a response against that can stall PayPal Emulator. Rewrite ` +
        `it so the repeated group has no quantifier of its own, with a looser ` +
        `pattern such as [\\w\\s]* in place of (\\w+\\s?)*. That accepts any ` +
        `mix of those characters, so where their order matters, check the ` +
        `parts separately.`
      );
    }
  }
  if (
    value.enum !== undefined &&
    !(Array.isArray(value.enum) && value.enum.every((v) => isJsonValue(v)))
  ) {
    return `${at}.enum must be a list of JSON values.`;
  }
  if (value.items !== undefined) {
    const problem = schemaProblem(value.items, `${at}.items`, depth + 1);
    if (problem) return problem;
  }
  if (value.properties !== undefined) {
    if (!isRecord(value.properties)) {
      return `${at}.properties must be an object of schemas.`;
    }
    for (const [key, child] of Object.entries(value.properties)) {
      const problem = schemaProblem(
        child,
        `${at}.properties.${key}`,
        depth + 1,
      );
      if (problem) return problem;
    }
  }
  return null;
}

function parseExtraction(
  value: unknown,
  where: string,
  errors: string[],
): Extraction | null {
  if (!isRecord(value)) {
    errors.push(`${where} must be an object.`);
    return null;
  }
  const variable = value.variable;
  if (typeof variable !== "string" || !isVariableName(variable)) {
    errors.push(
      `${where}.variable must be a name made of letters, digits, underscores ` +
        "and dots, starting with a letter or underscore.",
    );
    return null;
  }
  if (RESERVED_PREFIXES.some((prefix) => variable.startsWith(prefix))) {
    errors.push(
      `${where}.variable ${variable} is in a namespace PayPal Emulator defines ` +
        `(${BUILT_IN_VARIABLES.join(", ")}), so a step cannot write it.`,
    );
    return null;
  }
  const allowed = ["variable", "from", "name", "pointer", "rel", "at"];
  const extra = unknownKeys(value, allowed);
  if (extra.length > 0) {
    errors.push(`${where} has unknown keys: ${extra.join(", ")}.`);
    return null;
  }
  switch (value.from) {
    case "status":
      return { variable, from: "status" };
    case "header": {
      const name = text(value.name, 100);
      if (!name.ok) {
        errors.push(`${where}.name must name the response header to read.`);
        return null;
      }
      return { variable, from: "header", name: name.value };
    }
    case "json": {
      if (typeof value.pointer !== "string" || !isJsonPointer(value.pointer)) {
        errors.push(
          `${where}.pointer must be a JSON pointer such as /id or ` +
            "/purchase_units/0/payments/captures/0/id.",
        );
        return null;
      }
      return { variable, from: "json", pointer: value.pointer };
    }
    case "link": {
      const rel = text(value.rel, 100);
      if (!rel.ok) {
        errors.push(`${where}.rel must name the link, such as approve.`);
        return null;
      }
      if (
        value.at !== undefined &&
        (typeof value.at !== "string" || !isJsonPointer(value.at))
      ) {
        errors.push(`${where}.at must be a JSON pointer.`);
        return null;
      }
      return {
        variable,
        from: "link",
        rel: rel.value,
        ...(typeof value.at === "string" && value.at !== ""
          ? { at: value.at }
          : {}),
      };
    }
    default:
      errors.push(`${where}.from must be status, header, json or link.`);
      return null;
  }
}

function parseAssertion(
  value: unknown,
  where: string,
  errors: string[],
  options: ParseOptions,
): Assertion | null {
  if (!isRecord(value)) {
    errors.push(`${where} must be an object.`);
    return null;
  }
  const keys = (allowed: readonly string[]): boolean => {
    const extra = unknownKeys(value, ["kind", ...allowed]);
    if (extra.length === 0) return true;
    errors.push(`${where} has unknown keys: ${extra.join(", ")}.`);
    return false;
  };
  switch (value.kind) {
    case "status": {
      if (!keys(["equals"])) return null;
      const n = value.equals;
      if (!(
        Number.isInteger(n) &&
        (n as number) >= 100 &&
        (n as number) <= 599
      )) {
        errors.push(`${where}.equals must be an HTTP status from 100 to 599.`);
        return null;
      }
      return { kind: "status", equals: n as number };
    }
    case "field": {
      if (!keys(["pointer", "equals"])) return null;
      if (typeof value.pointer !== "string" || !isJsonPointer(value.pointer)) {
        errors.push(`${where}.pointer must be a JSON pointer such as /status.`);
        return null;
      }
      if (!Object.hasOwn(value, "equals") || !isJsonValue(value.equals)) {
        errors.push(`${where}.equals must be the JSON value expected.`);
        return null;
      }
      return { kind: "field", pointer: value.pointer, equals: value.equals };
    }
    case "present": {
      if (!keys(["pointer"])) return null;
      if (typeof value.pointer !== "string" || !isJsonPointer(value.pointer)) {
        errors.push(`${where}.pointer must be a JSON pointer such as /id.`);
        return null;
      }
      return { kind: "present", pointer: value.pointer };
    }
    case "schema": {
      if (!keys(["schema"])) return null;
      const problem = schemaProblem(value.schema, `${where}.schema`);
      if (problem) {
        errors.push(problem);
        return null;
      }
      return { kind: "schema", schema: value.schema as ResponseSchema };
    }
    case "latency": {
      if (!keys(["maxMs"])) return null;
      const n = value.maxMs;
      if (!(
        Number.isInteger(n) &&
        (n as number) >= 1 &&
        (n as number) <= MAX_LATENCY_MS
      )) {
        errors.push(
          `${where}.maxMs must be a whole number of milliseconds from 1 to ` +
            `${MAX_LATENCY_MS}.`,
        );
        return null;
      }
      return { kind: "latency", maxMs: n as number };
    }
    case "webhook": {
      if (!keys(["eventType", "resourceId", "handler", "withinMs"])) {
        return null;
      }
      const eventType = value.eventType;
      if (typeof eventType !== "string" || !EVENT_TYPE.test(eventType)) {
        errors.push(
          `${where}.eventType must be a PayPal event type such as ` +
            "PAYMENT.CAPTURE.COMPLETED.",
        );
        return null;
      }
      if (options.eventTypes && !options.eventTypes.includes(eventType)) {
        errors.push(
          `${where}.eventType ${eventType} is not an event type PayPal Emulator ` +
            "knows, so no delivery could ever satisfy it. Check the spelling " +
            "against the Webhooks page.",
        );
        return null;
      }
      const resourceId = text(value.resourceId, 200);
      if (!resourceId.ok) {
        errors.push(
          `${where}.resourceId must name the resource the delivery is ` +
            "about, usually a variable such as {{capture_id}}.",
        );
        return null;
      }
      const handler = value.handler ?? "any";
      if (
        typeof handler !== "string" ||
        !(HANDLER_OUTCOMES as readonly string[]).includes(handler)
      ) {
        errors.push(`${where}.handler must be ${HANDLER_OUTCOMES.join(", ")}.`);
        return null;
      }
      const within = value.withinMs ?? DEFAULT_WEBHOOK_WAIT_MS;
      if (!(
        Number.isInteger(within) &&
        (within as number) >= 1 &&
        (within as number) <= MAX_WEBHOOK_WAIT_MS
      )) {
        errors.push(
          `${where}.withinMs must be a whole number of milliseconds from 1 ` +
            `to ${MAX_WEBHOOK_WAIT_MS}.`,
        );
        return null;
      }
      return {
        kind: "webhook",
        eventType,
        resourceId: resourceId.value,
        handler: handler as HandlerOutcome,
        withinMs: within as number,
      };
    }
    default:
      errors.push(
        `${where}.kind must be status, field, present, schema, latency or ` +
          "webhook.",
      );
      return null;
  }
}

/**
 * Why a step's path template cannot be sent, or null. The template is
 * checked with its placeholders in place: they are replaced by encoded
 * values at run time, so they can only ever fill a segment.
 */
export function stepPathProblem(path: string): string | null {
  const normalised = normaliseReplayPath(path);
  if (normalised === null || normalised !== path.trim()) {
    return (
      `${path || "The path"} is not a path under PayPal Emulator's proxy. Write the ` +
      "path alone, such as /v2/checkout/orders: workflows run through the " +
      "proxy against the Local emulator or the PayPal sandbox, never at a " +
      "URL of their own."
    );
  }
  if (isTokenExchange(normalised)) {
    return (
      `${normalised.split("?")[0]} cannot be a step: PayPal Emulator mints the ` +
      "bearer token for every step itself, and never stores the credentials " +
      "PayPal's token calls take."
    );
  }
  return null;
}

function parseRequestStep(
  value: Record<string, unknown>,
  where: string,
  errors: string[],
  options: ParseOptions,
): RequestStep | null {
  const extra = unknownKeys(value, [
    "kind",
    "name",
    "method",
    "path",
    "headers",
    "body",
    "extract",
    "assert",
    "continueOnFailure",
  ]);
  if (extra.length > 0) {
    errors.push(`${where} has unknown keys: ${extra.join(", ")}.`);
    return null;
  }
  const name = text(value.name, MAX_STEP_NAME);
  if (!name.ok) {
    errors.push(`${where}.name must be 1 to ${MAX_STEP_NAME} characters.`);
    return null;
  }
  const label = `${where} (${name.value})`;
  const method =
    typeof value.method === "string" ? value.method.toUpperCase() : "";
  if (!isReplayableMethod(method)) {
    errors.push(`${label}.method must be one of ${REPLAY_METHODS.join(", ")}.`);
    return null;
  }
  if (typeof value.path !== "string") {
    errors.push(`${label}.path must be a path such as /v2/checkout/orders.`);
    return null;
  }
  const pathProblem = stepPathProblem(value.path);
  if (pathProblem) {
    errors.push(`${label}: ${pathProblem}`);
    return null;
  }

  const headers: Record<string, string> = {};
  if (value.headers !== undefined) {
    if (!isRecord(value.headers)) {
      errors.push(`${label}.headers must be an object of header values.`);
      return null;
    }
    for (const [raw, headerValue] of Object.entries(value.headers)) {
      const canonical = HEADER_BY_LOWER[raw.toLowerCase()];
      if (!canonical) {
        errors.push(
          `${label}.headers.${raw} is not a header a step may set. PayPal Emulator ` +
            "mints Authorization and sets Content-Type itself; a step may " +
            `set ${WORKFLOW_HEADERS.join(", ")}.`,
        );
        return null;
      }
      if (typeof headerValue !== "string") {
        errors.push(`${label}.headers.${raw} must be a string.`);
        return null;
      }
      // Placeholders are filled at run time and rechecked then; what is
      // checked here is everything the author typed around them.
      const problem = headerProblem(
        canonical,
        headerValue.replace(PLACEHOLDER, "x"),
      );
      if (problem) {
        errors.push(`${label}: ${problem}`);
        return null;
      }
      headers[canonical] = headerValue;
    }
  }

  let body: JsonValue | undefined;
  if (value.body !== undefined) {
    if (method === "GET") {
      errors.push(`${label}.body: a GET request carries no body.`);
      return null;
    }
    if (!isJsonValue(value.body)) {
      errors.push(`${label}.body must be JSON.`);
      return null;
    }
    body = value.body;
  }

  const extract: Extraction[] = [];
  if (value.extract !== undefined) {
    if (
      !Array.isArray(value.extract) ||
      value.extract.length > MAX_EXTRACTIONS
    ) {
      errors.push(
        `${label}.extract must be a list of at most ${MAX_EXTRACTIONS} ` +
          "extractions.",
      );
      return null;
    }
    for (const [i, item] of value.extract.entries()) {
      const parsed = parseExtraction(item, `${label}.extract[${i}]`, errors);
      if (!parsed) return null;
      extract.push(parsed);
    }
  }

  const assert: Assertion[] = [];
  if (value.assert !== undefined) {
    if (!Array.isArray(value.assert) || value.assert.length > MAX_ASSERTIONS) {
      errors.push(
        `${label}.assert must be a list of at most ${MAX_ASSERTIONS} ` +
          "assertions.",
      );
      return null;
    }
    for (const [i, item] of value.assert.entries()) {
      const parsed = parseAssertion(
        item,
        `${label}.assert[${i}]`,
        errors,
        options,
      );
      if (!parsed) return null;
      assert.push(parsed);
    }
  }

  if (
    value.continueOnFailure !== undefined &&
    typeof value.continueOnFailure !== "boolean"
  ) {
    errors.push(`${label}.continueOnFailure must be true or false.`);
    return null;
  }

  return {
    kind: "request",
    name: name.value,
    method,
    path: value.path.trim(),
    headers,
    ...(body === undefined ? {} : { body }),
    extract,
    assert,
    continueOnFailure: value.continueOnFailure === true,
  };
}

function parseApprovalStep(
  value: Record<string, unknown>,
  where: string,
  errors: string[],
): ApprovalStep | null {
  const extra = unknownKeys(value, ["kind", "name", "url"]);
  if (extra.length > 0) {
    errors.push(`${where} has unknown keys: ${extra.join(", ")}.`);
    return null;
  }
  const name = text(value.name, MAX_STEP_NAME);
  if (!name.ok) {
    errors.push(`${where}.name must be 1 to ${MAX_STEP_NAME} characters.`);
    return null;
  }
  const url = text(value.url, 2_000);
  if (!url.ok) {
    errors.push(
      `${where} (${name.value}).url must be the link the buyer opens, ` +
        "usually {{approve_url}}.",
    );
    return null;
  }
  // A literal link is checked now; a templated one when it is filled in.
  if (templateVariables(url.value).length === 0) {
    const problem = approvalUrlProblem(url.value);
    if (problem) {
      errors.push(`${where} (${name.value}).url: ${problem}`);
      return null;
    }
  }
  return { kind: "approval", name: name.value, url: url.value };
}

/**
 * Parse and validate a definition: the shape, every keyword, and that every
 * `{{variable}}` a step reads is defined before that step runs. Every problem
 * is collected rather than the first, so one save names all of them.
 */
export function parseWorkflowDefinition(
  raw: unknown,
  options: ParseOptions = {},
): ParseResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ["A workflow must be a JSON object."] };
  }
  const extra = unknownKeys(raw, [
    "format",
    "version",
    "name",
    "description",
    "steps",
    // The store's own fields, tolerated so an exported file re-imports.
    "id",
    "createdAt",
    "updatedAt",
  ]);
  if (extra.length > 0) {
    errors.push(`The workflow has unknown keys: ${extra.join(", ")}.`);
  }
  if (raw.format !== WORKFLOW_FORMAT) {
    errors.push(`format must be "${WORKFLOW_FORMAT}".`);
  }
  if (raw.version !== WORKFLOW_VERSION) {
    errors.push(`version must be ${WORKFLOW_VERSION}.`);
  }
  const name = text(raw.name, MAX_WORKFLOW_NAME);
  if (!name.ok)
    errors.push(`name must be 1 to ${MAX_WORKFLOW_NAME} characters.`);
  let description: string | undefined;
  if (raw.description !== undefined) {
    if (
      typeof raw.description !== "string" ||
      raw.description.length > MAX_DESCRIPTION
    ) {
      errors.push(
        `description must be text of at most ${MAX_DESCRIPTION} characters.`,
      );
    } else if (raw.description.trim() !== "") {
      description = raw.description.trim();
    }
  }

  const steps: WorkflowStep[] = [];
  if (!Array.isArray(raw.steps) || raw.steps.length > MAX_STEPS) {
    errors.push(`steps must be a list of at most ${MAX_STEPS} steps.`);
  } else {
    for (const [i, item] of raw.steps.entries()) {
      const where = `Step ${i + 1}`;
      if (!isRecord(item)) {
        errors.push(`${where} must be an object.`);
        continue;
      }
      const step =
        item.kind === "approval"
          ? parseApprovalStep(item, where, errors)
          : item.kind === "request"
            ? parseRequestStep(item, where, errors, options)
            : (errors.push(`${where}.kind must be request or approval.`), null);
      if (step) steps.push(step);
    }
  }

  // Only meaningful once every step parsed: a step that failed to parse
  // would shift every later step's defined set.
  if (errors.length === 0) {
    const defined = new Set<string>(BUILT_IN_VARIABLES);
    const undefinedUse = (i: number, step: WorkflowStep, variable: string) =>
      errors.push(
        `Step ${i + 1} (${step.name}) uses {{${variable}}}, which no ` +
          "earlier step extracts. Add an extraction to an earlier step or " +
          "correct the name.",
      );
    steps.forEach((step, i) => {
      const { inputs, checks } = stepVariables(step);
      for (const variable of new Set(inputs)) {
        if (!defined.has(variable)) undefinedUse(i, step, variable);
      }
      if (step.kind === "request") {
        for (const extraction of step.extract) defined.add(extraction.variable);
      }
      for (const variable of new Set(checks)) {
        if (!defined.has(variable) && !inputs.includes(variable)) {
          undefinedUse(i, step, variable);
        }
      }
    });
  }

  if (errors.length > 0 || !name.ok) return { ok: false, errors };
  return {
    ok: true,
    workflow: {
      format: WORKFLOW_FORMAT,
      version: WORKFLOW_VERSION,
      name: name.value,
      ...(description === undefined ? {} : { description }),
      steps,
    },
  };
}

/** Parse the editor's text, refusing an oversized or unparseable string. */
export function parseWorkflowText(
  source: string,
  options: ParseOptions = {},
): ParseResult {
  if (source.length > MAX_DEFINITION_CHARS) {
    return {
      ok: false,
      errors: [
        `The definition is ${source.length.toLocaleString("en-US")} ` +
          `characters, over the ${MAX_DEFINITION_CHARS.toLocaleString("en-US")}` +
          "-character limit.",
      ],
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source) as unknown;
  } catch (err) {
    return {
      ok: false,
      errors: [
        `The definition is not valid JSON: ${
          err instanceof Error ? err.message : "it could not be parsed"
        }.`,
      ],
    };
  }
  return parseWorkflowDefinition(raw, options);
}

/** A definition as the editor shows it and an export downloads it. */
export function workflowText(workflow: WorkflowDefinition): string {
  const definition: WorkflowDefinition = {
    format: workflow.format,
    version: workflow.version,
    name: workflow.name,
    ...(workflow.description === undefined
      ? {}
      : { description: workflow.description }),
    steps: workflow.steps,
  };
  return `${JSON.stringify(definition, null, 2)}\n`;
}

// ─── The example ─────────────────────────────────────────────────────────────

/**
 * The lifecycle the issue names: create, approve, capture, refund, with the
 * webhook the capture fires. Every value is synthetic, and every step runs
 * against both targets: the emulator serves all four operations, and on the
 * sandbox the approval pause is PayPal's own checkout.
 */
export function checkoutExampleWorkflow(): WorkflowDefinition {
  return {
    format: WORKFLOW_FORMAT,
    version: WORKFLOW_VERSION,
    name: "Checkout: create, approve, capture, refund",
    description:
      "Creates a 25.00 USD order, pauses for buyer approval, captures it, " +
      "waits for the capture webhook, and refunds 5.00 USD.",
    steps: [
      {
        kind: "request",
        name: "Create order",
        method: "POST",
        path: "/v2/checkout/orders",
        headers: {},
        body: {
          intent: "CAPTURE",
          purchase_units: [
            {
              reference_id: "workflow-example",
              amount: { currency_code: "USD", value: "25.00" },
            },
          ],
          // `application_context` rather than `payment_source`: it is what
          // both targets answer with a 201 CREATED and an `approve` link
          // (the emulator keeps these URLs for its approval page, see
          // rememberApprovalContext in lib/emulator/handlers/orders.ts).
          // Measured against api-m.sandbox.paypal.com on 2026-10-01 with
          // this exact body: 201, status CREATED, links self, approve,
          // update, capture, the approve link on www.sandbox.paypal.com
          // (which approvalUrlProblem allows); the same PayPal-Request-Id
          // replayed answered 200 with the same order id; and a capture
          // before approval answered 422 UNPROCESSABLE_ENTITY
          // ORDER_NOT_APPROVED on both attempts under one key.
          application_context: {
            return_url: "{{paypal-emulator.return_url}}",
            cancel_url: "{{paypal-emulator.cancel_url}}",
          },
        },
        extract: [
          { variable: "order_id", from: "json", pointer: "/id" },
          { variable: "approve_url", from: "link", rel: "approve" },
        ],
        assert: [
          { kind: "status", equals: 201 },
          { kind: "field", pointer: "/status", equals: "CREATED" },
        ],
        continueOnFailure: false,
      },
      {
        kind: "approval",
        name: "Buyer approves",
        url: "{{approve_url}}",
      },
      {
        kind: "request",
        name: "Capture order",
        method: "POST",
        path: "/v2/checkout/orders/{{order_id}}/capture",
        headers: {},
        body: {},
        extract: [
          {
            variable: "capture_id",
            from: "json",
            pointer: "/purchase_units/0/payments/captures/0/id",
          },
        ],
        assert: [
          { kind: "status", equals: 201 },
          { kind: "field", pointer: "/status", equals: "COMPLETED" },
          {
            kind: "schema",
            schema: {
              type: "object",
              required: ["id", "status", "purchase_units"],
            },
          },
          {
            kind: "webhook",
            eventType: "PAYMENT.CAPTURE.COMPLETED",
            resourceId: "{{capture_id}}",
            handler: "any",
            withinMs: DEFAULT_WEBHOOK_WAIT_MS,
          },
        ],
        continueOnFailure: false,
      },
      {
        kind: "request",
        name: "Refund part of the capture",
        method: "POST",
        path: "/v2/payments/captures/{{capture_id}}/refund",
        headers: {},
        body: { amount: { currency_code: "USD", value: "5.00" } },
        extract: [{ variable: "refund_id", from: "json", pointer: "/id" }],
        assert: [
          { kind: "status", equals: 201 },
          { kind: "field", pointer: "/status", equals: "COMPLETED" },
        ],
        continueOnFailure: false,
      },
    ],
  };
}
