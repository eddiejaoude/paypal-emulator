/**
 * `components/layout/leave-snapshot-button`: where focus lands once leaving
 * the sandbox snapshot settles (#577 on the #292 strip).
 *
 * A successful leave revalidates the layout, which takes the strip and this
 * button away, so the settle hands focus to the main landmark. The button
 * disables only itself, though, so a keyboard user can Tab on while the
 * switch runs, and a settle that takes focus from there pulls them back.
 *
 * jsdom keeps focus on a control that becomes disabled, as Firefox and
 * Safari did until whatwg/html#8392, so the first case is also the one that
 * fails if the button is not passed as its own to `settledFocusIsFree`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SyncResult } from "@/app/actions/sync";
import { LeaveSnapshotButton } from "@/components/layout/leave-snapshot-button";
import { LEAVE_SNAPSHOT_ACTION } from "@/lib/mode-copy";

const actions = vi.hoisted(() => ({ switchToSandbox: vi.fn() }));
vi.mock("@/app/actions/sync", () => actions);

beforeEach(() => vi.clearAllMocks());

/** The strip as a page shows it: something else to Tab to, and `#main`. */
function strip() {
  return render(
    <>
      <button type="button">Elsewhere</button>
      <main id="main" tabIndex={-1}>
        <LeaveSnapshotButton />
      </main>
    </>,
  );
}

/** Press "Leave snapshot" and hand back the switch's resolver. */
async function leave() {
  const pending = Promise.withResolvers<SyncResult>();
  actions.switchToSandbox.mockReturnValueOnce(pending.promise);
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: LEAVE_SNAPSHOT_ACTION }));
  await screen.findByRole("button", { name: /Going back online/ });
  return pending;
}

describe("leave snapshot focus at settle (#577)", () => {
  it("lands on the main landmark when nobody has moved focus", async () => {
    strip();
    const pending = await leave();

    pending.resolve({ success: true });

    const main = screen.getByRole("main");
    await waitFor(() => expect(document.activeElement).toBe(main));
  });

  it("leaves focus where it went when the switch lands", async () => {
    strip();
    const pending = await leave();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    pending.resolve({ success: true });

    await screen.findByRole("button", { name: LEAVE_SNAPSHOT_ACTION });
    // The button coming back is the settled commit, which can reach the DOM
    // before the restore effect on `isPending` runs (#743). Flush it, so the
    // assertion checks that effect's decision and not the moment before it.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves focus where it went when the switch fails", async () => {
    strip();
    const pending = await leave();
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    pending.resolve({
      success: false,
      error: "PayPal Emulator could not switch.",
    });

    await screen.findByRole("alert");
    // Same settled commit as above: flush the restore effect first (#743).
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
  });
});
