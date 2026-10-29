/**
 * `components/dashboard/sandbox-comparison`: where keyboard focus is once a
 * check or a sync on /dashboard/sandboxes settles (#921).
 *
 * Every action button on the page is disabled while one runs, and Chromium
 * moves focus off a control the moment it is disabled, so a keyboard user
 * who pressed Check PayPal was left on `<body>` when the result arrived,
 * 44 Tab stops from the card they were on. The settle hands focus back to
 * the button that started it, by the rule every action row shares
 * (`settledFocusIsFree` in use-server-action.ts): only when the disable is
 * what dropped it, never from wherever the developer Tabbed to meanwhile.
 *
 * jsdom keeps focus on a control that becomes disabled, as Firefox and
 * Safari did until whatwg/html#8392, so `press` drops focus to the body once
 * the button is disabled, standing in for Chromium, the engine the #921
 * keyboard pass measured.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
vi.mock("@/app/actions/credentials", () => ({
  switchCredentialProfile: vi.fn(),
}));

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
function page() {
  return render(
    <>
      <button type="button">Elsewhere</button>
      <SandboxComparison summaries={SUMMARIES} />
    </>,
  );
}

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
  // jsdom's blur() ignores a disabled element, so focus drops to the body
  // the way removal drops it: through a stand-in that leaves the document.
  const standIn = document.createElement("input");
  document.body.append(standIn);
  standIn.focus();
  standIn.remove();
  expect(document.activeElement).toBe(document.body);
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
});
