import "server-only";

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as rsaSign,
  verify as rsaVerify,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { dataDir } from "@/lib/env-flags";
import { getMockPublicUrl } from "@/lib/env";
import { writeSecretFileAtomic } from "@/lib/state-store";
import type { PayPalEmulatorMode } from "@/lib/mode-copy";

/**
 * The emulator's webhook signing certificate — the thing that makes PayPal's
 * OWN verification code work against a local delivery.
 *
 * PayPal documents two ways to authenticate a delivery, and only one of them
 * needs no API call: fetch the certificate named by `PAYPAL-CERT-URL` and
 * check `PAYPAL-TRANSMISSION-SIG` (`SHA256withRSA`) over
 * `transmission_id|transmission_time|webhook_id|crc32(body)`. That is the
 * method PayPal recommends — "faster and avoid extra API dependency and
 * latency" — and the one its official Node listener sample implements.
 * PayPal Emulator's offline HMAC can never satisfy that sample, which made an emulator
 * delivery the one delivery a by-the-docs handler could not verify.
 *
 * So the emulator signs the way PayPal signs, with a real RSA key:
 *
 *   • the keypair is generated ONCE per install, into the data dir next to
 *     the SQLite files, and never leaves it (`.paypal-emulator/` is gitignored and the
 *     bundle is written 0600). It is not a secret worth defending — it signs
 *     fake events on one developer's machine — but it must be STABLE: a cert
 *     a handler cached this morning has to verify this afternoon's delivery.
 *   • the public half is wrapped in a self-signed X.509 certificate served,
 *     unauthenticated, at `GET /v1/notifications/certs/{id}`. PayPal's cert
 *     URL is a credential-free CDN path too, and a handler fetching it
 *     mid-verification has no bearer token to offer.
 *   • the certificate id is derived from the certificate's own fingerprint,
 *     so a data dir that lost its key mints a new id and a stale cached
 *     certificate can never be mistaken for the current one.
 *
 * https://developer.paypal.com/api/rest/webhooks/rest/#link-selfverificationmethod
 */

/**
 * The webhook id the emulator signs a delivery as when no endpoint of its own
 * is registered for it (`POST /v1/notifications/webhooks`).
 *
 * PayPal's signed string covers the webhook id, and a listener reads that id
 * from its OWN configuration rather than from the delivery — so offline needs
 * one documented value to put in `WEBHOOK_ID`. A delivery to a registered
 * endpoint is signed as that endpoint instead, exactly like production.
 */
export const EMULATOR_WEBHOOK_ID = "WH-MOCK-EP-EMULATOR";

/**
 * The `PAYPAL_WEBHOOK_ID` a developer's handler verifies with, or null when
 * PayPal Emulator cannot know it (#1244, #1337 review):
 *
 *   • on the emulator target, the id the emulator signs as, always. Every
 *     emulator-fired delivery is signed as `webhookIdFor(forwardUrl)`
 *     (lib/emulator/events.ts): that id unless an endpoint was registered
 *     at the forward target. A tunnel registration can outlive a switch to
 *     the emulator (lib/tunnel.ts, withTunnelWebhookHandover), and its id
 *     signs nothing the emulator sends.
 *   • on PayPal's sandbox, the tunnel's auto-registered endpoint while there
 *     is one, because that is what PayPal delivers to and signs as; with no
 *     tunnel, null: it is the id of whatever endpoint PayPal delivers to,
 *     which only the developer holds.
 *
 * The one rule Connect, the startup block and the wiring JSON all read, so
 * the three cannot disagree.
 */
export function handlerWebhookId(
  mode: PayPalEmulatorMode,
  tunnelWebhookId: string | null,
): string | null {
  return mode === "offline" ? EMULATOR_WEBHOOK_ID : tunnelWebhookId;
}

/** PayPal's path for a signing certificate, under the emulator's base. */
export const CERT_PATH = "v1/notifications/certs";

/** One file: the private key and its certificate, in that order. */
const BUNDLE_FILE = "webhook-signing.pem";

export interface SigningMaterial {
  /** Signs the transmission string. Never served, never logged. */
  privateKey: KeyObject;
  /** The self-signed certificate, PEM — exactly what the cert URL serves. */
  certPem: string;
  /** Fingerprint-derived id, shaped like PayPal's (`CERT-8hex-8hex-8hex`). */
  certId: string;
}

let cachedMaterial: SigningMaterial | null = null;
/** Derived from the served certificate, so verification reads what it serves. */
let cachedPublicKey: KeyObject | null = null;

/**
 * The emulator's signing material, generated on first use.
 *
 * Synchronous on purpose: it is read on the delivery path, from inside a
 * synchronous header builder, and it happens once per process. The same
 * choice lib/state-store.ts makes for state.json, for the same reason — an
 * await boundary here would buy nothing and split the write.
 */
export function signingMaterial(): SigningMaterial {
  if (cachedMaterial) return cachedMaterial;
  cachedMaterial = loadBundle() ?? generateBundle();
  return cachedMaterial;
}

/**
 * The `PAYPAL-CERT-URL` an emulator delivery carries: an absolute URL a
 * handler can fetch with no credentials, pointing at the emulator's own cert
 * route. `getMockPublicUrl()` is the base the developer's app reaches PayPal Emulator
 * on (localhost, or PAYPAL_EMULATOR_MOCK_URL) — not the loopback self-call address.
 */
export function certificateUrl(): string {
  return `${getMockPublicUrl()}/${CERT_PATH}/${signingMaterial().certId}`;
}

/** Sign `message` as PayPal does: RSASSA-PKCS1-v1_5 over SHA-256, base64. */
export function signWithCertificateKey(message: string): string {
  return rsaSign("sha256", Buffer.from(message, "utf8"), {
    key: signingMaterial().privateKey,
  }).toString("base64");
}

/**
 * Check a `SHA256withRSA` signature the way a handler does: through the
 * PUBLIC key of the certificate the cert URL serves, not the private half.
 * If these two ever disagreed, every handler in the world would be right and
 * PayPal Emulator's own verify endpoint would be wrong — so they read the same PEM.
 *
 * A malformed signature is an answer (false), not an exception: the input is
 * a header a caller controls.
 */
export function verifyWithCertificateKey(
  message: string,
  signatureBase64: string,
): boolean {
  try {
    cachedPublicKey ??= new X509Certificate(signingMaterial().certPem)
      .publicKey;
    return rsaVerify(
      "sha256",
      Buffer.from(message, "utf8"),
      cachedPublicKey,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    return false;
  }
}

/** Drop the cached material. Tests only — each one gets its own data dir. */
export function resetSigningMaterialCache(): void {
  cachedMaterial = null;
  cachedPublicKey = null;
}

// ─── Storage ─────────────────────────────────────────────────────────────────

/**
 * Read the stored bundle, or null when there is none — or it is unusable: a
 * truncated or hand-edited file re-generates rather than breaking every
 * delivery. Both halves live in ONE file so a torn write is impossible; a
 * private key paired with a previous keypair's certificate would verify
 * nothing while looking perfectly healthy.
 */
function loadBundle(): SigningMaterial | null {
  let bundle: string;
  try {
    bundle = readFileSync(join(dataDir(), BUNDLE_FILE), "utf8");
  } catch {
    return null;
  }
  const certPem = pemBlock(bundle, "CERTIFICATE");
  const keyPem = pemBlock(bundle, "PRIVATE KEY");
  if (!certPem || !keyPem) return null;
  try {
    return {
      privateKey: createPrivateKey(keyPem),
      certPem,
      certId: certificateIdFor(certPem),
    };
  } catch {
    return null;
  }
}

function generateBundle(): SigningMaterial {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const certPem = selfSignedCertificate(privateKey);
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  mkdirSync(dataDir(), { recursive: true });
  // Owner-only before it is reachable, through a tmp no other PayPal Emulator on this
  // data dir writes to: the same write state.json gets (#849).
  writeSecretFileAtomic(join(dataDir(), BUNDLE_FILE), `${keyPem}${certPem}`);

  return { privateKey, certPem, certId: certificateIdFor(certPem) };
}

/** The first PEM block of `label` in `text`, delimiters included. */
function pemBlock(text: string, label: string): string | null {
  const match = new RegExp(
    `-----BEGIN ${label}-----[\\s\\S]*?-----END ${label}-----`,
  ).exec(text);
  return match ? `${match[0]}\n` : null;
}

/**
 * PayPal's certificate ids look like `CERT-360caa42-fca2a594-1d93a270`. The
 * emulator's take the same shape from the certificate's SHA-256 fingerprint,
 * so the id changes if and only if the certificate does.
 */
function certificateIdFor(certPem: string): string {
  const der = Buffer.from(
    certPem
      .replace(/-----(BEGIN|END) CERTIFICATE-----/g, "")
      .replace(/\s+/g, ""),
    "base64",
  );
  const print = createHash("sha256").update(der).digest("hex");
  return `CERT-${print.slice(0, 8)}-${print.slice(8, 16)}-${print.slice(16, 24)}`;
}

// ─── A self-signed X.509 certificate, by hand ────────────────────────────────
//
// Node generates keys but not certificates, and PayPal's documented flow
// hands the verifier a CERTIFICATE — `crypto.createVerify(…).verify(certPem,
// sig)` takes one, and a handler may well parse it with `X509Certificate`.
// Rather than depend on an openssl binary being installed, or on a
// certificate library for one 150-line encoder, the emulator writes the DER
// itself: RFC 5280 §4.1, with Node's SPKI export as the SubjectPublicKeyInfo.

const DER_BOOLEAN = 0x01;
const DER_INTEGER = 0x02;
const DER_BIT_STRING = 0x03;
const DER_OCTET_STRING = 0x04;
const DER_NULL = 0x05;
const DER_OID = 0x06;
const DER_UTF8_STRING = 0x0c;
const DER_UTC_TIME = 0x17;
const DER_SEQUENCE = 0x30;
const DER_SET = 0x31;
/** `[0]` and `[3]`: EXPLICIT, constructed — X.509's tagged fields. */
const DER_TAG_VERSION = 0xa0;
const DER_TAG_EXTENSIONS = 0xa3;

/** One TLV: tag, DER's definite length (short form under 128), contents. */
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) {
    return Buffer.concat([Buffer.from([tag, body.length]), body]);
  }
  const length: number[] = [];
  for (let rest = body.length; rest > 0; rest = Math.floor(rest / 256)) {
    length.unshift(rest % 256);
  }
  return Buffer.concat([
    Buffer.from([tag, 0x80 | length.length, ...length]),
    body,
  ]);
}

/** A positive INTEGER. DER integers are signed, so a high top bit is padded. */
function derPositiveInteger(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  const body = value.subarray(start);
  return (body[0] ?? 0) & 0x80
    ? der(DER_INTEGER, Buffer.from([0]), body)
    : der(DER_INTEGER, body);
}

/** OBJECT IDENTIFIER from dotted decimal: first two arcs merged, then base-128. */
function derOid(dotted: string): Buffer {
  const arcs = dotted.split(".").map(Number);
  const bytes: number[] = [40 * arcs[0]! + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const septets: number[] = [arc % 128];
    for (
      let rest = Math.floor(arc / 128);
      rest > 0;
      rest = Math.floor(rest / 128)
    ) {
      septets.unshift((rest % 128) | 0x80);
    }
    bytes.push(...septets);
  }
  return der(DER_OID, Buffer.from(bytes));
}

/** UTCTime — `YYMMDDHHMMSSZ`, which X.509 uses through 2049. */
function derUtcTime(when: Date): Buffer {
  const iso = when.toISOString();
  const stamp =
    iso.slice(2, 4) +
    iso.slice(5, 7) +
    iso.slice(8, 10) +
    iso.slice(11, 13) +
    iso.slice(14, 16) +
    iso.slice(17, 19) +
    "Z";
  return der(DER_UTC_TIME, Buffer.from(stamp, "ascii"));
}

/**
 * `AlgorithmIdentifier` for sha256WithRSAEncryption, parameters NULL — the
 * `SHA256withRSA` of `PAYPAL-AUTH-ALGO`. Named once because it appears twice
 * in a certificate and the two MUST agree.
 */
function sha256WithRsaEncryption(): Buffer {
  return der(DER_SEQUENCE, derOid("1.2.840.113549.1.1.11"), der(DER_NULL));
}

/**
 * The certificate's issuer and subject. One function because they are the
 * same value here: the certificate signs itself.
 */
function distinguishedName(): Buffer {
  const attribute = (oid: string, value: string) =>
    der(
      DER_SET,
      der(
        DER_SEQUENCE,
        derOid(oid),
        der(DER_UTF8_STRING, Buffer.from(value, "utf8")),
      ),
    );
  return der(
    DER_SEQUENCE,
    attribute("2.5.4.10", "PayPal Emulator"),
    attribute("2.5.4.3", "PayPal Emulator Webhook Signing"),
  );
}

/** Ten years: long enough that a cached certificate never expires mid-project. */
const CERT_LIFETIME_MS = 10 * 365 * 24 * 60 * 60 * 1000;
/** Backdated a day, so a clock a few hours behind still accepts it. */
const CERT_BACKDATE_MS = 24 * 60 * 60 * 1000;

function selfSignedCertificate(privateKey: KeyObject): string {
  /** `Extension ::= SEQUENCE { extnID, critical DEFAULT FALSE, extnValue }` */
  const extension = (oid: string, value: Buffer) =>
    der(
      DER_SEQUENCE,
      derOid(oid),
      der(DER_BOOLEAN, Buffer.from([0xff])),
      der(DER_OCTET_STRING, value),
    );

  const now = Date.now();
  const tbsCertificate = der(
    DER_SEQUENCE,
    // v3 — the extensions below need it.
    der(DER_TAG_VERSION, der(DER_INTEGER, Buffer.from([2]))),
    derPositiveInteger(randomBytes(16)),
    sha256WithRsaEncryption(),
    distinguishedName(),
    der(
      DER_SEQUENCE,
      derUtcTime(new Date(now - CERT_BACKDATE_MS)),
      derUtcTime(new Date(now + CERT_LIFETIME_MS)),
    ),
    distinguishedName(),
    createPublicKey(privateKey).export({ type: "spki", format: "der" }),
    der(
      DER_TAG_EXTENSIONS,
      der(
        DER_SEQUENCE,
        // keyUsage: digitalSignature alone — this key signs deliveries and
        // nothing else. One bit set, so seven bits of the byte are unused.
        extension("2.5.29.15", der(DER_BIT_STRING, Buffer.from([0x07, 0x80]))),
        // basicConstraints: an end-entity certificate (cA defaults FALSE).
        extension("2.5.29.19", der(DER_SEQUENCE)),
      ),
    ),
  );

  const certificate = der(
    DER_SEQUENCE,
    tbsCertificate,
    sha256WithRsaEncryption(),
    // BIT STRING: no unused bits, so the leading count byte is zero.
    der(
      DER_BIT_STRING,
      Buffer.from([0]),
      rsaSign("sha256", tbsCertificate, { key: privateKey }),
    ),
  );

  const base64 = certificate.toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN CERTIFICATE-----\n${base64.endsWith("\n") ? base64 : `${base64}\n`}-----END CERTIFICATE-----\n`;
}
