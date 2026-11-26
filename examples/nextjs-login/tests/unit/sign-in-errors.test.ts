import { describe, expect, it } from "vitest";

import { signInError, signInStartError } from "../../src/lib/sign-in-errors";

describe("signInError", () => {
  it.each([
    ["undefined", undefined],
    ["an empty string", ""],
  ])("shows nothing when the code is %s", (_label, code) => {
    expect(signInError(code)).toBeNull();
  });

  it("explains a denied consent as the reader's own choice, still signed out", () => {
    expect(signInError("access_denied")).toEqual({
      title: "You chose not to sign in",
      detail:
        "You declined to share a PayPal identity, so you are still signed out. " +
        "Sign in again whenever you are ready.",
    });
  });

  it.each(["state_mismatch", "state_not_found", "please_restart_the_process"])(
    "asks for a fresh start when the callback's state is gone (%s)",
    (code) => {
      expect(signInError(code)?.title).toBe(
        "That sign-in link was already used",
      );
    },
  );

  it.each([
    ["a provider error", "server_error"],
    ["an unknown client", "invalid_client"],
    ["a failed user-info call", "unable_to_get_user_info"],
    ["a profile without email", "email_not_found"],
    ["access_denied in another case", "ACCESS_DENIED"],
    ["access_denied with padding", " access_denied"],
    // Inherited from Object.prototype: must not read as a state error.
    ["an Object.prototype key", "toString"],
    ["the constructor key", "constructor"],
    ["the __proto__ key", "__proto__"],
    ["a 10,000 character code", "x".repeat(10_000)],
  ])("treats %s as a provider failure", (_label, code) => {
    expect(signInError(code)?.title).toBe("PayPal sign-in could not finish");
  });

  it("never shows the code itself", () => {
    for (const code of [
      "access_denied",
      "state_mismatch",
      "unable_to_get_user_info",
    ]) {
      const error = signInError(code);
      expect(error?.title).not.toContain(code);
      expect(error?.detail).not.toContain(code);
    }
  });
});

describe("signInStartError", () => {
  it("asks the reader to wait when Better Auth's rate limit refused the start (429)", () => {
    const message = signInStartError(429);
    expect(message).toContain("too many sign-in attempts");
    expect(message).toContain("Wait about 10 seconds");
    expect(message).not.toContain("429");
  });

  it.each([
    ["a server error", 500],
    ["a refused origin", 403],
    ["a bad request", 400],
    ["the status beside 429", 428],
    ["no answer at all", undefined],
  ])("points at the terminal for %s", (_label, status) => {
    expect(signInStartError(status)).toContain(
      "Check the terminal running this app",
    );
  });
});
