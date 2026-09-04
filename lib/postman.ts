/**
 * Recorded requests → a Postman Collection v2.1, for the API Requests page's
 * export button.
 *
 * HAR is the transcript you hand to support; a collection is the transcript
 * you can RE-RUN. So this export is deliberately not a second HAR: the
 * redacted `Authorization` becomes Postman's `{{PAYPAL_ACCESS_TOKEN}}`
 * variable (the same substitution Copy-as-curl makes with
 * `$PAYPAL_ACCESS_TOKEN`), the origin becomes `{{baseUrl}}`, and both are
 * declared as collection variables — so an imported request runs as soon as
 * the developer fills in their own token, and never before.
 *
 * Schema: https://schema.getpostman.com/json/collection/v2.1.0/collection.json
 *
 * Client-safe and dependency-free. Credentials go through the same gate as
 * the HAR export (lib/redact.ts) on the way out.
 */

import type { ApiLogEntry } from "@/lib/api-log-store";
import { maskHeaderValue, redactForStorage } from "@/lib/redact";

/** The collection schema Postman validates an import against. */
const POSTMAN_SCHEMA =
  "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

/** The collection variable an imported request reads its bearer token from. */
export const TOKEN_VARIABLE = "PAYPAL_ACCESS_TOKEN";

export interface PostmanHeader {
  key: string;
  value: string;
}

export interface PostmanItem {
  name: string;
  request: {
    method: string;
    header: PostmanHeader[];
    url: {
      raw: string;
      host: string[];
      path: string[];
      query?: Array<{ key: string; value: string }>;
    };
    body?: {
      mode: "raw";
      raw: string;
      options: { raw: { language: "json" | "text" } };
    };
    description?: string;
  };
  response: never[];
}

export interface PostmanCollection {
  info: {
    name: string;
    description: string;
    schema: string;
  };
  item: PostmanItem[];
  variable: Array<{ key: string; value: string; type: "string" }>;
}

export interface PostmanOptions {
  /** Origin the recorded paths hang off, e.g. `http://localhost:2999`. */
  origin: string;
  /** Collection name, shown in Postman's sidebar. */
  name: string;
}

/**
 * A recorded Authorization value carries no secret (`Bearer ••••••••`), so an
 * imported request would 401 with it. Postman's substitution is the
 * variable — the collection stays runnable AND stays free of credentials.
 */
function postmanHeader(name: string, value: string): PostmanHeader {
  if (name.toLowerCase() === "authorization") {
    const scheme = value.trim().split(/\s+/)[0] || "Bearer";
    return { key: name, value: `${scheme} {{${TOKEN_VARIABLE}}}` };
  }
  return { key: name, value: maskHeaderValue(name, value) };
}

/** One collection `item[]`; `buildPostmanCollection` below is the only caller. */
function buildPostmanItem(
  entry: ApiLogEntry,
  options: PostmanOptions,
): PostmanItem {
  const url = new URL(`${options.origin}/api/paypal${entry.path}`);
  const redacted = redactForStorage({
    path: entry.path,
    requestBody: entry.requestBody,
    responseBody: entry.responseBody,
  });
  const query = [...url.searchParams].map(([key, value]) => ({ key, value }));
  const path = url.pathname.split("/").filter(Boolean);
  const rawPath = `${url.pathname}${url.search}`;

  return {
    // What the row reads as on the page, so a developer recognises the
    // request they exported.
    name: `${entry.method.toUpperCase()} ${entry.path}`,
    request: {
      method: entry.method.toUpperCase(),
      header: Object.entries(entry.requestHeaders)
        .filter(([, value]) => value)
        .map(([name, value]) => postmanHeader(name, value)),
      url: {
        raw: `{{baseUrl}}${rawPath}`,
        host: ["{{baseUrl}}"],
        path,
        ...(query.length > 0 ? { query } : {}),
      },
      ...(redacted.requestBody
        ? {
            body: {
              mode: "raw" as const,
              raw: redacted.requestBody,
              options: {
                raw: {
                  language: redacted.requestBody.trimStart().startsWith("{")
                    ? ("json" as const)
                    : ("text" as const),
                },
              },
            },
          }
        : {}),
      description:
        `Recorded by PayPal Studio at ${entry.createdAt} — ` +
        `${entry.status === 0 ? "network error" : entry.status} in ${entry.durationMs}ms ` +
        `against the ${entry.target}` +
        (entry.debugId ? ` (debug_id ${entry.debugId})` : ""),
    },
    response: [],
  };
}

export function buildPostmanCollection(
  entries: ApiLogEntry[],
  options: PostmanOptions,
): PostmanCollection {
  return {
    info: {
      name: options.name,
      description:
        "Requests recorded by PayPal Studio's proxy. Credentials were never " +
        `stored, so every Authorization header reads {{${TOKEN_VARIABLE}}} — ` +
        "set that variable (and baseUrl, if Studio is not on its default " +
        "port) before running anything.",
      schema: POSTMAN_SCHEMA,
    },
    // Oldest first, like the HAR: the collection reads as the session.
    item: [...entries]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((entry) => buildPostmanItem(entry, options)),
    variable: [
      { key: "baseUrl", value: options.origin, type: "string" },
      // Empty on purpose: the export carries the mask, never a token.
      { key: TOKEN_VARIABLE, value: "", type: "string" },
    ],
  };
}
