/**
 * The edit-and-resend contract shared by the Requests page's replay editor
 * and the Server Action behind it (app/actions/requests.ts).
 *
 * Copy-as-curl already reproduces a recorded call; the next thing a developer
 * wants is to change one header or one field and see what PayPal says. The
 * editor is a textarea of `name: value` lines, so the parse has to live
 * somewhere both sides can reach — and be unit-testable without a request
 * context. Client-safe and dependency-free.
 */

import { MASK } from "@/lib/redact";
import { TOKEN_TERMINATE_PATH } from "@/lib/token-exchange";

/** The methods the proxy exposes (app/api/paypal/[...path]/route.ts). */
export const REPLAY_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
] as const;

export type ReplayMethod = (typeof REPLAY_METHODS)[number];

/**
 * The OAuth exchange is the one recorded request that cannot be replayed from
 * the log: its credential is a Basic pair, and PayPal Emulator never stored it. A
 * bearer-authenticated call is different — PayPal Emulator mints those itself (the
 * emulator's own token endpoint offline, PayPal's with the developer's
 * credentials otherwise), so the redacted Authorization can be re-filled.
 *
 * Ending a token (TOKEN_TERMINATE_PATH) is refused for the same reason, and
 * one more: its only meaningful field, the token it ends, is masked in the
 * log (#1024).
 */
export const TOKEN_EXCHANGE_PATH = "/v1/oauth2/token";

/**
 * Headers the editor never offers and the replay never forwards.
 *
 *   authorization  a credential; the log holds `Bearer ••••••••` and the
 *                  action substitutes a freshly minted token.
 *   content-length fetch derives it from the body actually sent, so a stale
 *                  value from the recording could only ever disagree.
 *   host           the replay is addressed to PayPal Emulator's own loopback origin.
 */
export const REPLAY_STRIPPED_HEADERS = [
  "authorization",
  "content-length",
  "host",
] as const;

export function isReplayableMethod(method: string): method is ReplayMethod {
  return (REPLAY_METHODS as readonly string[]).includes(method.toUpperCase());
}

/** True for the recorded rows the replay editor refuses (see above). */
export function isTokenExchange(path: string): boolean {
  const bare = `/${path.replace(/^\//, "").split("?")[0]}`;
  return bare === TOKEN_EXCHANGE_PATH || bare === TOKEN_TERMINATE_PATH;
}

/**
 * The recorded headers as the editor shows them: credentials and the two
 * hop-by-hop values dropped, one `name: value` per line, so what the
 * developer edits is exactly what will be sent.
 */
export function formatHeaderLines(headers: Record<string, string>): string {
  return Object.entries(headers)
    .filter(
      ([name, value]) =>
        value &&
        !(REPLAY_STRIPPED_HEADERS as readonly string[]).includes(
          name.toLowerCase(),
        ),
    )
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

/**
 * Parse the editor's textarea back into headers. Blank lines and comments are
 * skipped, the value keeps its own colons (a URL value must survive), and a
 * line the developer left masked is dropped rather than sent: `••••••••` is
 * not a credential, and forwarding it would produce a 401 that looks like the
 * request's fault.
 */
export function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    if (!name || !value || value.includes(MASK)) continue;
    if ((REPLAY_STRIPPED_HEADERS as readonly string[]).includes(name)) continue;
    headers[name] = value;
  }
  return headers;
}

/**
 * The path a replay is sent to, normalised the way the recorded rows spell it
 * (leading slash, query preserved, no origin). Anything else — an absolute
 * URL, a traversal, a protocol-relative path — is refused rather than
 * repaired: the replay must reach PayPal Emulator's own proxy and nothing else.
 */
export function normaliseReplayPath(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  if (trimmed.startsWith("//")) return null;
  const path = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (path.includes("..")) return null;
  // The proxy's own prefix is not part of a recorded path; a developer who
  // pastes the full URL's path would otherwise replay /api/paypal/api/paypal.
  const withoutPrefix = path.startsWith("/api/paypal/")
    ? path.slice("/api/paypal".length)
    : path;
  return withoutPrefix;
}
