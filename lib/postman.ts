/**
 * Recorded requests → a Postman Collection v2.1, for the API Requests page's
 * export button.
 *
 * HAR is the transcript you hand to support; a collection is the transcript
 * you can RE-RUN. So this export is deliberately not a second HAR: the
 * redacted `Authorization` becomes a Postman variable (the same substitution
 * Copy-as-curl makes in the shell), the origin becomes `{{baseUrl}}`, and
 * every variable is declared on the collection — so an imported request runs
 * as soon as the developer fills in their own credentials, and never before.
 * A bearer header reads `{{PAYPAL_ACCESS_TOKEN}}`; a Basic header (the token
 * exchange) becomes Postman's `basic` auth helper over `{{PAYPAL_CLIENT_ID}}`
 * and `{{PAYPAL_CLIENT_SECRET}}`, because a Basic credential is
 * base64(client_id:secret), never the access token (#705).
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

/**
 * The collection variables a Basic-authenticated request (the token exchange)
 * reads its client credentials from: the names the connect snippets and the
 * example app already read the pair from.
 */
export const CLIENT_ID_VARIABLE = "PAYPAL_CLIENT_ID";
export const CLIENT_SECRET_VARIABLE = "PAYPAL_CLIENT_SECRET";

export interface PostmanHeader {
  key: string;
  value: string;
}

/**
 * Postman's `basic` auth helper (collection v2.1 `auth`, attributes `username`
 * and `password`). Postman base64-encodes the pair into the Authorization
 * header itself, which a collection variable alone cannot do.
 */
export interface PostmanBasicAuth {
  type: "basic";
  basic: Array<{ key: "username" | "password"; value: string; type: "string" }>;
}

export interface PostmanItem {
  name: string;
  request: {
    method: string;
    header: PostmanHeader[];
    auth?: PostmanBasicAuth;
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
 * A Basic credential is base64(client_id ":" secret) (RFC 7617, section 2),
 * so the access token in its place is answered 401 by PayPal's token
 * endpoint. The helper builds the header from the two client-credential
 * variables instead, and the recorded header is dropped so the two cannot
 * disagree.
 */
const BASIC_AUTH: PostmanBasicAuth = {
  type: "basic",
  basic: [
    { key: "username", value: `{{${CLIENT_ID_VARIABLE}}}`, type: "string" },
    { key: "password", value: `{{${CLIENT_SECRET_VARIABLE}}}`, type: "string" },
  ],
};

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

  // A recorded Authorization value carries no secret (`Bearer ••••••••`), so
  // an imported request would 401 with it. Postman's substitution is a
  // variable instead: the collection stays runnable AND free of credentials.
  const header: PostmanHeader[] = [];
  let basicAuth = false;
  for (const [name, value] of Object.entries(entry.requestHeaders)) {
    if (!value) continue;
    if (name.toLowerCase() !== "authorization") {
      header.push({ key: name, value: maskHeaderValue(name, value) });
      continue;
    }
    const scheme = value.trim().split(/\s+/)[0] || "Bearer";
    // Auth schemes are case-insensitive (RFC 9110, section 11.1).
    if (scheme.toLowerCase() === "basic") basicAuth = true;
    else header.push({ key: name, value: `${scheme} {{${TOKEN_VARIABLE}}}` });
  }

  return {
    // What the row reads as on the page, so a developer recognises the
    // request they exported.
    name: `${entry.method.toUpperCase()} ${entry.path}`,
    request: {
      method: entry.method.toUpperCase(),
      header,
      ...(basicAuth ? { auth: BASIC_AUTH } : {}),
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
        `Recorded by PayPal Emulator at ${entry.createdAt}: ` +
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
        "Requests recorded by PayPal Emulator's proxy. Credentials were never " +
        `stored, so a bearer Authorization header reads {{${TOKEN_VARIABLE}}} ` +
        `and the token exchange's Basic auth reads {{${CLIENT_ID_VARIABLE}}} ` +
        `and {{${CLIENT_SECRET_VARIABLE}}}: set those variables (and baseUrl, ` +
        "if PayPal Emulator is not on its default port) before running anything.",
      schema: POSTMAN_SCHEMA,
    },
    // Oldest first, like the HAR: the collection reads as the session.
    item: [...entries]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((entry) => buildPostmanItem(entry, options)),
    variable: [
      { key: "baseUrl", value: options.origin, type: "string" },
      // Empty on purpose: the export carries the mask, never a credential.
      { key: TOKEN_VARIABLE, value: "", type: "string" },
      { key: CLIENT_ID_VARIABLE, value: "", type: "string" },
      { key: CLIENT_SECRET_VARIABLE, value: "", type: "string" },
    ],
  };
}
