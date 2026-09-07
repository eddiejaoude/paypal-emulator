/**
 * `components/layout/header/sync-indicator` — the full-sync button's label and
 * the action it actually calls, which have to be the same decision.
 *
 * They were two. The label came from `!status.hasProfiles` ("Reload samples"
 * with nothing stored), while the click always called `syncAll()` — and
 * `syncAll` reseeds only when STUDIO_OFFLINE pins offline, refusing with
 * "No sandbox credentials" when there is merely no profile. Those are
 * different conditions, so the state the first-run wizard's "Start offline
 * instead" produces (a data source on record, zero profiles, NO env pin) got
 * a red credentials banner from a button that promised to reload samples, and
 * nothing was reseeded.
 *
 * The e2e suite could not see it: every offline server there runs
 * STUDIO_OFFLINE=1, so only the pin branch was ever exercised, and the chip
 * behaves identically in both. e2e/setup.spec.ts now drives the button on the
 * one server that boots unpinned; this file pins the wiring itself, which is
 * where the two conditions have to agree.
 *
 * Then the MIRROR IMAGE turned up. Deriving both from `!hasProfiles` fixed
 * the zero-profile state and left the pinned-WITH-a-profile one: the flag was
 * false there, so the button offered to reach PayPal while the click ran
 * `syncAll()`, which sees the pin, RESEEDS THE SAMPLES and answers success.
 * A button naming PayPal reloaded sample data and reported it as a sync. The
 * pin now travels in the status itself, and the last describe below is the
 * regression for it.
 *
 * Both Server Actions are mocked: what is under test is which one a click
 * reaches, not what either does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SyncIndicator } from "@/components/layout/header/sync-indicator";
import type { SyncStatus } from "@/lib/sync-status";

const actions = vi.hoisted(() => ({
  reloadSamples: vi.fn(),
  syncAll: vi.fn(),
  syncDataType: vi.fn(),
}));
vi.mock("@/app/actions/sync", () => actions);

/**
 * A status with no sync history, which is what every emulator state looks
 * like. `hasProfiles` and `offlinePinned` are the two axes these cases vary,
 * and they are the two the button's promise is derived from.
 */
function offlineStatus(
  hasProfiles: boolean,
  offlinePinned = false,
): SyncStatus {
  return {
    mode: "offline",
    globalStatus: "never",
    hasProfiles,
    offlinePinned,
    syncDays: 7,
    meta: [
      { dataType: "transactions", lastSynced: null, recordCount: 0 },
      { dataType: "plans", lastSynced: null, recordCount: 0 },
      { dataType: "webhook_endpoints", lastSynced: null, recordCount: 0 },
      { dataType: "webhook_events", lastSynced: null, recordCount: 0 },
    ],
  } as SyncStatus;
}

/** Open the chip's panel, and hand back the driver for the click under test. */
async function openPanel(hasProfiles: boolean, offlinePinned = false) {
  const user = userEvent.setup();
  // The component re-fetches the status after every action. Answer with a
  // valid one: a `{}` body leaves `status.meta` undefined, and the crash that
  // follows would be the harness's rather than the component's.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(offlineStatus(hasProfiles, offlinePinned))),
  );
  render(
    <SyncIndicator initialStatus={offlineStatus(hasProfiles, offlinePinned)} />,
  );
  await user.click(screen.getByRole("button", { name: /Sample data/ }));
  return user;
}

// The two action mocks are module-level, so their call records outlive a
// test. Every case here asserts that the OTHER action was not called, which
// a leftover call from the previous one satisfies falsely.
beforeEach(() => {
  vi.clearAllMocks();
});

describe("SyncIndicator, on the emulator with no stored sandbox app", () => {
  it("labels the action Reload samples and calls reloadSamples, not syncAll", async () => {
    actions.reloadSamples.mockResolvedValue({ success: true });
    const user = await openPanel(false);

    const button = screen.getByRole("button", { name: "Reload samples" });
    // The promise the button makes.
    expect(button.getAttribute("title")).toBe(
      "Reseed the emulator's sample dataset. Studio stays on the local emulator.",
    );

    await user.click(button);

    // …and the action that keeps it. `syncAll()` here is the defect: it
    // answers this exact state with a refusal.
    expect(actions.reloadSamples).toHaveBeenCalledTimes(1);
    expect(actions.syncAll).not.toHaveBeenCalled();
  });

  it("shows no error banner when the reseed succeeds", async () => {
    actions.reloadSamples.mockResolvedValue({ success: true });
    const user = await openPanel(false);

    await user.click(screen.getByRole("button", { name: "Reload samples" }));

    // Dismiss belongs to the error banner alone, so its absence is the
    // assertion — this is the red banner the developer used to get.
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });
});

describe("SyncIndicator, on the emulator with a stored sandbox app", () => {
  it("offers the switch by name and calls syncAll", async () => {
    actions.syncAll.mockResolvedValue({ success: true, counts: {} });
    const user = await openPanel(true);

    // The label names the MODE CHANGE, not just the data: this click leaves
    // the emulator, which is the part a developer demoing off sample data
    // needs to read before pressing it.
    const button = screen.getByRole("button", {
      name: "Switch to PayPal sandbox & sync",
    });
    expect(button.getAttribute("title")).toContain("Leave the local emulator");

    await user.click(button);

    // A stored app means the switch is a real offer, and that is still
    // syncAll's job — the split must not have taken it away.
    expect(actions.syncAll).toHaveBeenCalledTimes(1);
    expect(actions.reloadSamples).not.toHaveBeenCalled();
  });
});

describe("SyncIndicator, pinned by STUDIO_OFFLINE=1 with an app stored", () => {
  /**
   * The regression. `syncAll()` under the pin reseeds the samples and returns
   * success (app/actions/sync.ts), so a button labelled for PayPal here is a
   * promise the product cannot keep AND cannot report breaking: the developer
   * sees sample data reload under a green result.
   *
   * Both halves are asserted, because either alone would have passed while
   * the bug was live: the label was wrong, and the action it reached was the
   * one whose success meant something else entirely.
   */
  it("offers Reload samples, never the switch, and calls reloadSamples", async () => {
    actions.reloadSamples.mockResolvedValue({ success: true });
    const user = await openPanel(true, true);

    expect(
      screen.queryByRole("button", { name: "Switch to PayPal sandbox & sync" }),
    ).toBeNull();
    const button = screen.getByRole("button", { name: "Reload samples" });

    await user.click(button);

    expect(actions.reloadSamples).toHaveBeenCalledTimes(1);
    expect(actions.syncAll).not.toHaveBeenCalled();
  });

  it("says why the emulator is the only option", async () => {
    await openPanel(true, true);

    // Not a tooltip: the pin names an environment variable AND a restart, and
    // an instruction nobody can see is not an explanation.
    expect(screen.getByTestId("sync-lock-note").textContent).toContain(
      "STUDIO_OFFLINE=1",
    );
    expect(screen.getByTestId("sync-lock-note").textContent).toContain(
      "restart",
    );
  });
});
