/**
 * `components/layout/env-toggle`: the API target switch to a never-synced
 * sandbox (#962).
 *
 * The bug was an ordering one, found in #934's review: the switch ran the
 * first sync inside its own transition, so the layout the switch revalidated
 * was held until the sync returned and the badge kept naming the emulator
 * for the whole first sync. The harness is the one
 * tests/component/settings-sync-restore.test.tsx describes: `callServer`
 * calls the action inside `startTransition`, the router sets its state to a
 * promise in that transition, the router reads it with `use()`, and the
 * action's own promise resolves BEFORE the router's does. Here the router
 * state is the sidebar's `mode`, which is what the badge renders.
 */
import { Suspense, startTransition, use, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EnvToggle } from "@/components/layout/env-toggle";
import { ToastProvider } from "@/components/ui/toast";
import type { SyncResult } from "@/app/actions/sync";
import type { PayPalEmulatorMode } from "@/lib/mode-copy";

const actions = vi.hoisted(() => ({
  switchToSandbox: vi.fn<() => Promise<SyncResult>>(),
  loadMockData: vi.fn<() => Promise<void>>(),
  syncAll: vi.fn<(trigger: "auto" | "manual") => Promise<SyncResult>>(),
}));
vi.mock("@/app/actions/sync", () => actions);

/** The router's state setter, published by the rendered harness. */
const router: {
  setMode: (next: Promise<PayPalEmulatorMode>) => void;
} = {
  setMode: () => {
    throw new Error("The harness has not rendered.");
  },
};

/** The sidebar as the router renders it: the toggle reads the router state. */
function Toggle({
  mode,
}: {
  mode: PayPalEmulatorMode | Promise<PayPalEmulatorMode>;
}) {
  return (
    <EnvToggle
      mode={typeof mode === "string" ? mode : use(mode)}
      switchable
      targetNeverSynced
    />
  );
}

function Sidebar() {
  const [mode, set] = useState<
    PayPalEmulatorMode | Promise<PayPalEmulatorMode>
  >("offline");
  useEffect(() => {
    router.setMode = set;
  }, []);
  return (
    <ToastProvider>
      <Suspense fallback={null}>
        <Toggle mode={mode} />
      </Suspense>
    </ToastProvider>
  );
}

/**
 * Press the toggle with the switch answered the way Next answers it: the
 * router's re-render is dispatched in a transition as the action is called,
 * and the switch resolves at once with the layout behind it. The first sync
 * is left pending, so the test decides when it ends.
 */
async function switchWithSlowSync() {
  const layout = Promise.withResolvers<PayPalEmulatorMode>();
  const sync = Promise.withResolvers<SyncResult>();
  actions.switchToSandbox.mockImplementationOnce(() => {
    startTransition(() => router.setMode(layout.promise));
    return Promise.resolve({ success: true, counts: {} });
  });
  actions.syncAll.mockReturnValueOnce(sync.promise);
  const user = userEvent.setup();
  render(<Sidebar />);
  await user.click(screen.getByTestId("env-toggle"));
  await act(async () => layout.resolve("sandbox"));
  return { sync };
}

const badge = () => screen.getByTestId("env-badge").textContent;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("API target switch to a never-synced sandbox (#962)", () => {
  it("shows the PayPal sandbox while a slow first sync is still running", async () => {
    const { sync } = await switchWithSlowSync();

    // The assertion today's code fails: the badge named the emulator until
    // the sync below resolved.
    await waitFor(() => expect(badge()).toBe("PayPal sandbox"));
    // The first sync starts from an effect of the commit that brought the
    // badge to the sandbox (components/layout/env-toggle.tsx), and that effect
    // runs after the commit, in a Scheduler task of its own (#1511).
    await waitFor(() => expect(actions.syncAll).toHaveBeenCalledWith("auto"));
    expect(screen.getByTestId("env-toggle").textContent).toContain(
      "First sync…",
    );
    // While the sync is pending: no confirmation and no Undo that could race
    // it, and no second switch from the toggle.
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    for (const region of screen.queryAllByRole("status")) {
      expect(region.textContent).not.toContain(
        "Switched to the PayPal sandbox",
      );
    }
    expect(screen.getByTestId("env-toggle").hasAttribute("disabled")).toBe(
      true,
    );

    await act(async () => sync.resolve({ success: true, counts: {} }));
    await waitFor(() =>
      expect(screen.getByTestId("env-toggle").textContent).not.toContain(
        "First sync…",
      ),
    );
    expect(badge()).toBe("PayPal sandbox");
    // The toast waits for the sync, so its Undo cannot race it.
    expect(screen.getByRole("status").textContent).toContain(
      "Switched to the PayPal sandbox",
    );
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  it("boundary: a failed first sync is reported inline and the switch stays", async () => {
    const { sync } = await switchWithSlowSync();
    await waitFor(() => expect(badge()).toBe("PayPal sandbox"));

    await act(async () =>
      sync.resolve({ success: false, error: "PayPal did not answer" }),
    );

    await screen.findByText(
      "Switched to the PayPal sandbox, but the first sync failed: PayPal did not answer. Retry with Sync sandbox data in the header's sync menu.",
    );
    expect(badge()).toBe("PayPal sandbox");
  });

  it("boundary: a partial first sync names what it left empty", async () => {
    const { sync } = await switchWithSlowSync();
    await waitFor(() => expect(badge()).toBe("PayPal sandbox"));

    await act(async () =>
      sync.resolve({
        success: true,
        counts: {},
        failures: [{ type: "plans", error: "403" }],
      }),
    );

    await screen.findByText(/^Switched to the PayPal sandbox and synced\. /);
    expect(badge()).toBe("PayPal sandbox");
  });

  it("boundary: a refused switch runs no sync", async () => {
    actions.switchToSandbox.mockResolvedValueOnce({
      success: false,
      error: "No sandbox app is stored.",
    });
    const user = userEvent.setup();
    render(<Sidebar />);
    await user.click(screen.getByTestId("env-toggle"));

    await screen.findByText("No sandbox app is stored.");
    expect(actions.syncAll).not.toHaveBeenCalled();
    expect(badge()).toBe("Local emulator");
  });
});
