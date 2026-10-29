/**
 * `components/dashboard/settings-credentials`: where keyboard focus is once
 * a Test credentials run settles (#963).
 *
 * The button disables itself while the exchange runs, and Chromium moves
 * focus off a control the moment it is disabled, so a keyboard user who
 * pressed it was left on `<body>` when the result arrived. The settle hands
 * focus back to the button, by the rule every action row shares
 * (`settledFocusIsFree` in use-server-action.ts): only when the disable is
 * what dropped it, never from wherever the developer Tabbed to meanwhile.
 *
 * jsdom keeps focus on a control that becomes disabled, as Firefox and
 * Safari did until whatwg/html#8392, so `press` drops focus to the body once
 * the button is disabled, standing in for Chromium, the engine the #963
 * keyboard pass measured.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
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

beforeEach(() => {
  // The thrown case is deliberate; the hook logs it for the developer.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The card as Settings shows it, with something else to Tab to. */
function settings() {
  return render(
    <>
      <button type="button">Elsewhere</button>
      <CredentialsSection profiles={[]} exchanges={[]} mode="sandbox" />
    </>,
  );
}

const testButton = () =>
  screen.getByRole("button", { name: /^(Test credentials|Testing…)$/ });

/**
 * Press Test credentials from the keyboard and hand back the exchange's
 * resolvers, with focus where Chromium leaves it once the button disables.
 */
async function press() {
  const pending = Promise.withResolvers<TestCredentialsResult>();
  testCredentials.mockReturnValueOnce(pending.promise);
  testButton().focus();
  await userEvent.setup().keyboard("{Enter}");
  await screen.findByRole("button", { name: "Testing…" });
  expect(testButton()).toHaveProperty("disabled", true);
  // jsdom's blur() ignores a disabled element, so focus drops to the body
  // the way removal drops it: through a stand-in that leaves the document.
  const standIn = document.createElement("input");
  document.body.append(standIn);
  standIn.focus();
  standIn.remove();
  expect(document.activeElement).toBe(document.body);
  return pending;
}

describe("Test credentials focus at settle (#963)", () => {
  it.each<
    [string, (pending: PromiseWithResolvers<TestCredentialsResult>) => void]
  >([
    [
      "a test PayPal accepted",
      (pending) =>
        pending.resolve({
          success: true,
          profile: "E2E sandbox",
          mode: "sandbox",
        }),
    ],
    [
      "a returned refusal",
      (pending) =>
        pending.resolve({
          success: false,
          error: "PayPal refused those credentials.",
        }),
    ],
    [
      "a thrown action",
      (pending) => pending.reject(new Error("Failed to fetch")),
    ],
  ])("returns focus to the button after %s", async (_name, settle) => {
    settings();
    const pending = await press();

    settle(pending);

    await screen.findByRole("button", { name: "Test credentials" });
    await waitFor(() => expect(document.activeElement).toBe(testButton()));
  });

  it("leaves focus where the developer Tabbed to while the test ran", async () => {
    settings();
    const pending = await press();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    pending.resolve({
      success: false,
      error: "PayPal refused those credentials.",
    });

    await screen.findByRole("alert");
    // The button coming back is the settled commit, which can reach the DOM
    // before the restore effect on `isPending` runs (#743). Flush it, so the
    // assertion checks that effect's decision and not the moment before it.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });
});
