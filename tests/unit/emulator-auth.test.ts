import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authenticationFailure,
  basicCredentials,
  bearerToken,
  insufficientPermissions,
  issueLoginTokens,
  issueToken,
  MAX_TOKENS,
  oauthError,
  restAuthFailure,
  revokeToken,
  tokenRecord,
  TOKEN_TTL_SECONDS,
} from "@/lib/emulator/auth";
import { emulatorAuthFailure } from "@/lib/emulator/handlers/router";

/**
 * The emulator's OAuth internals: a token is honoured only until it expires,
 * only if this emulator minted it, only as the KIND it was minted as, and the
 * store that remembers them is bounded — the properties the 401 and 403
 * gates rest on, none of which an e2e test can see from outside.
 */

const GRANT = {
  clientId: "auth-test-client",
  userId: "emulator-user-avery",
  scopes: ["openid"] as const,
};

describe("issueToken / tokenRecord", () => {
  it("mints a merchant token this emulator then recognises", () => {
    const { accessToken, expiresIn } = issueToken();
    expect(accessToken).toMatch(/OFFLINE-/);
    expect(expiresIn).toBe(TOKEN_TTL_SECONDS);
    expect(tokenRecord(accessToken)?.kind).toBe("merchant");
  });

  it("honours a caller-supplied lifetime", () => {
    const { expiresIn } = issueToken(60);
    expect(expiresIn).toBe(60);
  });

  it("rejects a token it never minted", () => {
    expect(tokenRecord("A21AA-NEVER-ISSUED")).toBeNull();
  });

  it("rejects a token past its expiry", () => {
    // A lifetime already in the past: expired the instant it was minted.
    const { accessToken } = issueToken(-1);
    expect(tokenRecord(accessToken)).toBeNull();
  });

  it("keeps the first token valid after 500 more are minted (issue #1334)", () => {
    // The server caches its token for nine hours while a suite mints a fresh
    // one per call; the cached one must still be honoured.
    const first = issueToken().accessToken;
    for (let i = 0; i < 500; i++) issueToken();
    expect(tokenRecord(first)).not.toBeNull();
  });
});

describe("the token store at its bound", () => {
  const start = new Date("2026-10-30T09:00:00Z").getTime();

  beforeEach(() => {
    delete (globalThis as { __paypalEmulatorEmulatorTokens?: unknown })
      .__paypalEmulatorEmulatorTokens;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Mint `count` tokens at the default nine-hour lifetime. */
  function mintLive(count: number): void {
    for (let i = 0; i < count; i++) issueToken();
  }

  it("one below the bound, minting the last free slot evicts nothing", () => {
    const first = issueToken().accessToken;
    mintLive(MAX_TOKENS - 2);
    const last = issueToken().accessToken;
    expect(tokenRecord(first)).not.toBeNull();
    expect(tokenRecord(last)).not.toBeNull();
  });

  it("full, an expired token is forgotten before the oldest live one", () => {
    const oldestLive = issueToken().accessToken;
    issueToken(60); // expires at start + 60s, before the next mint
    mintLive(MAX_TOKENS - 2);

    vi.setSystemTime(start + 61_000);
    const next = issueToken().accessToken;

    // The short-lived token's own rejection proves nothing here: it is past
    // its expiry either way. The witness is the oldest live token surviving
    // a mint into a full store, which the old oldest-first eviction dropped.
    expect(tokenRecord(oldestLive)).not.toBeNull();
    expect(tokenRecord(next)).not.toBeNull();
  });

  it("full of live tokens, the one closest to expiry is forgotten and answers invalid_token", () => {
    const oldestLive = issueToken().accessToken;
    const soonest = issueToken(3600).accessToken;
    mintLive(MAX_TOKENS - 2);

    const next = issueToken().accessToken;
    const gate = (token: string) =>
      emulatorAuthFailure(
        "v2/checkout/orders",
        new Headers({ authorization: `Bearer ${token}` }),
      );

    // Still inside its hour, yet gone: the bound's only cost, and the REST
    // gate answers it the way PayPal answers any token it does not know.
    expect(gate(soonest)).toEqual({
      status: 401,
      body: {
        error: "invalid_token",
        error_description: "The token passed in was not found in the system",
      },
    });
    expect(gate(oldestLive)).toBeNull();
    expect(gate(next)).toBeNull();
  });

  it("full, a login token minted into it takes the same bound and order", () => {
    const soonest = issueToken(3600).accessToken;
    mintLive(MAX_TOKENS - 1);

    const login = issueLoginTokens(GRANT, 28800).accessToken;

    expect(tokenRecord(soonest)).toBeNull();
    expect(tokenRecord(login)?.kind).toBe("login");
  });
});

describe("issueLoginTokens", () => {
  it("mints a login token bound to its grant, plus an unstored refresh token", () => {
    const minted = issueLoginTokens(GRANT, 28800);
    expect(minted.expiresIn).toBe(28800);
    expect(minted.accessToken).toMatch(/^A21AA-LOGIN-OFFLINE-/);
    expect(minted.refreshToken).toMatch(/^R23AA-LOGIN-OFFLINE-/);
    expect(minted.refreshToken).not.toBe(minted.accessToken);
    expect(tokenRecord(minted.accessToken)).toEqual({
      kind: "login",
      expiresAt: expect.any(Number),
      grant: GRANT,
    });
    // Shape only: the refresh grant is out of scope, so nothing honours it.
    expect(tokenRecord(minted.refreshToken)).toBeNull();
  });

  it("mints a different, unguessable pair every time (boundary: two in a row)", () => {
    const a = issueLoginTokens(GRANT, 60);
    const b = issueLoginTokens(GRANT, 60);
    expect(a.accessToken).not.toBe(b.accessToken);
    // 32 CSPRNG bytes as base64url: 43 characters after the prefix.
    expect(a.accessToken.replace("A21AA-LOGIN-OFFLINE-", "")).toHaveLength(43);
  });

  it("expires a login token like any other (boundary: lifetime already past)", () => {
    const { accessToken } = issueLoginTokens(GRANT, -1);
    expect(tokenRecord(accessToken)).toBeNull();
  });

  it("revokeToken makes a live token unknown", () => {
    const { accessToken } = issueLoginTokens(GRANT, 60);
    revokeToken(accessToken);
    expect(tokenRecord(accessToken)).toBeNull();
  });
});

describe("insufficientPermissions", () => {
  it("is PayPal's 403 NOT_AUTHORIZED envelope with PERMISSION_DENIED", () => {
    const { status, body } = insufficientPermissions();
    expect(status).toBe(403);
    expect(body).toMatchObject({
      name: "NOT_AUTHORIZED",
      details: [{ issue: "PERMISSION_DENIED" }],
      debug_id: expect.stringMatching(/^mock-/),
    });
  });
});

describe("bearerToken", () => {
  it("reads the value of an Authorization: Bearer header", () => {
    const headers = new Headers({ Authorization: "Bearer A21AA-TOKEN-123" });
    expect(bearerToken(headers)).toBe("A21AA-TOKEN-123");
  });

  it("is case-insensitive on the scheme", () => {
    const headers = new Headers({ authorization: "bearer lower-scheme" });
    expect(bearerToken(headers)).toBe("lower-scheme");
  });

  it("returns null for a non-bearer or absent header", () => {
    expect(bearerToken(new Headers({ Authorization: "Basic abc" }))).toBeNull();
    expect(bearerToken(new Headers())).toBeNull();
  });
});

describe("basicCredentials", () => {
  it("decodes a well-formed Basic header into id and secret", () => {
    const encoded = Buffer.from("client-id:the-secret").toString("base64");
    const headers = new Headers({ Authorization: `Basic ${encoded}` });
    expect(basicCredentials(headers)).toEqual({
      clientId: "client-id",
      secret: "the-secret",
    });
  });

  it("keeps a secret that itself contains a colon", () => {
    const encoded = Buffer.from("id:a:b:c").toString("base64");
    const headers = new Headers({ Authorization: `Basic ${encoded}` });
    expect(basicCredentials(headers)).toEqual({
      clientId: "id",
      secret: "a:b:c",
    });
  });

  it("rejects a header missing the colon separator", () => {
    const encoded = Buffer.from("no-separator").toString("base64");
    const headers = new Headers({ Authorization: `Basic ${encoded}` });
    expect(basicCredentials(headers)).toBeNull();
  });

  it("rejects a header with an empty half", () => {
    const noSecret = Buffer.from("id:").toString("base64");
    const noId = Buffer.from(":secret").toString("base64");
    expect(
      basicCredentials(new Headers({ Authorization: `Basic ${noSecret}` })),
    ).toBeNull();
    expect(
      basicCredentials(new Headers({ Authorization: `Basic ${noId}` })),
    ).toBeNull();
  });

  it("returns null for a non-basic or absent header", () => {
    expect(
      basicCredentials(new Headers({ Authorization: "Bearer xyz" })),
    ).toBeNull();
    expect(basicCredentials(new Headers())).toBeNull();
  });
});

describe("error envelopes", () => {
  it("authenticationFailure is PayPal's 401 shape — no debug id, bare link", () => {
    // Probed against sandbox with no Authorization header (issue #218 B.3):
    // the gateway answers before the REST layer, so there is no debug id to
    // correlate and the information link carries neither method nor encType.
    const { status, body } = authenticationFailure();
    expect(status).toBe(401);
    expect(body).toEqual({
      name: "AUTHENTICATION_FAILURE",
      message:
        "Authentication failed due to invalid authentication credentials or a missing Authorization header.",
      links: [
        {
          href: "https://developer.paypal.com/api/rest/responses/#error-AUTHENTICATION_FAILURE",
          rel: "information_link",
        },
      ],
    });
  });

  it("tells a missing header from a bad token from client credentials", () => {
    // The three answers PayPal gives, and the three a client must handle.
    expect(restAuthFailure(new Headers()).body).toMatchObject({
      name: "AUTHENTICATION_FAILURE",
    });
    expect(
      restAuthFailure(new Headers({ authorization: "Bearer nope" })).body,
    ).toEqual({
      error: "invalid_token",
      error_description: "The token passed in was not found in the system",
    });
    expect(
      restAuthFailure(new Headers({ authorization: "Basic Y2lkOnNlY3JldA==" }))
        .body,
    ).toEqual({
      error: "invalid_client",
      error_description: "Client Authentication failed",
    });
    // Every one of them is a 401.
    for (const header of ["", "Bearer nope", "Basic Y2lkOnNlY3JldA=="]) {
      expect(
        restAuthFailure(
          header ? new Headers({ authorization: header }) : new Headers(),
        ).status,
      ).toBe(401);
    }
  });

  it("oauthError speaks OAuth 2.0's error format, not REST's", () => {
    const { status, body } = oauthError(
      400,
      "invalid_request",
      "Grant Type is NULL",
    );
    expect(status).toBe(400);
    expect(body).toEqual({
      error: "invalid_request",
      error_description: "Grant Type is NULL",
    });
  });
});
