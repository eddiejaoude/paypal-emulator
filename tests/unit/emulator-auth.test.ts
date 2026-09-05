import { describe, expect, it } from "vitest";
import {
  authenticationFailure,
  basicCredentials,
  bearerToken,
  issueToken,
  oauthError,
  restAuthFailure,
  tokenIsValid,
  TOKEN_TTL_SECONDS,
} from "@/lib/emulator/auth";

/**
 * The emulator's OAuth internals: a token is honoured only until it expires,
 * only if this emulator minted it, and the store that remembers them is
 * bounded — the three properties the 401 gate rests on, none of which an e2e
 * test can see from outside.
 */

describe("issueToken / tokenIsValid", () => {
  it("mints a token this emulator then recognises", () => {
    const { accessToken, expiresIn } = issueToken();
    expect(accessToken).toMatch(/OFFLINE-/);
    expect(expiresIn).toBe(TOKEN_TTL_SECONDS);
    expect(tokenIsValid(accessToken)).toBe(true);
  });

  it("honours a caller-supplied lifetime", () => {
    const { expiresIn } = issueToken(60);
    expect(expiresIn).toBe(60);
  });

  it("rejects a token it never minted", () => {
    expect(tokenIsValid("A21AA-NEVER-ISSUED")).toBe(false);
  });

  it("rejects a token past its expiry", () => {
    // A lifetime already in the past: expired the instant it was minted.
    const { accessToken } = issueToken(-1);
    expect(tokenIsValid(accessToken)).toBe(false);
  });

  it("bounds the store, evicting the oldest tokens first", () => {
    // MAX_TOKENS is 500; mint past it and the earliest must be forgotten
    // while the most recent are still honoured.
    const first = issueToken().accessToken;
    for (let i = 0; i < 550; i++) issueToken();
    const last = issueToken().accessToken;

    expect(tokenIsValid(first)).toBe(false);
    expect(tokenIsValid(last)).toBe(true);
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
