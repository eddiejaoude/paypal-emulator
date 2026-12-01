/**
 * `components/dashboard/sandbox-comparison`: where keyboard focus is once a
 * check, a sync or a switch on /dashboard/sandboxes settles (#921).
 *
 * Every action button on the page is disabled while one runs, and Chromium
 * moves focus off a control the moment it is disabled, so a keyboard user
 * who pressed Check PayPal was left on `<body>` when the result arrived,
 * 44 Tab stops from the card they were on. The settle hands focus back to
 * the button that started it, by the rule every action row shares
 * (`settledFocusIsFree` in use-server-action.ts): only when the disable is
 * what dropped it, never from wherever the developer Tabbed to meanwhile.
 *
 * jsdom moves focus off a control that becomes disabled since 31.0.0, at its
 * next rendering update, the way Chromium does, the engine the #921 keyboard
 * pass measured. So `press` waits for focus to reach the body before it hands
 * the action back, and a settle that restored nothing would leave it there.
 * Firefox and Safari kept focus on the disabled control until
 * whatwg/html#8392, and a settle that comes before that rendering update
 * finds focus there too: the boundary case settles inside that window, and
 * it is the one that fails if the pressed button is not passed as its own to
 * `settledFocusIsFree`.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  AllSandboxResult,
  SandboxComparisonResult,
  SandboxSyncOutcome,
} from "@/app/actions/sync";
import { SandboxComparison } from "@/components/dashboard/sandbox-comparison";
import type { SandboxLocalSummary } from "@/lib/sandbox-overview";

const actions = vi.hoisted(() => ({
  checkSandboxProfile: vi.fn(),
  checkAllSandboxProfiles: vi.fn(),
  syncSandboxProfile: vi.fn(),
  syncAllSandboxProfiles: vi.fn(),
}));
vi.mock("@/app/actions/sync", () => actions);
const switchCredentialProfile = vi.hoisted(() => vi.fn());
vi.mock("@/app/actions/credentials", () => ({ switchCredentialProfile }));

const CHECKED_AT = "2026-10-05T09:00:00.000Z";

function summary(id: string, label: string, active: boolean) {
  return {
    profile: {
      id,
      label,
      maskedClientId: "AbCdEf…1234",
      active,
      createdAt: CHECKED_AT,
      appId: null,
      lastTestedAt: null,
      lastTestOk: false,
      notes: null,
      accountEmail: null,
    },
    hasSynced: false,
    syncMeta: [],
    lastFailedSync: null,
    counts: {
      transactions: 0,
      plans: 0,
      webhookEndpoints: 0,
      subscribers: 0,
      receivedDeliveries: 0,
      apiRequests: 0,
    },
  } satisfies SandboxLocalSummary;
}

const SUMMARIES = [
  summary("first", "First sandbox", true),
  summary("second", "Second sandbox", false),
];

/** The page as /dashboard/sandboxes shows it, with something else to Tab to. */
const tree = (summaries: SandboxLocalSummary[]) => (
  <>
    <button type="button">Elsewhere</button>
    <SandboxComparison summaries={summaries} />
  </>
);
const page = () => render(tree(SUMMARIES));

const card = (label: string) =>
  screen
    .getAllByRole("article")
    .find((node) => within(node).queryByRole("heading", { name: label }))!;

/**
 * Press `button` from the keyboard with `action` held open, and hand back
 * its resolvers, with focus where Chromium leaves it once the button
 * disables.
 */
async function press<T>(button: HTMLElement, action: Mock) {
  const pending = Promise.withResolvers<T>();
  action.mockReturnValueOnce(pending.promise);
  button.focus();
  await userEvent.setup().keyboard("{Enter}");
  await waitFor(() => expect(button).toHaveProperty("disabled", true));
  await waitFor(() => expect(document.activeElement).toBe(document.body));
  return pending;
}

const checked = (profileId: string): SandboxComparisonResult => ({
  success: true,
  profileId,
  checkedAt: CHECKED_AT,
});

const synced = (profileId: string): SandboxSyncOutcome => ({
  success: true,
  profileId,
  checkedAt: CHECKED_AT,
});

describe("Sandboxes focus at settle (#921)", () => {
  it("returns focus to the second card's Check PayPal, not the first card's", async () => {
    page();
    const button = within(card("Second sandbox")).getByRole("button", {
      name: "Check PayPal",
    });
    const pending = await press<SandboxComparisonResult>(
      button,
      actions.checkSandboxProfile,
    );

    pending.resolve(checked("second"));

    await screen.findByText("Sandbox check complete.");
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("returns focus to Check PayPal when the check fails", async () => {
    page();
    const button = within(card("First sandbox")).getByRole("button", {
      name: "Check PayPal",
    });
    const pending = await press<SandboxComparisonResult>(
      button,
      actions.checkSandboxProfile,
    );

    pending.resolve({
      success: false,
      profileId: "first",
      checkedAt: CHECKED_AT,
      error: "PayPal did not answer.",
    });

    await screen.findByText("Sandbox check failed.");
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it.each([
    ["Sync this sandbox", "Sandbox sync complete."],
    ["Sync Transactions", "Sandbox sync complete."],
  ])(
    "returns focus to %s once the sync settles",
    async (name, settledStatus) => {
      page();
      const button = within(card("First sandbox")).getByRole("button", {
        name,
      });
      const pending = await press<SandboxSyncOutcome>(
        button,
        actions.syncSandboxProfile,
      );

      pending.resolve(synced("first"));

      await screen.findByText(settledStatus);
      await waitFor(() => expect(document.activeElement).toBe(button));
    },
  );

  it.each<[string, Mock, () => unknown, string]>([
    [
      "Check all sandboxes",
      actions.checkAllSandboxProfiles,
      () => ({
        success: true,
        outcomes: [checked("first"), checked("second")],
      }),
      "All sandbox checks completed.",
    ],
    [
      "Sync all sandboxes",
      actions.syncAllSandboxProfiles,
      () => ({ success: true, outcomes: [synced("first"), synced("second")] }),
      "All sandbox syncs completed.",
    ],
  ])(
    "returns focus to %s once every sandbox settles",
    async (name, action, outcome, settledStatus) => {
      page();
      const button = screen.getByRole("button", { name });
      const pending = await press<AllSandboxResult<unknown>>(button, action);

      pending.resolve(outcome() as AllSandboxResult<unknown>);

      await screen.findByText(settledStatus);
      await waitFor(() => expect(document.activeElement).toBe(button));
    },
  );

  it("leaves focus where the developer Tabbed to while the check ran", async () => {
    page();
    const button = within(card("First sandbox")).getByRole("button", {
      name: "Check PayPal",
    });
    const pending = await press<SandboxComparisonResult>(
      button,
      actions.checkSandboxProfile,
    );
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    pending.resolve(checked("first"));

    await screen.findByText("Sandbox check complete.");
    // The buttons coming back is the settled commit, which can reach the DOM
    // before the restore effect on `pending` runs. Flush it, so the
    // assertion checks that effect's decision and not the moment before it.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });

  it("moves focus to the opened sandbox's card, whose Open sandbox is now disabled", async () => {
    const view = page();
    const button = within(card("Second sandbox")).getByRole("button", {
      name: "Open sandbox",
    });
    const pending = await press<unknown>(button, switchCredentialProfile);

    // The switch refreshes the page inside the same transition: the second
    // card is the active sandbox by the time `pending` clears.
    view.rerender(
      tree([
        summary("first", "First sandbox", false),
        summary("second", "Second sandbox", true),
      ]),
    );
    pending.resolve({ success: true, profileId: "second" });

    const opened = card("Second sandbox");
    await waitFor(() => expect(document.activeElement).toBe(opened));
    expect(button).toHaveProperty("disabled", true);
    // Named by its heading, so a screen reader landing here hears which one.
    expect(screen.getByRole("article", { name: "Second sandbox" })).toBe(
      opened,
    );
    await userEvent.setup().tab();
    expect(document.activeElement).toBe(
      within(opened).getByRole("button", { name: "Check PayPal" }),
    );
  });

  it("boundary, the switch settles before focus leaves the disabled Open sandbox: moves focus to the opened card", async () => {
    const view = page();
    const pending = Promise.withResolvers<unknown>();
    switchCredentialProfile.mockReturnValueOnce(pending.promise);
    const button = within(card("Second sandbox")).getByRole("button", {
      name: "Open sandbox",
    });
    button.focus();
    // fireEvent dispatches synchronously, so nothing here yields to the
    // rendering update where jsdom moves focus off the button it disables:
    // the settle finds focus on it, the way Firefox and Safari kept it
    // before whatwg/html#8392, and only its being passed as `own` lets the
    // settle take it.
    fireEvent.click(button);
    expect(button).toHaveProperty("disabled", true);
    expect(document.activeElement).toBe(button);

    view.rerender(
      tree([
        summary("first", "First sandbox", false),
        summary("second", "Second sandbox", true),
      ]),
    );
    // Settled inside `act` rather than polled with `waitFor`. `act` flushes the
    // transition and the restore effect after one `setImmediate`, which Node
    // runs ahead of the timers phase where jsdom's 16.67 ms focus fixup lives.
    // A `waitFor` poll yields to that phase, so the fixup can move focus to
    // the body before the effect reads it, and the case can pass without
    // `own`. Keep the click-to-settle stretch free of awaits: resumed from a
    // `setImmediate` and more than 16.67 ms late, it passes without `own` too.
    await act(async () => {
      pending.resolve({ success: true, profileId: "second" });
    });

    expect(button).toHaveProperty("disabled", true);
    expect(document.activeElement).toBe(card("Second sandbox"));
  });

  it("returns focus to Open sandbox when the switch is refused", async () => {
    page();
    const button = within(card("Second sandbox")).getByRole("button", {
      name: "Open sandbox",
    });
    const pending = await press<unknown>(button, switchCredentialProfile);

    pending.resolve({
      success: false,
      error: 'No credential profile named "second".',
    });

    await waitFor(() => expect(document.activeElement).toBe(button));
  });
});
