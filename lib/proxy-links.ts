/**
 * HATEOAS links on the recording proxy's base (#1133).
 *
 * Every target mints its links on its own address: the emulator on
 * `getMockPublicUrl()` (`…/api/mock`), PayPal's sandbox on
 * `https://api.sandbox.paypal.com`. A client that follows them, as PayPal's
 * docs recommend and as SDK helpers do, would then leave the proxy after its
 * first call, and every follow-up (`self`, `update`, `capture`, `refund`, `up`)
 * would be answered but never recorded. The proxy therefore answers with those
 * links moved onto its own base, so following a link is recorded exactly as
 * building the URL by hand is.
 *
 * Only API links move: an href whose path after the base starts with a version
 * segment, any `/v<number>/` (`/v1/`, `/v2/`, and the vault's `/v3/`). The
 * buyer's links stay where they are. Sandbox's
 * `approve` and `payer-action` point at www.sandbox.paypal.com, which is a
 * page, not an API; the emulator's point at its own `/approve` page, which
 * redirects a browser, and the proxy refuses to follow a redirect.
 *
 * Pure and free of "server-only" on purpose: lib/emulator/contract-compare.ts
 * reads PROXY_PATH to normalise links recorded through the proxy.
 */

/** The path PayPal Emulator's recording proxy answers on, under PayPal Emulator's own origin. */
export const PROXY_PATH = "/api/paypal";

/**
 * The origins PayPal's sandbox mints its API links on. Measured 2026-10-29
 * for #1133: a call to `https://api-m.sandbox.paypal.com` answers with links
 * on `https://api.sandbox.paypal.com` (orders, captures, refunds alike), and
 * the `approve` link on `https://www.sandbox.paypal.com`. The `api-m` host is
 * listed too because it is the base PayPal Emulator calls, so a link minted
 * on it would leave the proxy the same way.
 */
export const SANDBOX_LINK_ORIGINS = [
  "https://api.sandbox.paypal.com",
  "https://api-m.sandbox.paypal.com",
] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `body` with every `"href"` that starts with one of `fromBases` and then a
 * version segment moved onto `toBase`. Everything else is left byte for
 * byte, so an answer with no such link comes back as the same string.
 *
 * Textual rather than parse-and-serialize: a JSON round trip would reformat
 * the whole answer and could change values it never meant to touch (a large
 * integer, the key order of a duplicated key), and the proxy's promise is
 * that the bytes are the target's.
 */
export function rebaseLinks(
  body: string,
  fromBases: readonly string[],
  toBase: string,
): string {
  const bases = [
    ...new Set(
      fromBases.map((base) => base.replace(/\/+$/, "")).filter(Boolean),
    ),
  ]
    // Longest first, so a base that extends another is matched whole.
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  if (bases.length === 0) return body;
  const target = toBase.replace(/\/+$/, "");
  const pattern = new RegExp(
    `("href"\\s*:\\s*")(?:${bases.join("|")})(?=/v\\d+/)`,
    "g",
  );
  return body.replace(pattern, (_match, opening: string) => opening + target);
}

/**
 * The bytes of a JSON answer with its links rebased, or the same bytes when
 * nothing moved or the body is not valid UTF-8 (then it is not JSON a client
 * could follow links in, and re-encoding it would corrupt it).
 */
export function rebaseLinkBytes(
  bytes: Uint8Array<ArrayBuffer>,
  fromBases: readonly string[],
  toBase: string,
): Uint8Array<ArrayBuffer> {
  let text: string;
  try {
    // ignoreBOM keeps a byte order mark in the text, so a rebased answer
    // is re-encoded with it rather than silently losing it.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return bytes;
  }
  const rebased = rebaseLinks(text, fromBases, toBase);
  return rebased === text ? bytes : new TextEncoder().encode(rebased);
}
