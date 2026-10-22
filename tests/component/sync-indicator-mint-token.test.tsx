/**
 * `components/layout/header/sync-indicator` — "Mint a new token" (#1024).
 *
 * PayPal hands the same access token back until it expires, so a developer
 * who turned Transaction Search on after their token was minted keeps
 * getting 403s for up to nine hours. The sync menu offers the one control
 * that ends it, and only where it can: on the sandbox, outside the
 * snapshot, after PayPal refused a reporting read with a scopeless token
 * (`reportingScopeRefused`, from lib/paypal-api.ts).
 *
 * What is pinned: when the control is offered, that it reaches the action,
 * how the answer is announced, and where focus goes afterwards. The action
 * is mocked; tests/unit/mint-new-token-action.test.ts owns what it does.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SyncIndicator } from "@/components/layout/header/sync-indicator";
import { MINT_TOKEN_ACTION } from "@/lib/mode-copy";
import type { SyncStatus } from "@/lib/sync-status";

const actions = vi.hoisted(() => ({
  reloadSamples: vi.fn(),
  syncAll: vi.fn(),
  syncDataType: vi.fn(),
  syncDueOnResume: vi.fn(),
}));
vi.mock("@/app/actions/sync", () => actions);
const credentials = vi.hoisted(() => ({ mintNewToken: vi.fn() }));
vi.mock("@/app/actions/credentials", () => credentials);

function status(
  overrides: Partial<SyncStatus> = {},
  synced = new Date().toISOString(),
): SyncStatus {
  return {
    mode: "sandbox",
    globalStatus: "recent",
    hasProfiles: true,
    offlinePinned: false,
    syncDays: 7,
    // Never due, so mounting asks the server for nothing.
    resumeDueMs: 60 * 60_000,
    snapshot: false,
    reportingScopeRefused: true,
    meta: [
      { dataType: "transactions", lastSynced: synced, recordCount: 0 },
      { dataType: "plans", lastSynced: synced, recordCount: 1 },
      { dataType: "webhook_endpoints", lastSynced: synced, recordCount: 1 },
      { dataType: "webhook_events", lastSynced: synced, recordCount: 1 },
    ],
    ...overrides,
  };
}

/**
 * Render the chip on `initial`, answer every status re-read with `after`,
 * and open the panel.
 */
async function openPanel(initial: SyncStatus, after: SyncStatus = initial) {
  const user = userEvent.setup();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(after)),
  );
  render(<SyncIndicator initialStatus={initial} />);
  await user.click(screen.getByRole("button", { name: /ago|Just now/i }));
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("when the control is offered", () => {
  it("is offered on the sandbox after a scopeless refusal", async () => {
    await openPanel(status());
    expect(screen.getByTestId("reporting-scope-refused").textContent).toContain(
      "lacks the reporting scope",
    );
    expect(
      screen.getByRole("button", { name: MINT_TOKEN_ACTION }),
    ).toBeDefined();
  });

  it.each([
    ["nothing was refused", status({ reportingScopeRefused: false })],
    ["in the sandbox snapshot", status({ snapshot: true })],
  ])("is not offered when %s", async (_label, initial) => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(initial)),
    );
    render(<SyncIndicator initialStatus={initial} />);
    await user.click(screen.getAllByRole("button")[0] as HTMLElement);
    expect(
      screen.queryByRole("button", { name: MINT_TOKEN_ACTION }),
    ).toBeNull();
  });
});

describe("pressing it", () => {
  it("announces a scoped token as a status, and hands focus to the sync button once the control is gone", async () => {
    credentials.mintNewToken.mockResolvedValue({
      success: true,
      scopeGranted: true,
      message: "PayPal ended the old token, and the new one carries it.",
    });
    const user = await openPanel(
      status(),
      status({ reportingScopeRefused: false }),
    );

    await user.click(screen.getByRole("button", { name: MINT_TOKEN_ACTION }));

    expect(credentials.mintNewToken).toHaveBeenCalledTimes(1);
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain("the new one carries it");
    expect(notice.getAttribute("aria-live")).toBe("polite");
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: MINT_TOKEN_ACTION }),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement?.textContent).toContain(
        "Sync sandbox data",
      ),
    );
  });

  it("keeps the control, and focus on it, when the new token still lacks the scope", async () => {
    credentials.mintNewToken.mockResolvedValue({
      success: true,
      scopeGranted: false,
      message: "The new one still does not carry the reporting scope.",
    });
    const user = await openPanel(status());

    await user.click(screen.getByRole("button", { name: MINT_TOKEN_ACTION }));

    const notice = await screen.findByRole("status");
    expect(notice.textContent).toContain("still does not carry");
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(MINT_TOKEN_ACTION),
    );
  });

  it("announces PayPal's refusal as an alert", async () => {
    credentials.mintNewToken.mockResolvedValue({
      success: false,
      error: "PayPal refused to end the token (400).",
    });
    const user = await openPanel(status());

    await user.click(screen.getByRole("button", { name: MINT_TOKEN_ACTION }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("PayPal refused to end the token (400).");
  });
});
