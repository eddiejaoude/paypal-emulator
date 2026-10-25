/**
 * One request, written as a call to the official PayPal Server SDK (#362).
 *
 * The API Explorer's preview and the API Requests inspector both hand this
 * module the request they hold, in the same `{ method, path, headers, body }`
 * shape, and get back either TypeScript or the reason there is none. Both
 * then show cURL beside it, so a refusal here is never a dead end.
 *
 * The operation model is `paypal-server-sdk.json`, read out of the SDK's
 * own source at one pinned release by `scripts/vendor-paypal-sdk.mjs`. That
 * is what lets the output type-check: the SDK renames every JSON key
 * (`purchase_units` is `purchaseUnits`) and models every enum as a
 * TypeScript `enum`, so `"CAPTURE"` has to be written
 * `CheckoutPaymentIntent.Capture` or it does not compile.
 *
 * The rule throughout is equivalence: the generated call must send the same
 * method, path, query, body and headers as the request it came from. Where
 * the SDK cannot say something the request says (a field its model does not
 * have, a header its method does not take, a value its enum does not list),
 * the answer is a refusal naming that thing, not code that quietly sends a
 * different request.
 *
 * Client-safe: pure functions over a JSON import. The JSON is 29 kB gzipped,
 * so the components that call this load it with `next/dynamic` only once a
 * request is on screen.
 */

import sdkModel from "@/lib/sdk-code/paypal-server-sdk.json";
import { MASK } from "@/lib/redact";
import { SDK_CLIENT_EXPORT, SDK_CLIENT_FILE } from "@/lib/sdk-code/setup";

/** A value's type as the SDK declares it. */
export type SdkType =
  | { kind: "string" | "number" | "boolean" | "bigint" | "unknown" }
  | { kind: "array"; items: SdkType }
  | { kind: "object"; name: string }
  | { kind: "enum"; name: string };

interface SdkArgument {
  arg: string;
  type: SdkType;
  required: boolean;
}

interface SdkNamedArgument extends SdkArgument {
  /** The query parameter or header name on the wire. */
  name: string;
}

export interface SdkOperation {
  controller: string;
  method: string;
  httpMethod: string;
  /** The SDK's path template, `{arg}` for each path parameter. */
  path: string;
  pathParams: SdkArgument[];
  query: SdkNamedArgument[];
  headers: SdkNamedArgument[];
  body?: SdkArgument;
  /**
   * Argument names in order for a method that takes them positionally
   * (`getBillingPlan(id)`); null for the usual single `{ ... }` object.
   */
  positional: string[] | null;
}

interface SdkProperty {
  json: string;
  ts: string;
  required: boolean;
  type: SdkType;
}

interface SdkModelFile {
  package: string;
  version: string;
  operations: SdkOperation[];
  models: Record<string, SdkProperty[]>;
  enums: Record<string, Record<string, string>>;
}

const MODEL: SdkModelFile = sdkModel as SdkModelFile;

/** What every snippet assumes, shown beside it. */
export const SDK_PACKAGE = MODEL.package;
export const SDK_VERSION = MODEL.version;

/** The request a caller holds: path under the API root, query included. */
export interface CodeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export type SdkCode =
  | {
      ok: true;
      code: string;
      /** Where the snippet is meant to live, e.g. `lib/capture-order.ts`. */
      file: string;
      /** `OrdersController.captureOrder`, for the label. */
      call: string;
    }
  | { ok: false; reason: string };

/**
 * Headers the SDK sets itself and PayPal Emulator does not ask it to: the token it
 * mints, the content type of the body it serializes, and the JSON it accepts.
 * Every other header on the request has to map to an SDK argument.
 */
const TRANSPORT_HEADERS: Record<string, true> = {
  authorization: true,
  "content-type": true,
  accept: true,
};

/** The token exchange path, which the SDK's `Client` performs itself. */
const TOKEN_PATH = "/v1/oauth2/token";

/** The suffix `truncate` in the proxy route appends to a long stored body. */
const TRUNCATED = "… [truncated]";

type Rendered = { ok: true; text: string } | { ok: false; reason: string };

const refuse = (reason: string): { ok: false; reason: string } => ({
  ok: false,
  reason,
});

/** Literal segments outrank `{param}` segments when two templates match. */
function specificity(template: string): number {
  return template.split("/").filter((s) => s !== "" && !s.startsWith("{"))
    .length;
}

/**
 * The SDK operation for a method and a concrete path, plus the decoded value
 * of each path parameter in template order.
 */
export function matchOperation(
  method: string,
  pathname: string,
): { operation: SdkOperation; values: string[] } | null {
  const segments = pathname.split("/");
  let best: { operation: SdkOperation; values: string[] } | null = null;
  for (const operation of MODEL.operations) {
    if (operation.httpMethod !== method.toUpperCase()) continue;
    const template = operation.path.split("/");
    if (template.length !== segments.length) continue;
    const values: string[] = [];
    let matched = true;
    for (const [i, part] of template.entries()) {
      const segment = segments[i] ?? "";
      if (part.startsWith("{")) {
        if (segment === "") {
          matched = false;
          break;
        }
        values.push(segment);
      } else if (part !== segment) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    if (
      !best ||
      specificity(operation.path) > specificity(best.operation.path)
    ) {
      best = { operation, values };
    }
  }
  return best;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyKey(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

/** `captureOrder` as `capture-order`, for the suggested file name. */
function kebab(name: string): string {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/** A JSON pointer segment, escaped per RFC 6901. */
function pointerTo(pointer: string, key: string | number): string {
  return `${pointer}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function where(pointer: string): string {
  return pointer === "" ? "the body" : `${pointer} in the body`;
}

/**
 * A JSON value as a TypeScript expression of the SDK type, or the reason it
 * cannot be one. `imports` collects the enums the expression names.
 */
function render(
  value: unknown,
  type: SdkType,
  pointer: string,
  indent: string,
  imports: Set<string>,
): Rendered {
  const inner = `${indent}  `;
  switch (type.kind) {
    case "unknown":
      // Passed through by the SDK as-is (a PATCH `value`), so the JSON keys
      // stay PayPal's. Re-indented to sit inside the call.
      return {
        ok: true,
        text: JSON.stringify(value, null, 2).replaceAll("\n", `\n${indent}`),
      };
    case "string":
    case "number":
    case "boolean":
      if (typeof value !== type.kind) {
        return refuse(
          `The SDK types ${where(pointer)} as a ${type.kind}, and this request sends ${describe(value)}.`,
        );
      }
      return { ok: true, text: JSON.stringify(value) };
    case "bigint":
      return refuse(
        `The SDK types ${where(pointer)} as a bigint, which PayPal Emulator does not write.`,
      );
    case "enum": {
      const members = MODEL.enums[type.name] ?? {};
      // Own keys only: "constructor" or "toString" would otherwise resolve
      // through Object.prototype to a function and print as a member.
      const member =
        typeof value === "string" && Object.hasOwn(members, value)
          ? members[value]
          : undefined;
      if (member === undefined) {
        return refuse(
          `${SDK_PACKAGE} ${SDK_VERSION} lists no ${type.name} member for ${JSON.stringify(value)} at ${where(pointer)}.`,
        );
      }
      imports.add(type.name);
      return { ok: true, text: `${type.name}.${member}` };
    }
    case "array": {
      if (!Array.isArray(value)) {
        return refuse(
          `The SDK types ${where(pointer)} as an array, and this request sends ${describe(value)}.`,
        );
      }
      if (value.length === 0) return { ok: true, text: "[]" };
      const items: string[] = [];
      for (const [i, item] of value.entries()) {
        const rendered = render(
          item,
          type.items,
          pointerTo(pointer, i),
          inner,
          imports,
        );
        if (!rendered.ok) return rendered;
        items.push(`${inner}${rendered.text},`);
      }
      return { ok: true, text: `[\n${items.join("\n")}\n${indent}]` };
    }
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return refuse(
          `The SDK types ${where(pointer)} as ${type.name}, and this request sends ${describe(value)}.`,
        );
      }
      const properties = MODEL.models[type.name] ?? [];
      const byJson = new Map(properties.map((p) => [p.json, p]));
      const lines: string[] = [];
      for (const [key, child] of Object.entries(value)) {
        const property = byJson.get(key);
        const at = pointerTo(pointer, key);
        if (!property) {
          return refuse(
            `${SDK_PACKAGE} ${SDK_VERSION} has no "${key}" field on ${type.name}, so it cannot send ${where(at)}.`,
          );
        }
        const rendered = render(child, property.type, at, inner, imports);
        if (!rendered.ok) return rendered;
        lines.push(`${inner}${propertyKey(property.ts)}: ${rendered.text},`);
      }
      for (const property of properties) {
        if (property.required && !(property.json in value)) {
          return refuse(
            `The SDK's ${type.name} requires "${property.json}" at ${where(pointer)}, and this request leaves it out.`,
          );
        }
      }
      if (lines.length === 0) return { ok: true, text: "{}" };
      return { ok: true, text: `{\n${lines.join("\n")}\n${indent}}` };
    }
  }
}

/** A query string value converted to the scalar the SDK argument declares. */
function queryValue(name: string, raw: string, type: SdkType): Rendered {
  switch (type.kind) {
    case "string":
      return { ok: true, text: JSON.stringify(raw) };
    case "number":
      // A plain decimal round-trips through the SDK's own String(); anything
      // else (`1e3`, ` 10`, `0x10`) would be sent spelled differently.
      if (/^-?\d+(\.\d+)?$/.test(raw) && String(Number(raw)) === raw) {
        return { ok: true, text: raw };
      }
      return refuse(
        `The SDK types the ${name} query parameter as a number, and "${raw}" would not be sent as written.`,
      );
    case "boolean":
      if (raw === "true" || raw === "false") return { ok: true, text: raw };
      return refuse(
        `The SDK types the ${name} query parameter as true or false, and this request sends "${raw}".`,
      );
    default:
      return refuse(
        `The SDK serializes the ${name} query parameter as a list in its own format, so PayPal Emulator cannot promise it sends "${raw}" as written.`,
      );
  }
}

/**
 * The request as an SDK call, or why it cannot be one. Never throws: every
 * refusal is a sentence the page shows above the cURL fallback.
 */
export function generateSdkCode(request: CodeRequest): SdkCode {
  const method = request.method.toUpperCase();
  const queryAt = request.path.indexOf("?");
  const pathname =
    queryAt === -1 ? request.path : request.path.slice(0, queryAt);
  const search = queryAt === -1 ? "" : request.path.slice(queryAt + 1);

  if (pathname === TOKEN_PATH) {
    return refuse(
      `The SDK's Client requests and renews its own access token from the credentials in ${SDK_CLIENT_FILE}, so an app never makes this call itself.`,
    );
  }

  const match = matchOperation(method, pathname);
  if (!match) {
    return refuse(
      `${SDK_PACKAGE} ${SDK_VERSION} has no method for ${method} ${pathname}. It covers Orders, Payments, Subscriptions, Transaction Search and Payment Method Tokens.`,
    );
  }
  const { operation } = match;
  const call = `${operation.controller}.${operation.method}`;

  /** Argument name to the TypeScript expression it is passed. */
  const args: [string, string][] = [];
  for (const [i, parameter] of operation.pathParams.entries()) {
    const raw = match.values[i] ?? "";
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // A malformed escape is a property of the request, not a fault to
      // propagate: the answer is the sentence below.
      return refuse(
        `The path segment "${raw}" is not valid percent-encoding, so it cannot be passed to ${call}.`,
      );
    }
    args.push([parameter.arg, JSON.stringify(decoded)]);
  }

  const seen = new Set<string>();
  for (const [name, raw] of new URLSearchParams(search)) {
    const parameter = operation.query.find((q) => q.name === name);
    if (!parameter) {
      return refuse(
        `${call} in ${SDK_VERSION} has no ${name} query parameter.`,
      );
    }
    if (seen.has(name)) {
      return refuse(
        `This request sends ${name} more than once, and ${call} takes one value.`,
      );
    }
    seen.add(name);
    const value = queryValue(name, raw, parameter.type);
    if (!value.ok) return value;
    args.push([parameter.arg, value.text]);
  }

  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (TRANSPORT_HEADERS[lower] === true || value.trim() === "") continue;
    const parameter = operation.headers.find(
      (h) => h.name.toLowerCase() === lower,
    );
    if (!parameter) {
      return refuse(
        `${call} in ${SDK_VERSION} cannot send the ${name} header this request carries.`,
      );
    }
    args.push([parameter.arg, JSON.stringify(value.trim())]);
  }

  const imports = new Set<string>();
  const body = request.body?.trim() ?? "";
  if (body !== "") {
    if (!operation.body) {
      return refuse(`${call} sends no body, and this request has one.`);
    }
    if (body.endsWith(TRUNCATED)) {
      return refuse(
        "PayPal Emulator stored only the start of this request's body, so it cannot be written out in full.",
      );
    }
    if (body.includes(MASK)) {
      return refuse(
        "This request's body was redacted when PayPal Emulator recorded it, so the SDK call would send the mask instead of the value.",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Unparseable text is an answer, not a fault: the refusal says so.
      return refuse("The request body is not valid JSON.");
    }
    // Six spaces: the body sits inside the call, inside `try`, inside the
    // exported function.
    const rendered = render(parsed, operation.body.type, "", "      ", imports);
    if (!rendered.ok) return rendered;
    args.push([operation.body.arg, rendered.text]);
  } else if (operation.body?.required) {
    return refuse(`${call} requires a body, and this request has none.`);
  }

  const controller =
    operation.controller.charAt(0).toLowerCase() +
    operation.controller.slice(1);
  const named = [...imports, "ApiError", operation.controller].sort();
  // An object-style method takes its object even when every member is
  // optional and none is sent (`searchBalances({})`), so it is never omitted.
  const argument = operation.positional
    ? operation.positional
        .map((name) => args.find(([arg]) => arg === name)?.[1] ?? "undefined")
        .join(", ")
        .replace(/(, undefined)+$/, "")
    : args.length === 0
      ? "{}"
      : `{\n${args.map(([arg, text]) => `      ${propertyKey(arg)}: ${text},`).join("\n")}\n    }`;
  // The call sits beside the client setup in lib/, so it imports it by the
  // extensionless relative path Next.js and every bundler resolve.
  const clientModule = `./${SDK_CLIENT_FILE.replace(/^lib\//, "").replace(/\.ts$/, "")}`;
  const code = `import {
${named.map((n) => `  ${n},`).join("\n")}
} from "${SDK_PACKAGE}";
import { ${SDK_CLIENT_EXPORT} } from "${clientModule}";

const ${controller} = new ${operation.controller}(${SDK_CLIENT_EXPORT});

/** ${method} ${pathname} */
export async function ${operation.method}() {
  try {
    const { result } = await ${controller}.${operation.method}(${argument});
    return result;
  } catch (error) {
    if (error instanceof ApiError) {
      // PayPal answered with an error status. error.result is its error body:
      // name, message, details and the debug_id PayPal support asks for.
      throw new Error(\`PayPal answered \${error.statusCode}\`, { cause: error });
    }
    throw error;
  }
}`;

  return {
    ok: true,
    code,
    file: `lib/${kebab(operation.method)}.ts`,
    call,
  };
}
