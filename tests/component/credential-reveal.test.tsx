/**
 * The Settings sandbox card's "Show credentials" panel — the client half of
 * handing a stored PayPal pair back to its owner.
 *
 * The server half is tests/unit/reveal-credential-profile.test.ts. What only a
 * rendered component can answer is the part a developer actually meets, and
 * every case below is a way the panel could leak or lie:
 *
 *   • nothing is on screen until the button is pressed, and pressing it asks
 *     for exactly one profile;
 *   • the pair goes away again — by the toggle, and by itself after a minute,
 *     because nobody who walks away remembers to press Hide;
 *   • a refusal is shown and nothing is revealed, so the copy chips can never
 *     offer a value the server did not send.
 *
 * `@/app/actions/credentials` is the seam and is mocked; the components are
 * real, which is what makes the accessible names of the chips part of the
 * assertion rather than a detail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { CredentialsSection } from "@/components/dashboard/settings-credentials";

const actions = vi.hoisted(() => ({
  revealCredentialProfile: vi.fn(async (_id: string) => ({
    success: true as const,
    clientId: "AeMarketplaceClientId00000000000000000004242",
    secret: "EMarketplaceSecret000000000000000000001234",
  })),
  removeCredentialProfile: vi.fn(async () => ({ success: true as const })),
  switchCredentialProfile: vi.fn(async () => ({ success: true as const })),
  testCredentials: vi.fn(async () => ({ success: true as const })),
}));
vi.mock("@/app/actions/credentials", () => actions);

const PROFILE: CredentialProfileSummary = {
  id: "marketplace",
  label: "Marketplace sandbox",
  maskedClientId: "AeMark••••••••4242",
  active: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  appId: "APP-80W284485P519543T",
  lastTestedAt: "2026-03-17T14:23:45.000Z",
  lastTestOk: true,
  notes: null,
  accountEmail: null,
};

const SHOW = "Show credentials for Marketplace sandbox";
const HIDE = "Hide credentials for Marketplace sandbox";

function renderCard() {
  return render(
    <CredentialsSection profiles={[PROFILE]} exchanges={[]} mode="sandbox" />,
  );
}

beforeEach(() => {
  actions.revealCredentialProfile.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Show credentials", () => {
  it("shows nothing until it is pressed, then the stored pair with a chip on each half", async () => {
    const user = userEvent.setup();
    renderCard();

    // The mask is what the card renders on its own; the pair is not there to
    // be read off the DOM by anything.
    expect(screen.getByText("AeMark••••••••4242")).toBeTruthy();
    expect(
      screen.queryByText("EMarketplaceSecret000000000000000000001234"),
    ).toBeNull();

    await user.click(screen.getByRole("button", { name: SHOW }));

    await waitFor(() => {
      expect(
        screen.getByText("AeMarketplaceClientId00000000000000000004242"),
      ).toBeTruthy();
    });
    expect(
      screen.getByText("EMarketplaceSecret000000000000000000001234"),
    ).toBeTruthy();
    expect(actions.revealCredentialProfile).toHaveBeenCalledWith("marketplace");

    // Named per field AND per app: a card with several profiles revealed would
    // otherwise offer a screen-reader user four buttons all called "Copy
    // secret".
    expect(
      screen.getByRole("button", {
        name: "Copy client ID for Marketplace sandbox",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Copy secret for Marketplace sandbox",
      }),
    ).toBeTruthy();

    // The pair commits a render ahead of the end of pending: `onSuccess` sets
    // it after the action's await, outside the transition
    // (components/ui/use-server-action.ts), and the toggle stays disabled
    // until pending ends. A press that lands between the two commits does
    // nothing and the pair stays up, which is the failure on #1292, so wait
    // for the toggle to come back. The hide itself commits inside the press.
    const hide = screen.getByRole("button", { name: HIDE });
    await waitFor(() => expect(hide).toHaveProperty("disabled", false));
    // The toggle carries the state, so focus stays where it was put.
    await user.click(hide);
    expect(
      screen.queryByText("EMarketplaceSecret000000000000000000001234"),
    ).toBeNull();
  });

  it("puts the pair away by itself after a minute", async () => {
    // `shouldAdvanceTime`: React's scheduler and userEvent both wait on real
    // timers, so a frozen clock hangs the click that opens the panel. It is
    // not optional under Vitest either — testing-library's async wrapper
    // waits on a bare `setTimeout(…, 0)` and only pumps the clock when the
    // `jest` global exists (@testing-library/react/dist/pure.js asyncWrapper,
    // @testing-library/dom/dist/helpers.js jestFakeTimersAreEnabled), which
    // it never does here.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderCard();

    await user.click(screen.getByRole("button", { name: SHOW }));
    await waitFor(() => {
      expect(
        screen.getByText("EMarketplaceSecret000000000000000000001234"),
      ).toBeTruthy();
    });

    // The pair on screen is a commit; the hide is armed by the effect that
    // runs after it, in a Scheduler task of its own. On a loaded machine that
    // task lands after the jumps below, so the minute gets counted from a
    // clock the test had already moved and the pair never goes away (#409).
    // So wait until the hide is scheduled rather than assuming it: draining
    // one macrotask with `act` missed a task that ran later still (#1511).
    // `vi.waitFor` polls on real timers, so its own are not in the count.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));

    // Just short of the minute it promises, then past it. Safe from here: the
    // deadline is `T_armed + 60_000` and the arm is proven above, so the only
    // slack is `shouldAdvanceTime`'s creep, bounded at 20 ms per tick, and
    // the 50 ms `vi.waitFor` moves the fake clock on the check that saw the
    // arm, against a 1 s margin.
    await act(async () => {
      vi.advanceTimersByTime(59_000);
    });
    expect(
      screen.getByText("EMarketplaceSecret000000000000000000001234"),
    ).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(
      screen.queryByText("EMarketplaceSecret000000000000000000001234"),
    ).toBeNull();
    expect(screen.getByRole("button", { name: SHOW })).toBeTruthy();
  });

  it("says why it could not read them, and reveals nothing", async () => {
    actions.revealCredentialProfile.mockResolvedValueOnce({
      success: false,
      error: 'No credential profile named "marketplace".',
    } as never);
    const user = userEvent.setup();
    renderCard();

    await user.click(screen.getByRole("button", { name: SHOW }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      'No credential profile named "marketplace".',
    );
    expect(screen.queryByRole("button", { name: /^Copy secret/ })).toBeNull();
    expect(screen.getByRole("button", { name: SHOW })).toBeTruthy();
  });

  it("reveals nothing when a success arrives without both halves", async () => {
    // The action's result type makes both fields optional, because its failure
    // path carries neither. A half-answer must not become a copy chip offering
    // an empty string as a credential.
    actions.revealCredentialProfile.mockResolvedValueOnce({
      success: true,
      clientId: "AeMarketplaceClientId00000000000000000004242",
    } as never);
    const user = userEvent.setup();
    renderCard();

    await user.click(screen.getByRole("button", { name: SHOW }));

    await waitFor(() => {
      expect(actions.revealCredentialProfile).toHaveBeenCalled();
    });
    expect(
      screen.queryByRole("button", { name: /^Copy client ID/ }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: SHOW })).toBeTruthy();
  });
});
