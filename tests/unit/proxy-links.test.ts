import { describe, expect, it } from "vitest";
import {
  rebaseLinkBytes,
  rebaseLinks,
  SANDBOX_LINK_ORIGINS,
} from "@/lib/proxy-links";

/**
 * The recording proxy's link rewrite (#1133): an API link a target minted on
 * its own address comes back on the proxy's base, and nothing else in the
 * answer moves.
 */

const EMULATOR = "http://localhost:2999/api/mock";
const PROXY = "http://localhost:2999/api/paypal";
const BASES = [EMULATOR, ...SANDBOX_LINK_ORIGINS];

function href(url: string): string {
  return JSON.stringify({ links: [{ href: url, rel: "self" }] });
}

describe("rebaseLinks", () => {
  it.each([
    [
      "an emulator order link",
      `${EMULATOR}/v2/checkout/orders/ORD-1`,
      `${PROXY}/v2/checkout/orders/ORD-1`,
    ],
    [
      "an emulator capture action",
      `${EMULATOR}/v2/checkout/orders/ORD-1/capture`,
      `${PROXY}/v2/checkout/orders/ORD-1/capture`,
    ],
    [
      "a sandbox link, on the host sandbox answers with",
      "https://api.sandbox.paypal.com/v2/payments/captures/CAP-1/refund",
      `${PROXY}/v2/payments/captures/CAP-1/refund`,
    ],
    [
      "a link on the api-m host PayPal Emulator calls",
      "https://api-m.sandbox.paypal.com/v1/billing/subscriptions/I-1",
      `${PROXY}/v1/billing/subscriptions/I-1`,
    ],
    [
      "a link with a query",
      `${EMULATOR}/v1/customer/disputes?page_size=10&next_page_token=2`,
      `${PROXY}/v1/customer/disputes?page_size=10&next_page_token=2`,
    ],
    [
      "an emulator vault link, on its /v3/ version",
      `${EMULATOR}/v3/vault/setup-tokens/SETUP-1`,
      `${PROXY}/v3/vault/setup-tokens/SETUP-1`,
    ],
  ])("moves %s onto the proxy's base", (_label, from, to) => {
    expect(rebaseLinks(href(from), BASES, PROXY)).toBe(href(to));
  });

  it.each([
    ["the emulator's approve page", `${EMULATOR}/approve?token=ORD-1`],
    [
      "sandbox's checkout page",
      "https://www.sandbox.paypal.com/checkoutnow?token=ORD-1",
    ],
    [
      "a host that only starts like sandbox's",
      "https://api.sandbox.paypal.com.example.com/v2/checkout/orders/ORD-1",
    ],
    ["a bare base with no path", "https://api.sandbox.paypal.com"],
    ["a version-like path that is not one", `${EMULATOR}/v2x/orders`],
    [
      "PayPal's docs",
      "https://developer.paypal.com/docs/api/orders/v2/#error-ORDER_NOT_APPROVED",
    ],
  ])("leaves %s where the target put it", (_label, url) => {
    const body = href(url);
    expect(rebaseLinks(body, BASES, PROXY)).toBe(body);
  });

  it("moves only an href, never another field naming the same URL", () => {
    const body = JSON.stringify({
      note: `${EMULATOR}/v2/checkout/orders/ORD-1`,
      links: [{ href: `${EMULATOR}/v2/checkout/orders/ORD-1`, rel: "self" }],
    });
    expect(JSON.parse(rebaseLinks(body, BASES, PROXY))).toEqual({
      note: `${EMULATOR}/v2/checkout/orders/ORD-1`,
      links: [{ href: `${PROXY}/v2/checkout/orders/ORD-1`, rel: "self" }],
    });
  });

  it("moves every link, nested ones included, and keeps the rest byte for byte", () => {
    // Pretty-printed with a space after the colon, as a hand-written stand-in
    // or a different serializer would send it.
    const body = [
      "{",
      '  "id": "ORD-1",',
      '  "amount": 12345678901234567890,',
      '  "links": [ { "href" : "https://api.sandbox.paypal.com/v2/checkout/orders/ORD-1", "rel": "self" } ],',
      '  "purchase_units": [ { "payments": { "captures": [ { "links": [ {"href":"https://api.sandbox.paypal.com/v2/payments/captures/CAP-1","rel":"self"} ] } ] } } ]',
      "}",
    ].join("\n");
    expect(rebaseLinks(body, BASES, PROXY)).toBe(
      body
        .replace(
          "https://api.sandbox.paypal.com/v2/checkout/orders/ORD-1",
          `${PROXY}/v2/checkout/orders/ORD-1`,
        )
        .replace(
          "https://api.sandbox.paypal.com/v2/payments/captures/CAP-1",
          `${PROXY}/v2/payments/captures/CAP-1`,
        ),
    );
  });

  it("matches the longest base when one extends another", () => {
    const body = href(`${EMULATOR}/v2/checkout/orders/ORD-1`);
    expect(
      rebaseLinks(body, ["http://localhost:2999/api", EMULATOR], PROXY),
    ).toBe(href(`${PROXY}/v2/checkout/orders/ORD-1`));
  });

  it("ignores trailing slashes on either base, and empty bases", () => {
    const body = href(`${EMULATOR}/v2/checkout/orders/ORD-1`);
    expect(rebaseLinks(body, ["", `${EMULATOR}/`], `${PROXY}/`)).toBe(
      href(`${PROXY}/v2/checkout/orders/ORD-1`),
    );
    expect(rebaseLinks(body, [], PROXY)).toBe(body);
    expect(rebaseLinks("", BASES, PROXY)).toBe("");
  });

  it("writes the proxy's base literally, whatever characters it holds", () => {
    // String.replace reads `$&` in a replacement string as "the match".
    const odd = "http://localhost:2999/api/pay$&pal";
    expect(
      rebaseLinks(href(`${EMULATOR}/v2/checkout/orders/ORD-1`), BASES, odd),
    ).toBe(href(`${odd}/v2/checkout/orders/ORD-1`));
  });
});

describe("rebaseLinkBytes", () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  it("answers new bytes when a link moved", () => {
    const bytes = encode(href(`${EMULATOR}/v2/checkout/orders/ORD-1`));
    expect(new TextDecoder().decode(rebaseLinkBytes(bytes, BASES, PROXY))).toBe(
      href(`${PROXY}/v2/checkout/orders/ORD-1`),
    );
  });

  it("answers the same bytes when nothing moved", () => {
    const bytes = encode(href(`${EMULATOR}/approve?token=ORD-1`));
    expect(rebaseLinkBytes(bytes, BASES, PROXY)).toBe(bytes);
  });

  it("answers the same bytes for a body that is not UTF-8", () => {
    const bytes = new Uint8Array([
      ...encode(`{"href":"${EMULATOR}/v2/checkout/orders/ORD-1","x":"`),
      0xff,
      ...encode('"}'),
    ]);
    expect(rebaseLinkBytes(bytes, BASES, PROXY)).toBe(bytes);
  });

  it("keeps a byte order mark on a body it rewrote", () => {
    const bytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...encode(href(`${EMULATOR}/v2/checkout/orders/ORD-1`)),
    ]);
    const out = rebaseLinkBytes(bytes, BASES, PROXY);
    expect([...out.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(out)).toBe(
      href(`${PROXY}/v2/checkout/orders/ORD-1`),
    );
  });
});
