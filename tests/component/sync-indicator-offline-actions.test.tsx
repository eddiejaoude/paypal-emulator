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
 * A status with no sync history, which is what both offline states look like.
 * `hasProfiles` is the only axis these cases vary.
 */
function offlineStatus(hasProfiles: boolean): SyncStatus {
  return {
    mode: "offline",
    globalStatus: "never",
    hasProfiles,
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
async function openPanel(hasProfiles: boolean) {
  const user = userEvent.setup();
  // The component re-fetches the status after every action. Answer with a
  // valid one: a `{}` body leaves `status.meta` undefined, and the crash that
  // follows would be the harness's rather than the component's.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(offlineStatus(hasProfiles))),
  );
  render(<SyncIndicator initialStatus={offlineStatus(hasProfiles)} />);
  await user.click(screen.getByRole("button", { name: /Sample data/ }));
  return user;
}

// The two action mocks are module-level, so their call records outlive a
// test. Every case here asserts that the OTHER action was not called, which
// a leftover call from the previous one satisfies falsely.
beforeEach(() => {
  vi.clearAllMocks();
});

describe("SyncIndicator, offline with no stored sandbox", () => {
  it("labels the action Reload samples and calls reloadSamples, not syncAll", async () => {
    actions.reloadSamples.mockResolvedValue({ success: true });
    const user = await openPanel(false);

    const button = screen.getByRole("button", { name: "Reload samples" });
    // The promise the button makes.
    expect(button.getAttribute("title")).toBe(
      "Reload the offline sample dataset",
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

describe("SyncIndicator, offline with a stored sandbox", () => {
  it("labels the action Sync real data and calls syncAll", async () => {
    actions.syncAll.mockResolvedValue({ success: true, counts: {} });
    const user = await openPanel(true);

    const button = screen.getByRole("button", { name: "Sync real data" });
    expect(button.getAttribute("title")).toBe(
      "Pull your real PayPal data and leave offline mode",
    );

    await user.click(button);

    // A stored profile means "sync real data" is a real offer, and that is
    // still syncAll's job — the split must not have taken it away.
    expect(actions.syncAll).toHaveBeenCalledTimes(1);
    expect(actions.reloadSamples).not.toHaveBeenCalled();
  });
});
