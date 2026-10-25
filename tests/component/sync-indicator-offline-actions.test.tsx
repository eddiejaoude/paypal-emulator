/**
 * `components/layout/header/sync-indicator` — the full-sync button's label and
 * the action it actually calls, which have to be the same decision.
 *
 * Two locks make the emulator the only option — nothing stored, and the
 * PAYPAL_EMULATOR_OFFLINE pin — and `syncAll()` behaves differently under each: it
 * refuses without a profile, and under the pin it RESEEDS THE SAMPLES and
 * answers success. So a label derived from one lock and a click derived from
 * the other could always disagree, and did in both directions.
 *
 * The e2e suite cannot see it: every offline server there runs
 * PAYPAL_EMULATOR_OFFLINE=1, so only the pin branch is exercised and the chip looks
 * identical in both. This file pins the wiring.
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
vi.mock("@/app/actions/credentials", () => ({ mintNewToken: vi.fn() }));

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
      "Reseed the emulator's sample dataset. PayPal Emulator stays on the local emulator.",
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

/**
 * A full sync attempts each data type independently, so a run has three
 * possible endings, not two: everything landed, nothing landed, or some
 * types landed and others did not. The third one is invisible to the e2e
 * suite (its fakes fail every route at once, and a client component's
 * handlers carry no server coverage), and it is the one a developer has to
 * be able to read: the chip goes green off the types that DID sync.
 */
describe("SyncIndicator, reporting how the full sync ended", () => {
  it("names the types a partial sync lost, without calling it a failure", async () => {
    actions.syncAll.mockResolvedValue({
      success: true,
      counts: { plans: 1, webhook_endpoints: 1, webhook_events: 1 },
      failures: [
        { type: "transactions", error: "PayPal returned 403 NOT_AUTHORIZED" },
      ],
    });
    const user = await openPanel(true);

    await user.click(
      screen.getByRole("button", { name: "Switch to PayPal sandbox & sync" }),
    );

    // A status, not an alert: three data types were written, so an assertive
    // error would report the successful part of the run as broken.
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("transactions did not sync");
    expect(banner.textContent).toContain("403 NOT_AUTHORIZED");
    // …and the half that worked is said too, or the developer goes looking
    // for data that is already on the page.
    expect(banner.textContent).toContain("Every other data type was updated");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports a sync that landed nothing as an error", async () => {
    actions.syncAll.mockResolvedValue({
      success: false,
      error: "Token request failed (401)",
    });
    const user = await openPanel(true);

    await user.click(
      screen.getByRole("button", { name: "Switch to PayPal sandbox & sync" }),
    );

    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("Token request failed (401)");
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("SyncIndicator, pinned by PAYPAL_EMULATOR_OFFLINE=1 with an app stored", () => {
  /**
   * `syncAll()` under the pin reseeds and returns success, so a button
   * labelled for PayPal here makes a promise that cannot be kept and cannot
   * report breaking. Both halves are asserted: either alone passed while the
   * bug was live.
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
      "PAYPAL_EMULATOR_OFFLINE=1",
    );
    expect(screen.getByTestId("sync-lock-note").textContent).toContain(
      "restart",
    );
  });
});
