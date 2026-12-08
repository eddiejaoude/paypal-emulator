/**
 * `components/dashboard/settings-reset`: the Reset all data card (#924,
 * #1258).
 *
 * The idle line and the confirm strip are the last things read before the
 * click, so each names every category the reset deletes and everything it
 * keeps, from the same lists the delete is built on (lib/data-reset.ts). The
 * strip says a copy is saved first and how many are kept, and the done panel
 * names the copy the reset wrote.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ResetButton } from "@/components/dashboard/settings-reset";
import { RESET_CATEGORIES, RESET_KEEPS } from "@/lib/data-reset";

const actions = vi.hoisted(() => ({ resetAllData: vi.fn() }));
vi.mock("@/app/actions/reset", () => actions);

const NO_ORPHANS = { files: [], unswept: null };

const BACKUP = "offline.db.20261029T021500.123Z.bak";

beforeEach(() => vi.clearAllMocks());

function card(eventCount = 0) {
  return render(
    <ResetButton
      eventCount={eventCount}
      mode="offline"
      orphaned={NO_ORPHANS}
    />,
  );
}

/** Every category in the card's words, as the delete list builds them. */
const DELETED = Object.values(RESET_CATEGORIES);

async function openConfirm() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Reset all data" }));
  return { user, strip: screen.getByRole("alert") };
}

describe("the idle line", () => {
  it("names every category the reset deletes and everything it keeps", () => {
    card();
    const line = screen.getByText(/^Deletes the offline environment/);
    for (const words of [...DELETED, ...RESET_KEEPS]) {
      expect(line.textContent).toContain(words);
    }
    expect(line.textContent).toContain(".bak");
  });

  it("counts the received webhook events when there are some", () => {
    card(3);
    expect(
      screen.getByText(/^Deletes the offline environment/).textContent,
    ).toContain("3 received webhook events");
  });

  it("says one event in the singular", () => {
    card(1);
    expect(
      screen.getByText(/^Deletes the offline environment/).textContent,
    ).toContain("1 received webhook event,");
  });
});

describe("the confirm strip", () => {
  it("names every category, everything kept, the backup and the two-copy rule", async () => {
    card();
    const { strip } = await openConfirm();

    const text = strip.textContent ?? "";
    for (const words of [...DELETED, ...RESET_KEEPS]) {
      expect(text).toContain(words);
    }
    expect(text).toContain("saves a copy of this environment's database");
    expect(text).toContain(".bak file in the data directory");
    expect(text).toContain("keeps the two newest copies");
    // The restore steps are a link away, not a heading named in prose.
    const restore = within(strip).getByRole("link", {
      name: "Restore a reset from its backup",
    });
    expect(restore.getAttribute("href")).toBe(
      "/docs/modes#restore-a-reset-from-its-backup",
    );
    // A copy is saved first, so neither claim of irreversibility is true.
    expect(text).not.toMatch(/cannot be undone|permanently/i);
  });

  it("lands focus on Cancel, never on the delete", async () => {
    card();
    await openConfirm();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });
});

describe("the done panel", () => {
  it("names the copy the reset wrote", async () => {
    actions.resetAllData.mockResolvedValueOnce({
      success: true,
      environment: "offline",
      seeded: true,
      backup: BACKUP,
      removedFiles: [],
    });
    card();
    const { user } = await openConfirm();

    await user.click(
      screen.getByRole("button", { name: "Yes, delete offline data" }),
    );

    const done = await screen.findByText(/^Offline data cleared\./);
    expect(done.textContent).toBe(
      `Offline data cleared. The deleted data is saved in the data directory as ${BACKUP}.`,
    );
    // Announced, and kept until the developer dismisses it: a file name to
    // note down must not vanish on a timer.
    expect(screen.getByRole("status").contains(done)).toBe(true);
    const dismiss = screen.getByRole("button", { name: "Dismiss" });
    // The panel is set after the reset's await, outside the press's act, so
    // it commits from a Scheduler task, and the effect that focuses Dismiss
    // runs after that commit, in a task of its own (#1511).
    await waitFor(() => expect(document.activeElement).toBe(dismiss));

    await user.click(dismiss);

    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "Reset all data" })).toBeTruthy();
  });

  it("names no copy when the store held nothing to copy", async () => {
    actions.resetAllData.mockResolvedValueOnce({
      success: true,
      environment: "offline",
      seeded: true,
      backup: null,
      removedFiles: [],
    });
    card();
    const { user } = await openConfirm();

    await user.click(
      screen.getByRole("button", { name: "Yes, delete offline data" }),
    );

    const done = await screen.findByText(/^Offline data cleared\./);
    expect(done.textContent).toBe("Offline data cleared.");
    expect(screen.getByRole("status").contains(done)).toBe(true);
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("shows a refusal's own sentence instead", async () => {
    actions.resetAllData.mockResolvedValueOnce({
      success: false,
      error: "Resetting is refused in the snapshot.",
    });
    card();
    const { user } = await openConfirm();

    await user.click(
      screen.getByRole("button", { name: "Yes, delete offline data" }),
    );

    expect(
      await screen.findByText(
        "Reset failed: Resetting is refused in the snapshot.",
      ),
    ).toBeTruthy();
  });
});
