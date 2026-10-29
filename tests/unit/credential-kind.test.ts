/**
 * The credential/target mismatch hint (#1192): how a client id is classified
 * (lib/setup-credentials.ts), when the hint shows (lib/credential-hint.ts),
 * and the stored half (api_logs.credential_kind, the newest developer token
 * exchange, the dismissal) against a real store in a throwaway data dir.
 */
import { describe, expect, it, vi } from "vitest";

import { tempDataDir } from "../support/temp-data-dir";
import {
  classifyClientId,
  EMULATOR_CLIENT_ID,
  isCredentialKind,
  MIN_CREDENTIAL_LENGTH,
  type CredentialKind,
} from "@/lib/setup-credentials";
import type { PayPalEmulatorMode } from "@/lib/mode-copy";
import type { PayPalEmulatorOrigin } from "@/lib/proxy-headers";

// The dismiss action refuses a non-local caller (assertLocalRequest), which
// reads a Host from the request context: the dashboard's own loopback.
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "127.0.0.1:2999" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

tempDataDir("credential-kind", {
  environment: "offline",
  credentials: false,
  noForwardUrl: true,
});

// Deferred, not static: the store modules read the data dir, and
// tempDataDir() has to have pointed PAYPAL_EMULATOR_DATA_DIR at this file's
// throwaway copy first (tests/support/temp-data-dir.ts).
const { addApiLog, getApiLogById, latestDeveloperTokenExchange } =
  await import("@/lib/api-log-store");
const { credentialHintFor, credentialHintForRender } =
  await import("@/lib/credential-hint");
const { dismissCredentialHintFor } =
  await import("@/app/actions/credential-hint");
const { getDb } = await import("@/lib/db");

/** A client id with a PayPal sandbox id's shape, built at run time. */
const PAYPAL_SHAPED_ID = `AZ${"q".repeat(78)}`;

describe("classifyClientId", () => {
  it.each<[string, string, CredentialKind]>([
    ["the emulator's id", EMULATOR_CLIENT_ID, "emulator-pair"],
    ["an 80-character id", PAYPAL_SHAPED_ID, "paypal-shaped"],
    [
      "boundary: the emulator's id padded with whitespace",
      `\t${EMULATOR_CLIENT_ID}\n`,
      "emulator-pair",
    ],
    [
      "boundary: exactly the minimum length",
      "a".repeat(MIN_CREDENTIAL_LENGTH),
      "paypal-shaped",
    ],
    [
      "boundary: one below the minimum length",
      "a".repeat(MIN_CREDENTIAL_LENGTH - 1),
      "other",
    ],
    ["boundary: an inner space", `${"a".repeat(30)} b`, "other"],
    ["boundary: empty", "", "other"],
    ["boundary: whitespace only", "   ", "other"],
    [
      "boundary: the emulator's id in another case",
      EMULATOR_CLIENT_ID.toUpperCase(),
      "paypal-shaped",
    ],
  ])("%s", (_, clientId, kind) => {
    expect(classifyClientId(clientId)).toBe(kind);
  });

  it("takes the client id alone, never a secret", () => {
    // The contract the issue names: no parameter a secret could be passed in.
    expect(classifyClientId.length).toBe(1);
  });

  it("is exactly as long as the minimum, which is why equality comes first", () => {
    expect(EMULATOR_CLIENT_ID).toHaveLength(MIN_CREDENTIAL_LENGTH);
  });
});

describe("isCredentialKind", () => {
  it.each(["emulator-pair", "paypal-shaped", "other"])("accepts %s", (kind) => {
    expect(isCredentialKind(kind)).toBe(true);
  });

  it.each([null, undefined, "", "PAYPAL-SHAPED", "constructor", 1])(
    "boundary: refuses %s",
    (value) => {
      expect(isCredentialKind(value)).toBe(false);
    },
  );
});

describe("credentialHintFor", () => {
  const exchange = (target: string, credentialKind: CredentialKind) => ({
    id: "req-1",
    target,
    credentialKind,
    createdAt: "2026-10-29T12:00:00.000Z",
  });

  it("names a PayPal sandbox id sent to the emulator, and the control to switch", () => {
    expect(
      credentialHintFor(exchange("emulator", "paypal-shaped"), "offline", ""),
    ).toEqual({
      exchangeId: "req-1",
      message:
        "Your app's last token request sent a PayPal sandbox client id to the local emulator. The emulator accepts any pair, so it worked, but nothing reached PayPal. To use PayPal's sandbox, switch the API target in the sidebar.",
    });
  });

  it("names the emulator's id sent to the sandbox", () => {
    expect(
      credentialHintFor(exchange("sandbox", "emulator-pair"), "sandbox", ""),
    ).toEqual({
      exchangeId: "req-1",
      message:
        "Your app's last token request sent the emulator's paypal-emulator-mock client id to PayPal's sandbox, which refuses it. Put your sandbox app's client id and secret in your app's .env and restart it.",
    });
  });

  it.each<[string, string, CredentialKind, PayPalEmulatorMode, string]>([
    [
      "the emulator's pair on the emulator",
      "emulator",
      "emulator-pair",
      "offline",
      "",
    ],
    ["a PayPal id on the sandbox", "sandbox", "paypal-shaped", "sandbox", ""],
    ["an `other` id on the emulator", "emulator", "other", "offline", ""],
    ["an `other` id on the sandbox", "sandbox", "other", "sandbox", ""],
    ["a cassette row", "cassette", "paypal-shaped", "offline", ""],
    [
      "a mismatch from before a switch to the sandbox",
      "emulator",
      "paypal-shaped",
      "sandbox",
      "",
    ],
    [
      "a mismatch from before a switch to the emulator",
      "sandbox",
      "emulator-pair",
      "offline",
      "",
    ],
    ["a dismissed exchange", "emulator", "paypal-shaped", "offline", "req-1"],
  ])("boundary: no hint for %s", (_, target, kind, mode, dismissed) => {
    expect(
      credentialHintFor(exchange(target, kind), mode, dismissed),
    ).toBeNull();
  });

  it("boundary: no hint without an exchange", () => {
    expect(credentialHintFor(null, "offline", "")).toBeNull();
  });
});

describe("the stored exchange and its dismissal", () => {
  let clock = 0;

  async function record(
    id: string,
    fields: {
      path?: string;
      credentialKind?: CredentialKind;
      origin?: PayPalEmulatorOrigin;
      target?: string;
    } = {},
  ): Promise<void> {
    clock += 1;
    await addApiLog({
      id,
      method: "POST",
      path: fields.path ?? "/v1/oauth2/token",
      status: 200,
      durationMs: 5,
      target: fields.target ?? "emulator",
      requestHeaders: { authorization: "Basic ••••••••" },
      requestBody: "grant_type=client_credentials",
      responseBody: "{}",
      resourceRefs: [],
      createdAt: new Date(Date.UTC(2026, 9, 29, 12, 0, clock)).toISOString(),
      ...(fields.credentialKind
        ? { credentialKind: fields.credentialKind }
        : {}),
      ...(fields.origin ? { origin: fields.origin } : {}),
    });
  }

  it("has no exchange and no hint on a fresh install", async () => {
    expect(await latestDeveloperTokenExchange()).toBeNull();
    expect(await credentialHintForRender()).toBeNull();
  });

  it("reads the column back, and leaves it off every other row", async () => {
    await record("req-stamped", { credentialKind: "paypal-shaped" });
    await record("req-plain", { path: "/v2/checkout/orders" });
    expect((await getApiLogById("req-stamped"))?.credentialKind).toBe(
      "paypal-shaped",
    );
    expect(await getApiLogById("req-plain")).not.toHaveProperty(
      "credentialKind",
    );
  });

  it("shows the hint for the newest developer exchange on this target", async () => {
    const hint = await credentialHintForRender();
    expect(hint?.exchangeId).toBe("req-stamped");
    expect(hint?.message).toMatch(
      /^Your app's last token request sent a PayPal sandbox client id/,
    );
  });

  it("boundary: an exchange PayPal Emulator sent itself is not the developer's", async () => {
    // A stamp never lands on such a row through the proxy; the reader draws
    // the same line anyway.
    await record("req-explorer", {
      credentialKind: "emulator-pair",
      origin: "explorer",
    });
    expect((await latestDeveloperTokenExchange())?.id).toBe("req-stamped");
  });

  it("boundary: a row recorded before the column reads as no exchange", async () => {
    const db = await getDb();
    await db.execute({
      sql: `INSERT INTO api_logs
              (id, method, path, status, duration_ms, target, request_headers,
               created_at)
            VALUES ('req-old-build', 'POST', '/v1/oauth2/token', 200, 5,
                    'emulator', '{}', '2026-10-29T13:00:00.000Z')`,
      args: [],
    });
    expect(await getApiLogById("req-old-build")).not.toHaveProperty(
      "credentialKind",
    );
    expect((await latestDeveloperTokenExchange())?.id).toBe("req-stamped");
  });

  it("boundary: a stored kind this build does not know reads as none", async () => {
    const db = await getDb();
    await db.execute({
      sql: `INSERT INTO api_logs
              (id, method, path, status, duration_ms, target, request_headers,
               created_at, credential_kind)
            VALUES ('req-future', 'POST', '/v1/oauth2/token', 200, 5,
                    'emulator', '{}', '2026-10-29T14:00:00.000Z', 'later-kind')`,
      args: [],
    });
    expect(await getApiLogById("req-future")).not.toHaveProperty(
      "credentialKind",
    );
    expect(await latestDeveloperTokenExchange()).toBeNull();
    await db.execute({
      sql: `DELETE FROM api_logs WHERE id = 'req-future'`,
      args: [],
    });
  });

  it("a newer matching exchange hides the hint", async () => {
    await record("req-matched", { credentialKind: "emulator-pair" });
    expect(await credentialHintForRender()).toBeNull();
  });

  it("Dismiss hides a mismatch until a newer one arrives", async () => {
    await record("req-again", { credentialKind: "paypal-shaped" });
    expect((await credentialHintForRender())?.exchangeId).toBe("req-again");

    expect(await dismissCredentialHintFor("req-again")).toEqual({
      success: true,
    });
    expect(await credentialHintForRender()).toBeNull();

    await record("req-later", { credentialKind: "paypal-shaped" });
    expect((await credentialHintForRender())?.exchangeId).toBe("req-later");
  });

  it.each([undefined, "", 7, "x".repeat(65)])(
    "boundary: Dismiss refuses %s as a row id and keeps the hint",
    async (id) => {
      const result = await dismissCredentialHintFor(id);
      expect(result.success).toBe(false);
      expect((await credentialHintForRender())?.exchangeId).toBe("req-later");
    },
  );
});
