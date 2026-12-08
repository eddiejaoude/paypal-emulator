/**
 * `components/dashboard/settings-credentials`: how a Test credentials result
 * reaches a screen reader (#1171).
 *
 * A refusal was always an alert; the success card was a plain `div`, so a
 * passing test painted a green sentence and said nothing. The success now
 * renders into a polite status region that is mounted BEFORE the result
 * arrives, because a live region mounted together with its first text is not
 * reliably announced. Focus is not moved by either result: that is the #963
 * settle rule, pinned in test-credentials-focus.test.tsx.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { TestCredentialsResult } from "@/app/actions/credentials";
import { CredentialsSection } from "@/components/dashboard/settings-credentials";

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

const SUCCESS = /^E2E sandbox works against sandbox: PayPal returned a token/;
const REFUSAL = "PayPal refused the credentials in this profile (401).";

function panel() {
  render(<CredentialsSection profiles={[]} exchanges={[]} mode="sandbox" />);
  return screen.getByTestId("test-credentials");
}

async function pressTest(outcome: TestCredentialsResult) {
  testCredentials.mockResolvedValueOnce(outcome);
  // The button reads "Test credentials" only while no test is pending. A
  // result commits a render ahead of the end of pending (`setResult` runs
  // after the action's await, outside the transition), so a press straight
  // after one can find it still reading "Testing…" (#1511).
  const button = await screen.findByRole("button", {
    name: "Test credentials",
  });
  await userEvent.setup().click(button);
}

describe("Test credentials result announcement (#1171)", () => {
  it("has the polite region on the page, empty, before any test runs", () => {
    const card = panel();

    const region = within(card).getByRole("status");
    expect(region.textContent).toBe("");
    expect(within(card).queryByRole("alert")).toBeNull();
  });

  it("renders a success sentence inside that polite region, with no alert", async () => {
    const card = panel();
    const region = within(card).getByRole("status");

    await pressTest({
      success: true,
      profile: "E2E sandbox",
      mode: "sandbox",
      expiresInSeconds: 32400,
      scopeCount: 2,
      appId: "APP-FAKE",
    });

    const sentence = await within(card).findByText(SUCCESS);
    // The SAME node that was on the page before the press: a region swapped
    // in with its text would be the silent case this issue is about.
    expect(within(card).getByRole("status")).toBe(region);
    expect(region.contains(sentence)).toBe(true);
    expect(sentence.textContent).toBe(
      "E2E sandbox works against sandbox: PayPal returned a token valid " +
        "for 32400s with 2 scopes for app APP-FAKE.",
    );
    expect(within(card).queryByRole("alert")).toBeNull();
  });

  // The sentence is read aloud now, so "1 scopes" is heard as well as seen.
  // Zero scopes is a token PayPal granted nothing on: no count is better
  // than "with 0 scopes" beside a success.
  it.each([
    [1, " with 1 scope"],
    [2, " with 2 scopes"],
    [0, ""],
  ])("reads a scope count of %i as %j", async (scopeCount, clause) => {
    const card = panel();

    await pressTest({
      success: true,
      profile: "E2E sandbox",
      mode: "sandbox",
      scopeCount,
      appId: "APP-FAKE",
    });

    const sentence = await within(card).findByText(SUCCESS);
    expect(sentence.textContent).toBe(
      `E2E sandbox works against sandbox: PayPal returned a token${clause} for app APP-FAKE.`,
    );
  });

  it("keeps a refusal in its own alert, outside the polite region", async () => {
    const card = panel();

    await pressTest({ success: false, error: REFUSAL });

    const alert = await within(card).findByRole("alert");
    expect(alert.textContent).toBe(REFUSAL);
    const region = within(card).getByRole("status");
    expect(region.contains(alert)).toBe(false);
    expect(region.textContent).toBe("");
  });

  it("empties the polite region when a refusal follows a success", async () => {
    const card = panel();
    await pressTest({ success: true, profile: "E2E sandbox", mode: "sandbox" });
    await within(card).findByText(SUCCESS);

    await pressTest({ success: false, error: REFUSAL });

    await within(card).findByRole("alert");
    expect(within(card).getByRole("status").textContent).toBe("");
  });
});
