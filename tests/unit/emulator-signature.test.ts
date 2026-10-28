/**
 * The offline signing schemes (lib/emulator/signature.ts) — the things that
 * make the emulator's verify-webhook-signature endpoint answer FAILURE, not
 * just SUCCESS.
 *
 * Every verifier here is a security gate, so every gate is exercised from
 * both sides: an untampered delivery verifies, and each single-field change —
 * one byte of the body, the transmission id, the timestamp, the signature, a
 * different key — makes it fail. `isPayPalEmulatorTransmissionId` decides whether the
 * HMAC scheme applies at all; a real PayPal id must never be judged by it.
 *
 * The certificate scheme's own end-to-end proof (PayPal's official Node
 * snippet, verbatim) lives in tests/unit/emulator-cert.test.ts; what is
 * pinned here is that the two schemes cannot be substituted for each other.
 */
import { describe, expect, it } from "vitest";
import { createHash, createHmac } from "node:crypto";

import { tempDataDir } from "../support/temp-data-dir";
import {
  crc32,
  isPayPalEmulatorTransmissionId,
  paypalSignedString,
  POLL_TRANSMISSION_PREFIX,
  signCertDelivery,
  signWebhookDelivery,
  PAYPAL_EMULATOR_SIGNING_KEY,
  verifyCertDelivery,
  verifyRawDelivery,
  verifyWebhookDelivery,
} from "@/lib/emulator/signature";
import { MOCK_DELIVERY_ID_PREFIX } from "@/lib/webhook-store";
import { MOCK_EVENT_ID_PREFIX } from "@/lib/sample-ids";

// The certificate scheme signs with a per-install key; keep it in a throwaway
// data dir rather than the developer's own (lib/emulator/cert.ts).
tempDataDir("emulator-signature", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

const event = {
  id: "WH-MOCK-EVT-1",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  resource: { id: "CAP-1", amount: { value: "10.00", currency_code: "USD" } },
};
const rawBody = JSON.stringify(event);
const transmissionId = `${MOCK_DELIVERY_ID_PREFIX}abc123`;
const transmissionTime = "2026-09-03T10:00:00Z";
const sig = signWebhookDelivery(transmissionId, transmissionTime, rawBody);

/** A body that differs from `rawBody` in exactly one byte. */
function flipOneByte(body: string): string {
  const i = body.indexOf("10.00");
  return `${body.slice(0, i)}90.00${body.slice(i + 5)}`;
}

describe("signWebhookDelivery", () => {
  it("is deterministic and matches the documented HMAC contract", () => {
    // sig = HMAC-SHA256(key, `${id}|${time}|${sha256hex(rawBody)}`) — pinned
    // here because handlers verifying offline may implement it themselves.
    const bodyHash = createHash("sha256").update(rawBody).digest("hex");
    const expected = createHmac("sha256", PAYPAL_EMULATOR_SIGNING_KEY)
      .update(`${transmissionId}|${transmissionTime}|${bodyHash}`)
      .digest("hex");
    expect(sig).toBe(expected);
    expect(signWebhookDelivery(transmissionId, transmissionTime, rawBody)).toBe(
      sig,
    );
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when any of the three inputs changes", () => {
    expect(
      signWebhookDelivery(`${transmissionId}x`, transmissionTime, rawBody),
    ).not.toBe(sig);
    expect(
      signWebhookDelivery(transmissionId, "2026-09-03T10:00:01Z", rawBody),
    ).not.toBe(sig);
    expect(
      signWebhookDelivery(
        transmissionId,
        transmissionTime,
        flipOneByte(rawBody),
      ),
    ).not.toBe(sig);
  });
});

describe("verifyRawDelivery — exact received bytes", () => {
  it("verifies an untampered delivery", () => {
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        rawBody,
      }),
    ).toBe(true);
  });

  it("fails when one byte of the body was changed", () => {
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        rawBody: flipOneByte(rawBody),
      }),
    ).toBe(false);
  });

  it("fails when the body is semantically equal but not byte-identical", () => {
    // Same JSON, pretty-printed: the signature covers bytes, not meaning.
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        rawBody: JSON.stringify(event, null, 2),
      }),
    ).toBe(false);
  });

  it("fails when the signature was made with a different key", () => {
    const foreign = createHmac("sha256", "not-the-paypal-emulator-key")
      .update(`${transmissionId}|${transmissionTime}|${rawBody}`)
      .digest("hex");
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: foreign,
        rawBody,
      }),
    ).toBe(false);
  });

  it("fails when the transmission id is not the one that was signed", () => {
    expect(
      verifyRawDelivery({
        transmissionId: `${MOCK_DELIVERY_ID_PREFIX}other`,
        transmissionTime,
        transmissionSig: sig,
        rawBody,
      }),
    ).toBe(false);
  });

  it("fails when the transmission time is not the one that was signed", () => {
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime: "2026-09-03T10:00:01Z",
        transmissionSig: sig,
        rawBody,
      }),
    ).toBe(false);
  });

  it("fails on a signature of the wrong length or one flipped hex digit", () => {
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig.slice(0, -1),
        rawBody,
      }),
    ).toBe(false);
    const flipped = (sig[0] === "0" ? "1" : "0") + sig.slice(1);
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: flipped,
        rawBody,
      }),
    ).toBe(false);
  });

  it("fails closed when any signature header is missing", () => {
    const full = { transmissionId, transmissionTime, transmissionSig: sig };
    expect(verifyRawDelivery({ ...full, transmissionId: "", rawBody })).toBe(
      false,
    );
    expect(verifyRawDelivery({ ...full, transmissionTime: "", rawBody })).toBe(
      false,
    );
    expect(verifyRawDelivery({ ...full, transmissionSig: "", rawBody })).toBe(
      false,
    );
  });
});

describe("verifyWebhookDelivery — re-serialised parsed body", () => {
  it("verifies the parsed body of an untampered compact delivery", () => {
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        webhookEvent: JSON.parse(rawBody),
      }),
    ).toBe(true);
  });

  it("fails when a field of the parsed body was modified", () => {
    const tampered = JSON.parse(rawBody) as typeof event;
    tampered.resource.amount.value = "90.00";
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        webhookEvent: tampered,
      }),
    ).toBe(false);
  });

  it("fails when the id, time or signature does not match", () => {
    const webhookEvent = JSON.parse(rawBody) as unknown;
    expect(
      verifyWebhookDelivery({
        transmissionId: `${transmissionId}x`,
        transmissionTime,
        transmissionSig: sig,
        webhookEvent,
      }),
    ).toBe(false);
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime: "2020-01-01T00:00:00Z",
        transmissionSig: sig,
        webhookEvent,
      }),
    ).toBe(false);
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: signWebhookDelivery(
          "WH-MOCK-z",
          transmissionTime,
          rawBody,
        ),
        webhookEvent,
      }),
    ).toBe(false);
  });

  it("fails closed when a header or the body is missing", () => {
    const webhookEvent = JSON.parse(rawBody) as unknown;
    expect(
      verifyWebhookDelivery({
        transmissionId: "",
        transmissionTime,
        transmissionSig: sig,
        webhookEvent,
      }),
    ).toBe(false);
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime: "",
        transmissionSig: sig,
        webhookEvent,
      }),
    ).toBe(false);
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: "",
        webhookEvent,
      }),
    ).toBe(false);
    expect(
      verifyWebhookDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        webhookEvent: undefined,
      }),
    ).toBe(false);
  });

  it("agrees with verifyRawDelivery for a compact body", () => {
    const raw = verifyRawDelivery({
      transmissionId,
      transmissionTime,
      transmissionSig: sig,
      rawBody,
    });
    const parsed = verifyWebhookDelivery({
      transmissionId,
      transmissionTime,
      transmissionSig: sig,
      webhookEvent: JSON.parse(rawBody),
    });
    expect(parsed).toBe(raw);
  });
});

describe("isPayPalEmulatorTransmissionId", () => {
  it("recognises every id family PayPal Emulator signs", () => {
    expect(isPayPalEmulatorTransmissionId(`${MOCK_DELIVERY_ID_PREFIX}1`)).toBe(
      true,
    );
    expect(isPayPalEmulatorTransmissionId(`${POLL_TRANSMISSION_PREFIX}1`)).toBe(
      true,
    );
    expect(isPayPalEmulatorTransmissionId(`${MOCK_EVENT_ID_PREFIX}001`)).toBe(
      true,
    );
  });

  it("does not claim a real PayPal transmission id", () => {
    // PayPal ids are UUIDs — a replayed real delivery must not be judged by
    // the offline scheme, whose key is public.
    expect(
      isPayPalEmulatorTransmissionId("3a1b2c3d-4e5f-11ee-8c99-0242ac120002"),
    ).toBe(false);
    expect(isPayPalEmulatorTransmissionId("")).toBe(false);
  });

  it("matches on prefix only — a PayPal Emulator prefix elsewhere in the id is not enough", () => {
    expect(isPayPalEmulatorTransmissionId(`x${MOCK_DELIVERY_ID_PREFIX}1`)).toBe(
      false,
    );
    expect(
      isPayPalEmulatorTransmissionId(
        MOCK_DELIVERY_ID_PREFIX.toLowerCase() + "1",
      ),
    ).toBe(false);
  });
});

describe("the two schemes are not interchangeable", () => {
  const webhookId = "WH-MOCK-EP-EMULATOR";

  it("pins PayPal's signed string, field order and separators included", () => {
    // `transmission_id|transmission_time|webhook_id|crc32(body)`, the
    // certificate scheme's message. A handler may build this itself, so its
    // shape is a contract — the crc32 is the decimal, unsigned checksum of
    // the raw body.
    expect(
      paypalSignedString({
        transmissionId,
        transmissionTime,
        webhookId,
        rawBody,
      }),
    ).toBe(
      `${transmissionId}|${transmissionTime}|${webhookId}|${crc32(rawBody)}`,
    );
  });

  it("changes when the body changes by one byte", () => {
    const before = paypalSignedString({
      transmissionId,
      transmissionTime,
      webhookId,
      rawBody,
    });
    const after = paypalSignedString({
      transmissionId,
      transmissionTime,
      webhookId,
      rawBody: flipOneByte(rawBody),
    });
    expect(after).not.toBe(before);
  });

  it("never lets an HMAC stand in for a certificate signature", () => {
    // The HMAC is public — anyone can compute it — so it must not satisfy the
    // certificate scheme, which is the one a handler trusts a KEY for.
    expect(
      verifyCertDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: sig,
        webhookId,
        rawBody,
      }),
    ).toBe(false);
  });

  it("never lets a certificate signature stand in for an HMAC", () => {
    const certSig = signCertDelivery({
      transmissionId,
      transmissionTime,
      webhookId,
      rawBody,
    });
    expect(certSig).not.toBe(sig);
    expect(
      verifyRawDelivery({
        transmissionId,
        transmissionTime,
        transmissionSig: certSig,
        rawBody,
      }),
    ).toBe(false);
  });
});
