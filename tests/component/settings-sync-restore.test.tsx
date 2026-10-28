/**
 * `components/dashboard/settings-sync`: Settings' "Restore sample data"
 * (#934).
 *
 * The bug was an ordering one: "Sample data restored." painted before the
 * layout the Server Action re-rendered, so the sidebar beside it still named
 * the PayPal sandbox and its toggle offered the emulator. Next's half of that
 * ordering is small enough to stand in for here. `callServer`
 * (node_modules/next/dist/client/app-call-server.js) calls the action inside
 * `startTransition`, the router's dispatch sets its state to a promise in
 * that transition (app-router-instance.js `dispatchAction`), and the router
 * reads that state with `use()`. The action's own promise resolves BEFORE
 * the router's promise does (server-action-reducer.js resolves the result,
 * then builds the new tree). The harness below does exactly that, with a
 * badge in place of the sidebar, so the two can be resolved one at a time.
 */
import { Suspense, startTransition, use, useEffect, useState } from "react";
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

/**
 * The router's state setter, published by the rendered harness. Next keeps
 * its dispatch in a module variable for the same reason (use-action-queue.js):
 * the action is called from outside the component that owns the state.
 */
const router: { setLayout: (next: Promise<string>) => void } = {
  setLayout: () => {
    throw new Error("The harness has not rendered.");
  },
};

/** The sidebar badge, reading the router state the way the router does. */
function Badge({ layout }: { layout: string | Promise<string> }) {
  return (
    <span data-testid="badge">
      {typeof layout === "string" ? layout : use(layout)}
    </span>
  );
}

/** The dashboard as the action re-renders it: one router state, one form. */
function Dashboard() {
  const [layout, set] = useState<string | Promise<string>>("PayPal sandbox");
  useEffect(() => {
    router.setLayout = set;
  }, []);
  return (
    <Suspense fallback={null}>
      <Badge layout={layout} />
      <SyncSettingsForm currentDays={7} hasSyncedData />
    </Suspense>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  synced = 0;
  window.addEventListener("paypal:synced", onSynced);
});

afterEach(() => {
  window.removeEventListener("paypal:synced", onSynced);
  vi.useRealTimers();
});

/**
 * Press "Load sample data", then confirm. The action is answered the way
 * Next answers it: the router's re-render is dispatched in a transition as
 * the action is called, and the two promises are handed back to settle
 * separately.
 */
async function restore(user: UserEvent) {
  const result = Promise.withResolvers<void>();
  const layout = Promise.withResolvers<string>();
  actions.loadMockData.mockImplementationOnce(() => {
    startTransition(() => router.setLayout(layout.promise));
    return result.promise;
  });
  render(<Dashboard />);
  await user.click(screen.getByRole("button", { name: "Load sample data" }));
  await user.click(
    screen.getByRole("button", { name: "Yes, restore sample data" }),
  );
  return { result, layout };
}

const badge = () => screen.getByTestId("badge").textContent;

describe("Settings: restore sample data (#934)", () => {
  it("paints the confirmation in the same commit as the re-rendered layout, and announces it", async () => {
    const user = userEvent.setup();
    const { result, layout } = await restore(user);
    expect(
      screen
        .getByRole("button", { name: "Clearing…" })
        .hasAttribute("disabled"),
    ).toBe(true);

    // The action has answered and the layout has not: nothing may claim the
    // restore is done while the sidebar still names the sandbox. This is the
    // assertion the bug fails, with the confirmation over "PayPal sandbox".
    await act(async () => result.resolve());
    expect(screen.queryByText(RESTORED)).toBeNull();
    expect(badge()).toBe("PayPal sandbox");

    await act(async () => layout.resolve("Local emulator"));
    await screen.findByText(RESTORED);
    expect(badge()).toBe("Local emulator");
    expect(synced).toBe(1);
    // A polite live region that was on the page before it filled, so the
    // result is announced and not only painted.
    expect(screen.getByRole("status").textContent).toBe(RESTORED);
  });

  it("clears the confirmation three seconds after it painted, however late the layout was", async () => {
    // `shouldAdvanceTime`, for the reason tests/component/credential-reveal
    // gives: React's scheduler and userEvent both wait on real timers.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { result, layout } = await restore(user);

    // A layout that takes longer than the whole window to arrive. A timer
    // counted from the action's answer would have spent it by the paint.
    await act(async () => result.resolve());
    await act(async () => {
      vi.advanceTimersByTime(3_500);
    });
    await act(async () => layout.resolve("Local emulator"));
    await screen.findByText(RESTORED);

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
    const refused = Promise.withResolvers<void>();
    actions.loadMockData.mockReturnValueOnce(refused.promise);
    render(<Dashboard />);
    await user.click(screen.getByRole("button", { name: "Load sample data" }));
    await user.click(
      screen.getByRole("button", { name: "Yes, restore sample data" }),
    );

    await act(async () =>
      refused.reject(new Error("PayPal Emulator could not read state.json.")),
    );

    await screen.findByText(
      "Loading sample data failed: PayPal Emulator could not read state.json.",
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
