/**
 * The Test credentials panel's THROWN path (#415 review, comment 4013229255).
 *
 * A returned refusal carries the status and the explainer, so it deliberately
 * bypasses the hook's handlers and is rendered from `setResult`. But a THROWN
 * `testCredentials` (the #397 class: `assertLocalRequest` refusing a
 * non-loopback Host, a dropped connection, a stale action id) never reaches
 * `setResult`, and before this fix its `onError: () => undefined` discarded
 * the sentence too, so the card showed nothing at all. The panel now routes
 * the thrown sentence into the same failure card, so the reader gets an
 * answer either way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { CredentialsSection } from "@/components/dashboard/settings-credentials";
import type { TestCredentialsResult } from "@/app/actions/credentials";

const testCredentials = vi.fn<() => Promise<TestCredentialsResult>>();

vi.mock("@/app/actions/credentials", () => ({
  testCredentials: () => testCredentials(),
  removeCredentialProfile: vi.fn(),
  revealCredentialProfile: vi.fn(),
  switchCredentialProfile: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

beforeEach(() => {
  // The hook logs the thrown error for the developer; silenced so a suite of
  // deliberate throws stays readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the Test credentials panel", () => {
  it("shows the caller's sentence in the failure card when the action throws", async () => {
    // The #397 shape: a rejection, which in production is React's masked
    // error, so the hook substitutes the fallback sentence.
    testCredentials.mockRejectedValue(
      new Error("assertLocalRequest refused a non-loopback Host"),
    );
    render(<CredentialsSection profiles={[]} exchanges={[]} mode="sandbox" />);

    fireEvent.click(screen.getByRole("button", { name: "Test credentials" }));

    // getByText throws if the node is absent, so finding it is the assertion:
    // before the fix the card rendered nothing on the thrown path.
    await waitFor(() =>
      screen.getByText(
        "Studio could not test those credentials. Nothing about the " +
          "sandbox changed: try the test again.",
      ),
    );
  });

  it("still renders a returned refusal as an alert, with its explainer", async () => {
    // The boundary the thrown path must not regress: a returned failure keeps
    // the rich payload rather than being flattened to the fallback sentence.
    testCredentials.mockResolvedValue({
      success: false,
      status: 401,
      error: "PayPal refused those credentials.",
      explanation: {
        meaning: "The client id and secret are for a different environment.",
        cause: "This app is a live app tested against sandbox.",
        fix: "Paste the sandbox app's credentials.",
      },
    });
    render(<CredentialsSection profiles={[]} exchanges={[]} mode="sandbox" />);

    fireEvent.click(screen.getByRole("button", { name: "Test credentials" }));

    // The action's sentence alone, announced: it carries the status in
    // words, so the card adds no bare `401: ` ahead of it (#914).
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "PayPal refused those credentials.",
      ),
    );
    // The explainer is unique to the returned path's rich payload, so its
    // presence proves the result was not flattened to the fallback sentence.
    screen.getByText(/different environment/);
    expect(
      screen.queryByText(/Studio could not test those credentials/),
    ).toBeNull();
  });
});
