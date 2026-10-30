/**
 * `components/login/consent-form` (#983): the consent choices run their
 * Server Action, then navigate with `window.location.assign`, and hold no
 * state across that navigation (the approve-buttons pattern).
 *
 * The state after a successful choice is the one a page restored from the
 * back-forward cache wakes up in, because the cache keeps the React tree as
 * it was when the page was hidden. Chromium never restores /connect from the
 * cache (Next serves it `Cache-Control: no-store`), so no browser test can
 * reach that restore deterministically; asserting the settled state here is
 * what proves a restored page can choose again (#1180 review round 2).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConsentForm } from "@/components/login/consent-form";

const { approveLoginAction, denyLoginAction } = vi.hoisted(() => ({
  approveLoginAction: vi.fn(),
  denyLoginAction: vi.fn(),
}));
vi.mock("@/app/actions/login", () => ({ approveLoginAction, denyLoginAction }));

const assign = vi.fn();
const CALLBACK = "http://127.0.0.1:2997/api/auth/callback/paypal";
const PARAMS = { client_id: "nextjs-login-demo", state: "s" };
const USERS = [
  {
    id: "emulator-user-avery",
    name: "Avery Moss",
    email: "avery.moss@example.com",
    detail: "Personal account, email verified",
  },
  {
    id: "emulator-user-blake",
    name: "Blake Okoro",
    email: "blake.okoro@example.com",
    detail: "Business account, email verified",
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, assign },
  });
});

const share = () =>
  screen.getByRole("button", { name: "Share identity and continue" });
const deny = () =>
  screen.getByRole("button", { name: "Deny and return to app" });

/** Both choices offered again, as they were before anything was pressed. */
function expectChoosable() {
  expect(share()).toHaveProperty("disabled", false);
  expect(deny()).toHaveProperty("disabled", false);
  expect(screen.getByRole("radio", { name: /Avery Moss/ })).toHaveProperty(
    "disabled",
    false,
  );
  expect(screen.queryByText("Returning to your app…")).toBeNull();
}

describe("ConsentForm", () => {
  it.each([
    ["Share identity and continue", approveLoginAction, `${CALLBACK}?code=c`],
    [
      "Deny and return to app",
      denyLoginAction,
      `${CALLBACK}?error=access_denied`,
    ],
  ])(
    "%s: navigates to the app, then holds nothing that would leave a restored page stuck",
    async (name, action, redirectUrl) => {
      action.mockResolvedValueOnce({ success: true, redirectUrl });
      render(<ConsentForm params={PARAMS} users={USERS} />);
      await userEvent.click(screen.getByRole("button", { name }));
      await waitFor(() => expect(assign).toHaveBeenCalledWith(redirectUrl));
      await waitFor(expectChoosable);
    },
  );

  it("approves as the chosen identity with the request's own parameters", async () => {
    approveLoginAction.mockResolvedValueOnce({
      success: true,
      redirectUrl: `${CALLBACK}?code=c`,
    });
    render(<ConsentForm params={PARAMS} users={USERS} />);
    await userEvent.click(screen.getByRole("radio", { name: /Blake Okoro/ }));
    await userEvent.click(share());
    await waitFor(() =>
      expect(approveLoginAction).toHaveBeenCalledWith(
        PARAMS,
        "emulator-user-blake",
      ),
    );
  });

  it("while the action runs: every choice is disabled and the pressed one says it is returning", async () => {
    const answer = Promise.withResolvers<{
      success: true;
      redirectUrl: string;
    }>();
    approveLoginAction.mockReturnValueOnce(answer.promise);
    render(<ConsentForm params={PARAMS} users={USERS} />);
    await userEvent.click(share());
    const working = await screen.findByRole("button", {
      name: "Returning to your app…",
    });
    expect(working).toHaveProperty("disabled", true);
    expect(deny()).toHaveProperty("disabled", true);
    answer.resolve({ success: true, redirectUrl: `${CALLBACK}?code=c` });
    await waitFor(expectChoosable);
  });

  it("boundary: a refusal is shown, takes focus, and leaves both choices to retry", async () => {
    approveLoginAction.mockResolvedValueOnce({
      success: false,
      error: "Choose one of the listed synthetic identities.",
    });
    render(<ConsentForm params={PARAMS} users={USERS} />);
    await userEvent.click(share());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Choose one of the listed synthetic identities.",
    );
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expectChoosable();
    expect(assign).not.toHaveBeenCalled();
  });

  it("boundary: a thrown action reports that nothing was sent, not the thrown text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    denyLoginAction.mockRejectedValueOnce(new Error("Failed to fetch"));
    render(<ConsentForm params={PARAMS} users={USERS} />);
    await userEvent.click(deny());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "PayPal Emulator did not answer the sign-in request, so nothing was sent to your app.",
    );
    expect(alert.textContent).not.toContain("Failed to fetch");
    expectChoosable();
    expect(assign).not.toHaveBeenCalled();
  });
});
