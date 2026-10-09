/**
 * `components/dashboard/settings-sync`: Settings' "Restore sample data"
 * (#934).
 *
 * The restore runs in a transition and its confirmation is a transition
 * update, so in the app it paints in the same commit as the layout the
 * action re-rendered. That half needs Next's router and is held by
 * e2e/sandbox-mode.spec.ts, which reads the sidebar badge at the mutation
 * that paints the confirmation. What a jsdom render can hold is the rest of
 * the contract: the confirmation waits for the switch, clears itself three
 * seconds after it painted rather than after the action returned, and a
 * refused switch says so, paints no confirmation and nudges nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { SyncSettingsForm } from "@/components/dashboard/settings-sync";

const actions = vi.hoisted(() => ({
  loadMockData: vi.fn<() => Promise<void>>(),
  updateSyncDays: vi.fn(),
}));
vi.mock("@/app/actions/sync", () => actions);

const RESTORED = "Sample data restored.";

let synced = 0;
const onSynced = () => synced++;

beforeEach(() => {
  vi.clearAllMocks();
  synced = 0;
  window.addEventListener("paypal:synced", onSynced);
});

afterEach(() => {
  window.removeEventListener("paypal:synced", onSynced);
  vi.useRealTimers();
});

/** Press "Load sample data", then confirm, and hand back the switch's resolver. */
async function restore(user: UserEvent) {
  const pending = Promise.withResolvers<void>();
  actions.loadMockData.mockReturnValueOnce(pending.promise);
  render(<SyncSettingsForm currentDays={7} hasSyncedData />);
  await user.click(screen.getByRole("button", { name: "Load sample data" }));
  await user.click(
    screen.getByRole("button", { name: "Yes, restore sample data" }),
  );
  return pending;
}

describe("Settings: restore sample data (#934)", () => {
  it("confirms only once the switch lands, and clears three seconds after it painted", async () => {
    // `shouldAdvanceTime`, for the reason tests/component/credential-reveal
    // gives: React's scheduler and userEvent both wait on real timers.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const pending = await restore(user);

    // Still running: no confirmation, and the button says it is busy.
    expect(screen.queryByText(RESTORED)).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Clearing…" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(synced).toBe(0);

    await act(async () => pending.resolve());
    await screen.findByText(RESTORED);
    expect(synced).toBe(1);

    // The reset is armed by the effect that runs after the confirmation's
    // commit. Drain it and prove it is scheduled, so the three seconds below
    // are counted from the paint and not from a clock already moved.
    await act(async () => {});
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(2_500);
    });
    expect(screen.getByText(RESTORED)).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.queryByText(RESTORED)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Load sample data" }),
    ).toBeTruthy();
  });

  it("a refused switch says so, confirms nothing, and offers the button again", async () => {
    const user = userEvent.setup();
    const pending = await restore(user);

    await act(async () =>
      pending.reject(new Error("Studio could not read state.json.")),
    );

    await screen.findByText(
      "Loading sample data failed: Studio could not read state.json.",
    );
    expect(screen.queryByText(RESTORED)).toBeNull();
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Load sample data" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(synced).toBe(0);
  });
});
