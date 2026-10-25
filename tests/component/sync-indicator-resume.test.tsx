/**
 * `components/layout/header/sync-indicator` — refreshing what is due when a
 * tab comes back into view (#334).
 *
 * The chip decides whether to ASK; the server (syncDueOnResume, covered in
 * tests/unit/sync-actions.test.ts) decides whether to act. What this file
 * pins is the asking: never while hidden, never on the emulator or without a
 * sandbox app, never for a type that is not due, and once per return to the
 * tab rather than on a timer.
 *
 * The Server Actions are mocked: which one is reached, and when, is the
 * contract here. The page's visibility is driven through the document, which
 * is what the component reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { SyncIndicator } from "@/components/layout/header/sync-indicator";
import type { SyncStatus } from "@/lib/sync-status";

const actions = vi.hoisted(() => ({
  reloadSamples: vi.fn(),
  syncAll: vi.fn(),
  syncDataType: vi.fn(),
  syncDueOnResume: vi.fn(),
}));
vi.mock("@/app/actions/sync", () => actions);
vi.mock("@/app/actions/credentials", () => ({ mintNewToken: vi.fn() }));

const MINUTE = 60_000;
const DUE_MS = 5 * MINUTE;

/** An ISO time `ago` ms before now, or null for never synced. */
function ago(ms: number | null): string | null {
  return ms === null ? null : new Date(Date.now() - ms).toISOString();
}

function status(
  opts: {
    plans?: number | null;
    endpoints?: number | null;
    mode?: SyncStatus["mode"];
    hasProfiles?: boolean;
    offlinePinned?: boolean;
    snapshot?: boolean;
  } = {},
): SyncStatus {
  return {
    mode: opts.mode ?? "sandbox",
    globalStatus: "recent",
    hasProfiles: opts.hasProfiles ?? true,
    offlinePinned: opts.offlinePinned ?? false,
    syncDays: 7,
    resumeDueMs: DUE_MS,
    snapshot: opts.snapshot ?? false,
    reportingScopeRefused: false,
    meta: [
      { dataType: "transactions", lastSynced: ago(MINUTE), recordCount: 1 },
      {
        dataType: "plans",
        lastSynced: ago(opts.plans === undefined ? MINUTE : opts.plans),
        recordCount: 1,
      },
      {
        dataType: "webhook_endpoints",
        lastSynced: ago(opts.endpoints === undefined ? MINUTE : opts.endpoints),
        recordCount: 1,
      },
      { dataType: "webhook_events", lastSynced: ago(MINUTE), recordCount: 0 },
    ],
  };
}

let visibility: DocumentVisibilityState = "visible";

/** Move the page to `state` and tell the document, as a browser would. */
function become(state: DocumentVisibilityState) {
  visibility = state;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  actions.syncDueOnResume.mockResolvedValue({ success: true, synced: [] });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(status())),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a tab that is visible", () => {
  it("asks for an overdue plans sync once, on mount", async () => {
    render(<SyncIndicator initialStatus={status({ plans: 10 * MINUTE })} />);

    await waitFor(() =>
      expect(actions.syncDueOnResume).toHaveBeenCalledTimes(1),
    );
    // Never a full or a manual sync: those record as the developer's.
    expect(actions.syncAll).not.toHaveBeenCalled();
    expect(actions.syncDataType).not.toHaveBeenCalled();
  });

  it("waits for the page to finish loading before it asks", async () => {
    // A sync that changes rows refreshes the route; one landing while the
    // page is still streaming in left a hidden duplicate of its content.
    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "interactive",
    });
    try {
      render(<SyncIndicator initialStatus={status({ plans: 10 * MINUTE })} />);
      await Promise.resolve();
      expect(actions.syncDueOnResume).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new Event("load"));
      });
      await waitFor(() =>
        expect(actions.syncDueOnResume).toHaveBeenCalledTimes(1),
      );
    } finally {
      // The own property shadows jsdom's getter; removing it restores that.
      Reflect.deleteProperty(document, "readyState");
    }
  });

  it("asks for overdue webhook endpoints too", async () => {
    render(<SyncIndicator initialStatus={status({ endpoints: DUE_MS })} />);

    await waitFor(() =>
      expect(actions.syncDueOnResume).toHaveBeenCalledTimes(1),
    );
  });

  it("boundary: asks nothing for a type one second short of due", async () => {
    render(
      <SyncIndicator
        initialStatus={status({ plans: DUE_MS - 1000, endpoints: MINUTE })}
      />,
    );
    become("hidden");
    become("visible");

    await Promise.resolve();
    expect(actions.syncDueOnResume).not.toHaveBeenCalled();
  });

  it("boundary: asks nothing for a type that has never synced", async () => {
    render(
      <SyncIndicator
        initialStatus={status({ plans: null, endpoints: null })}
      />,
    );

    await Promise.resolve();
    expect(actions.syncDueOnResume).not.toHaveBeenCalled();
  });

  it("re-reads its own status after a resume that synced", async () => {
    actions.syncDueOnResume.mockResolvedValue({
      success: true,
      synced: ["plans"],
    });
    render(<SyncIndicator initialStatus={status({ plans: 10 * MINUTE })} />);

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("/api/paypal-emulator/sync-status"),
    );
  });

  it("stays quiet when the automatic sync fails", async () => {
    // Nobody asked for it, so there is nobody to show a banner to: the run
    // is in Sync History and the type stays stale on the chip.
    actions.syncDueOnResume.mockRejectedValue(new Error("refused"));
    const { container } = render(
      <SyncIndicator initialStatus={status({ plans: 10 * MINUTE })} />,
    );

    await waitFor(() => expect(actions.syncDueOnResume).toHaveBeenCalled());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("a tab that is hidden, then comes back", () => {
  it("asks nothing while hidden, and once when it returns", async () => {
    visibility = "hidden";
    render(<SyncIndicator initialStatus={status({ plans: 10 * MINUTE })} />);
    await Promise.resolve();
    expect(actions.syncDueOnResume).not.toHaveBeenCalled();

    become("visible");

    await waitFor(() =>
      expect(actions.syncDueOnResume).toHaveBeenCalledTimes(1),
    );
  });

  it("asks nothing on the way out", async () => {
    render(<SyncIndicator initialStatus={status({ plans: 10 * MINUTE })} />);
    await waitFor(() =>
      expect(actions.syncDueOnResume).toHaveBeenCalledTimes(1),
    );

    become("hidden");

    await Promise.resolve();
    expect(actions.syncDueOnResume).toHaveBeenCalledTimes(1);
  });

  it("runs no timer: time passing while visible asks nothing more", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<SyncIndicator initialStatus={status()} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * DUE_MS);
      });
      expect(actions.syncDueOnResume).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("where PayPal Emulator must not call PayPal on its own", () => {
  it.each([
    ["on the emulator by choice", { mode: "offline" as const }],
    [
      "under PAYPAL_EMULATOR_OFFLINE=1",
      { mode: "offline" as const, offlinePinned: true },
    ],
    [
      "with no sandbox app stored",
      { mode: "offline" as const, hasProfiles: false },
    ],
    // Every sync is refused there (#292); the stored timestamps keep aging.
    ["in the sandbox snapshot", { snapshot: true }],
  ])("asks nothing %s, on mount or on return", async (_name, opts) => {
    render(
      <SyncIndicator initialStatus={status({ plans: 10 * MINUTE, ...opts })} />,
    );
    become("hidden");
    become("visible");

    await Promise.resolve();
    expect(actions.syncDueOnResume).not.toHaveBeenCalled();
  });
});
