/**
 * The emulator's webhook signing certificate (lib/emulator/cert.ts) — and the
 * acceptance criterion of #42: **PayPal's official Node verification snippet,
 * copied verbatim, returns `true` for an emulator delivery and `false` for a
 * tampered one.**
 *
 * That snippet is reproduced below character-for-character from
 * https://developer.paypal.com/api/rest/webhooks/rest/#link-selfverificationmethod
 * (the `verifySignature` function of the sample listener) — its quoting,
 * its `console.log`, its `buffer-crc32` dependency and all. The point is
 * that NOTHING about a by-the-docs handler has to change to verify a local
 * delivery, so nothing about it is adapted here either; only the two things
 * the sample takes from ITS environment are supplied: `WEBHOOK_ID` and
 * `downloadAndCache`. `crc32` is the real package rather than PayPal Emulator's own
 * implementation, so a bug shared between the two cannot make this pass.
 *
 * Everything else in this file defends the certificate itself: it parses as
 * X.509, it is self-consistent (the id is its fingerprint, the key that signs
 * is the key it carries), and it survives a restart — a handler that cached
 * the cert this morning must still verify this afternoon's delivery.
 */
import crypto from "crypto";
import crc32 from "buffer-crc32";
import fs, {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { at, key } from "../support/at";

import { tempDataDir } from "../support/temp-data-dir";
import type * as CertModule from "@/lib/emulator/cert";
import type * as EventsModule from "@/lib/emulator/events";
import type * as SignatureModule from "@/lib/emulator/signature";

const dir = tempDataDir("emulator-cert", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

let cert: typeof CertModule;
let signature: typeof SignatureModule;
let events: typeof EventsModule;

// Deferred: tempDataDir above points PAYPAL_EMULATOR_DATA_DIR at the throwaway
// directory before these modules first read it, so the keypair lands there
// and not in the repo. Belt and braces since #285: lib/emulator/cert asks
// for the data dir per use rather than capturing it at module load.
beforeAll(async () => {
  cert = await import("@/lib/emulator/cert");
  signature = await import("@/lib/emulator/signature");
  events = await import("@/lib/emulator/events");
});

/** The delivery under test: exact wire body, and the headers that went with it. */
function delivery(body: unknown = { id: "WH-MOCK-1", event_type: "X" }) {
  const rawBody = JSON.stringify(body);
  const time = "2026-09-04T09:15:00Z";
  const transmissionId = "WH-MOCK-cert-001";
  return {
    rawBody,
    headers: events.buildWebhookHeaders(transmissionId, time, rawBody),
  };
}

// ─── PayPal's own snippet, unmodified ────────────────────────────────────────

/**
 * The one thing the snippet reads from its environment. PayPal's sample takes
 * it from `process.env.WEBHOOK_ID`, "from when the listener URL was
 * subscribed"; offline that is the id the emulator signs as.
 */
let WEBHOOK_ID = "";

/**
 * The sample's certificate cache, reduced to its one relevant step: fetch what
 * `paypal-cert-url` points at. In a unit test there is no server to fetch
 * from, so it reads the same PEM the cert route serves —
 * e2e/webhook-verify.spec.ts proves the URL really serves these bytes.
 */
async function downloadAndCache(url: string): Promise<string> {
  expect(url).toBe(cert.certificateUrl());
  return cert.signingMaterial().certPem;
}

// prettier-ignore
async function verifySignature(event: string, headers: Record<string, string>) {
  const transmissionId = headers['paypal-transmission-id']
  const timeStamp = headers['paypal-transmission-time']
  const crc = parseInt("0x" + crc32(event).toString('hex')); // hex crc32 of raw event data, parsed to decimal form

  const message = `${transmissionId}|${timeStamp}|${WEBHOOK_ID}|${crc}`
  console.log(`Original signed message ${message}`);

  const certPem = await downloadAndCache(key(headers, 'paypal-cert-url'));

  // Create buffer from base64-encoded signature
  const signatureBuffer = Buffer.from(key(headers, 'paypal-transmission-sig'), 'base64');

  // Create a verification object
  const verifier = crypto.createVerify('SHA256');

  // Add the original message to the verifier
  verifier.update(message);

  return verifier.verify(certPem, signatureBuffer);
}

describe("PayPal's official Node verification snippet, unmodified", () => {
  beforeAll(() => {
    WEBHOOK_ID = cert.EMULATOR_WEBHOOK_ID;
  });

  it("returns true for an emulator delivery", async () => {
    const { rawBody, headers } = delivery();
    expect(headers["paypal-auth-algo"]).toBe("SHA256withRSA");
    await expect(verifySignature(rawBody, headers)).resolves.toBe(true);
  });

  it("returns false for a tampered body", async () => {
    const { rawBody, headers } = delivery();
    const tampered = rawBody.replace('"X"', '"Y"');
    expect(tampered).not.toBe(rawBody);
    await expect(verifySignature(tampered, headers)).resolves.toBe(false);
  });

  it("returns false for a tampered transmission time", async () => {
    const { rawBody, headers } = delivery();
    await expect(
      verifySignature(rawBody, {
        ...headers,
        "paypal-transmission-time": "2026-09-04T09:15:01Z",
      }),
    ).resolves.toBe(false);
  });

  it("returns false for a tampered transmission id", async () => {
    const { rawBody, headers } = delivery();
    await expect(
      verifySignature(rawBody, {
        ...headers,
        "paypal-transmission-id": "WH-MOCK-cert-002",
      }),
    ).resolves.toBe(false);
  });

  it("returns false for another endpoint's webhook id", async () => {
    // The signed string covers the webhook id, so a delivery meant for one
    // endpoint cannot be replayed at another.
    const { rawBody, headers } = delivery();
    WEBHOOK_ID = "WH-MOCK-EP-SOMEONEELSE";
    try {
      await expect(verifySignature(rawBody, headers)).resolves.toBe(false);
    } finally {
      WEBHOOK_ID = cert.EMULATOR_WEBHOOK_ID;
    }
  });

  it("returns false for a forged signature of the right shape", async () => {
    const { rawBody, headers } = delivery();
    const forged = Buffer.alloc(256, 7).toString("base64");
    await expect(
      verifySignature(rawBody, {
        ...headers,
        "paypal-transmission-sig": forged,
      }),
    ).resolves.toBe(false);
  });
});

// ─── PayPal Emulator's own crc32, against the published check values ─────────────────

describe("crc32", () => {
  it("matches the standard CRC-32 check values", () => {
    // CRC-32/ISO-HDLC's documented check value, and the empty input, from the
    // catalogue of parametrised CRC algorithms — an implementation that
    // disagrees with these disagrees with buffer-crc32 and with PayPal.
    expect(signature.crc32("")).toBe(0);
    expect(signature.crc32("123456789")).toBe(0xcbf43926);
    expect(signature.crc32("The quick brown fox jumps over the lazy dog")).toBe(
      0x414fa339,
    );
  });

  it("agrees with buffer-crc32 on a real delivery body, unsigned", () => {
    const { rawBody } = delivery();
    expect(signature.crc32(rawBody)).toBe(crc32.unsigned(rawBody));
    // The signed string carries the DECIMAL, unsigned form: PayPal's snippet
    // parses the hex digest, which is never negative.
    expect(signature.crc32(rawBody)).toBeGreaterThanOrEqual(0);
  });

  it("covers multi-byte characters as their UTF-8 bytes", () => {
    const body = JSON.stringify({ note: "café ☕" });
    expect(signature.crc32(body)).toBe(
      crc32.unsigned(Buffer.from(body, "utf8")),
    );
  });
});

// ─── The certificate ────────────────────────────────────────────────────────

describe("the signing certificate", () => {
  it("parses as X.509 and carries the key that signs deliveries", () => {
    const { certPem, privateKey } = cert.signingMaterial();
    const parsed = new crypto.X509Certificate(certPem);

    expect(parsed.subject).toContain(
      "PayPal Emulator Emulator Webhook Signing",
    );
    // Self-signed: it is its own issuer, and its own key verifies it.
    expect(parsed.issuer).toBe(parsed.subject);
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(parsed.checkPrivateKey(privateKey)).toBe(true);
    // Valid now, and for long enough that a cached copy does not expire
    // mid-project.
    expect(new Date(parsed.validFrom).getTime()).toBeLessThan(Date.now());
    expect(new Date(parsed.validTo).getTime()).toBeGreaterThan(
      Date.now() + 365 * 86_400_000,
    );
    expect(parsed.publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
  });

  it("is named by its own fingerprint, and served at that id", () => {
    const { certId, certPem } = cert.signingMaterial();
    const der = Buffer.from(
      certPem
        .replace(/-----(BEGIN|END) CERTIFICATE-----/g, "")
        .replace(/\s+/g, ""),
      "base64",
    );
    const print = crypto.createHash("sha256").update(der).digest("hex");
    expect(certId).toBe(
      `CERT-${print.slice(0, 8)}-${print.slice(8, 16)}-${print.slice(16, 24)}`,
    );
    expect(
      cert.certificateUrl().endsWith(`/v1/notifications/certs/${certId}`),
    ).toBe(true);
  });

  it("keeps one keypair per install, written 0600 and not world-readable", () => {
    const bundle = join(dir, "webhook-signing.pem");
    expect(readFileSync(bundle, "utf8")).toContain(
      "-----BEGIN PRIVATE KEY-----",
    );
    expect(statSync(bundle).mode & 0o777).toBe(0o600);

    // A second process reading the same data dir gets the SAME material —
    // the cert a handler cached must keep verifying tomorrow's deliveries.
    const before = cert.signingMaterial();
    cert.resetSigningMaterialCache();
    const after = cert.signingMaterial();
    expect(after.certId).toBe(before.certId);
    expect(after.certPem).toBe(before.certPem);
  });

  it("re-generates when the stored bundle is unusable", () => {
    const bundle = join(dir, "webhook-signing.pem");
    const original = readFileSync(bundle, "utf8");
    const originalId = cert.signingMaterial().certId;
    try {
      writeFileSync(bundle, "-----BEGIN PRIVATE KEY-----\ntruncated\n");
      cert.resetSigningMaterialCache();
      const fresh = cert.signingMaterial();
      expect(fresh.certId).not.toBe(originalId);
      expect(
        new crypto.X509Certificate(fresh.certPem).verify(
          crypto.createPublicKey(fresh.privateKey),
        ),
      ).toBe(true);
    } finally {
      writeFileSync(bundle, original, { mode: 0o600 });
      cert.resetSigningMaterialCache();
    }
    expect(cert.signingMaterial().certId).toBe(originalId);
  });
});

// ─── Writing the bundle ─────────────────────────────────────────────────────
//
// #849. The bundle used to go through a FIXED `webhook-signing.pem.tmp` with
// only `mode: 0o600`, the pattern lib/state-store.ts's writeState was
// hardened away from (#171): `mode` applies only when open(2) creates the
// file, so a leftover tmp at 0644 was reused at 0644 and renamed into place,
// and two PayPal Emulator instances on one data dir wrote into the same tmp. These cases plant
// those conditions and check the outcome on disk.

describe("writing the signing bundle", () => {
  const BUNDLE = join(dir, "webhook-signing.pem");
  const LEFTOVER = `${BUNDLE}.tmp`;
  let original = "";

  /** Every `*.tmp` in the data dir: a write's own fragment, or a planted one. */
  function tmpFiles(): string[] {
    return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
  }

  /** Generate as a fresh install does: nothing stored, nothing cached. */
  function generateFresh(): CertModule.SigningMaterial {
    rmSync(BUNDLE, { recursive: true, force: true });
    cert.resetSigningMaterialCache();
    return cert.signingMaterial();
  }

  beforeAll(() => {
    cert.signingMaterial();
    original = readFileSync(BUNDLE, "utf8");
  });

  // Put back the install's own keypair, so the files later describe blocks
  // read are the ones every earlier test cached.
  afterEach(() => {
    for (const name of tmpFiles()) rmSync(join(dir, name), { force: true });
    rmSync(BUNDLE, { recursive: true, force: true });
    writeFileSync(BUNDLE, original, { mode: 0o600 });
    cert.resetSigningMaterialCache();
  });

  it("happy path: a fresh data dir gets a 0600 bundle and no tmp file remains", () => {
    const fresh = generateFresh();

    expect(statSync(BUNDLE).mode & 0o777).toBe(0o600);
    expect(tmpFiles()).toEqual([]);
    // What landed is what was returned: a restart reads the same keypair.
    cert.resetSigningMaterialCache();
    expect(cert.signingMaterial().certId).toBe(fresh.certId);
  });

  it("boundary: a leftover 0644 tmp from a crash is never reused, so the key never takes its mode", () => {
    // What a crash between write and rename leaves behind.
    writeFileSync(LEFTOVER, "leftover\n", { mode: 0o644 });
    expect(statSync(LEFTOVER).mode & 0o777).toBe(0o644);

    generateFresh();

    expect(statSync(BUNDLE).mode & 0o777).toBe(0o600);
    // The leftover was not opened at all: same bytes, same mode, no key. The
    // old write reused it, so the bundle it renamed into place was 0644.
    expect(readFileSync(LEFTOVER, "utf8")).toBe("leftover\n");
    expect(statSync(LEFTOVER).mode & 0o777).toBe(0o644);
    expect(tmpFiles()).toEqual(["webhook-signing.pem.tmp"]);
  });

  it("boundary: a write that fails after the tmp exists rethrows and leaves no tmp behind", () => {
    // A directory where the bundle goes: the tmp is written, then the rename
    // over it fails. The stored bundle reads as missing, so this generates.
    rmSync(BUNDLE, { force: true });
    mkdirSync(BUNDLE);
    cert.resetSigningMaterialCache();

    let thrown: unknown = null;
    try {
      cert.signingMaterial();
    } catch (err) {
      thrown = err;
    }

    // The rename is what failed, so the write before it had succeeded.
    expect(thrown).toMatchObject({ syscall: "rename" });
    // The tmp held the private key; it is gone rather than left to leak.
    expect(tmpFiles()).toEqual([]);
  });

  it("boundary: a tmp name another writer already holds is refused, and that writer's file is left alone", () => {
    // The collision "wx" guards against, staged by pinning the random half
    // of the tmp name and planting a file there first. Removing it in the
    // cleanup would fail the other writer's rename, so it must survive.
    const theirs = `${BUNDLE}.${process.pid}.0badc0de.tmp`;
    writeFileSync(theirs, "another writer's fragment\n", { mode: 0o600 });
    const spy = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValue("0badc0de-0000-4000-8000-000000000000");
    syncBuiltinESMExports();
    let thrown: unknown = null;
    try {
      generateFresh();
    } catch (err) {
      thrown = err;
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }

    expect(thrown).toMatchObject({ code: "EEXIST" });
    expect(readFileSync(theirs, "utf8")).toBe("another writer's fragment\n");
  });

  it("boundary: two generators racing on one data dir each write their own tmp, and the bundle that lands is valid", () => {
    // Two PayPal Emulator instances on one data dir, interleaved at the window that matters:
    // the second runs its whole generation after the first has written its
    // tmp and before it renames it. The spy records each tmp the rename is
    // handed, starts the second generator on the first one, then calls the
    // real renameSync. syncBuiltinESMExports rebinds the modules'
    // `renameSync` import to the spy, then back on restore.
    const realRenameSync = fs.renameSync;
    const tmpRenames: string[] = [];
    const racers: CertModule.SigningMaterial[] = [];
    const spy = vi
      .spyOn(fs, "renameSync")
      .mockImplementation((oldPath, newPath) => {
        const path = String(oldPath);
        if (path.startsWith(BUNDLE) && path.endsWith(".tmp")) {
          tmpRenames.push(path);
          if (tmpRenames.length === 1) racers.push(cert.signingMaterial());
        }
        realRenameSync(oldPath, newPath);
      });
    syncBuiltinESMExports();
    let first: CertModule.SigningMaterial;
    try {
      first = generateFresh();
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }

    // Two generations, two distinct fragments, neither left on disk. With
    // one shared name the second overwrote the first's tmp and renamed it
    // away, and the first's rename then failed.
    expect(tmpRenames).toHaveLength(2);
    expect(new Set(tmpRenames).size).toBe(2);
    expect(racers).toHaveLength(1);
    expect(at(racers, 0).certId).not.toBe(first.certId);
    expect(tmpFiles()).toEqual([]);

    // The last rename wins whole: the stored bundle is one generator's key
    // and that same generator's certificate, not a mix or a fragment.
    cert.resetSigningMaterialCache();
    const stored = cert.signingMaterial();
    expect(stored.certId).toBe(first.certId);
    const parsed = new crypto.X509Certificate(stored.certPem);
    expect(parsed.checkPrivateKey(stored.privateKey)).toBe(true);
    expect(statSync(BUNDLE).mode & 0o777).toBe(0o600);
  });
});

// ─── Which scheme a delivery wears ──────────────────────────────────────────

describe("isEmulatorCertUrl", () => {
  it("recognises the emulator's own cert route", () => {
    expect(signature.isEmulatorCertUrl(cert.certificateUrl())).toBe(true);
    expect(
      signature.isEmulatorCertUrl(
        "http://127.0.0.1:2999/api/mock/v1/notifications/certs/CERT-1-2-3",
      ),
    ).toBe(true);
  });

  it("never claims a real PayPal cert URL", () => {
    // Same path, different host: only PayPal's certificate can check that
    // delivery's signature, and treating it as local would be the one
    // dangerous mistake this predicate could make.
    expect(
      signature.isEmulatorCertUrl(
        "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
      ),
    ).toBe(false);
    expect(
      signature.isEmulatorCertUrl(
        "https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42",
      ),
    ).toBe(false);
    // A loopback URL that is not the cert route, and junk.
    expect(
      signature.isEmulatorCertUrl(
        "http://localhost:2999/api/mock/v1/oauth2/token",
      ),
    ).toBe(false);
    expect(signature.isEmulatorCertUrl("")).toBe(false);
    expect(signature.isEmulatorCertUrl("not-a-url")).toBe(false);
  });
});

describe("verifyCertDelivery", () => {
  it("verifies a delivery the emulator signed", () => {
    const { rawBody, headers } = delivery();
    expect(
      signature.verifyCertDelivery({
        transmissionId: headers["paypal-transmission-id"]!,
        transmissionTime: headers["paypal-transmission-time"]!,
        transmissionSig: headers["paypal-transmission-sig"]!,
        webhookId: headers["x-paypal-emulator-webhook-id"]!,
        rawBody,
      }),
    ).toBe(true);
  });

  it("refuses a delivery with any field missing", () => {
    const { rawBody, headers } = delivery();
    const complete = {
      transmissionId: headers["paypal-transmission-id"]!,
      transmissionTime: headers["paypal-transmission-time"]!,
      transmissionSig: headers["paypal-transmission-sig"]!,
      webhookId: headers["x-paypal-emulator-webhook-id"]!,
      rawBody,
    };
    for (const field of [
      "transmissionId",
      "transmissionTime",
      "transmissionSig",
      "webhookId",
    ] as const) {
      expect(signature.verifyCertDelivery({ ...complete, [field]: "" })).toBe(
        false,
      );
    }
  });

  it("refuses a signature that is not even base64 RSA", () => {
    const { rawBody, headers } = delivery();
    expect(
      signature.verifyCertDelivery({
        transmissionId: headers["paypal-transmission-id"]!,
        transmissionTime: headers["paypal-transmission-time"]!,
        transmissionSig: "not-a-signature",
        webhookId: headers["x-paypal-emulator-webhook-id"]!,
        rawBody,
      }),
    ).toBe(false);
  });
});

describe("buildWebhookHeaders", () => {
  it("carries PayPal's full header set, plus the webhook id PayPal Emulator signed as", () => {
    const { headers } = delivery();
    expect(headers["paypal-cert-url"]).toBe(cert.certificateUrl());
    expect(headers["paypal-auth-algo"]).toBe(signature.PAYPAL_AUTH_ALGO);
    expect(headers["x-paypal-emulator-webhook-id"]).toBe(
      cert.EMULATOR_WEBHOOK_ID,
    );
    expect(headers["x-paypal-emulator-mock"]).toBe("1");
    expect(headers["content-type"]).toBe("application/json");
  });

  it("signs as a registered endpoint when one is given", () => {
    const rawBody = JSON.stringify({ id: "WH-MOCK-2" });
    const time = "2026-09-04T09:20:00Z";
    const headers = events.buildWebhookHeaders(
      "WH-MOCK-cert-003",
      time,
      rawBody,
      "WH-MOCK-EP-ABCDEFGHIJ",
    );
    expect(headers["x-paypal-emulator-webhook-id"]).toBe(
      "WH-MOCK-EP-ABCDEFGHIJ",
    );
    expect(
      signature.verifyCertDelivery({
        transmissionId: "WH-MOCK-cert-003",
        transmissionTime: time,
        transmissionSig: headers["paypal-transmission-sig"]!,
        webhookId: "WH-MOCK-EP-ABCDEFGHIJ",
        rawBody,
      }),
    ).toBe(true);
    // …and not as the default id.
    expect(
      signature.verifyCertDelivery({
        transmissionId: "WH-MOCK-cert-003",
        transmissionTime: time,
        transmissionSig: headers["paypal-transmission-sig"]!,
        webhookId: cert.EMULATOR_WEBHOOK_ID,
        rawBody,
      }),
    ).toBe(false);
  });
});
