/**
 * The cassette panel's FAILED mode change and FAILED strict toggle (#425).
 *
 * Both controls are optimistic: the radio and the switch move on click and the
 * Server Action is fired behind them, so a failure has to put the control back.
 * Before this fix that was ALL it did — `onError: () => setCurrent(previous)`
 * and `onError: () => setStrictOn(!next)` — and because `useServerAction`
 * fills its own inline `error` only when no `onError` was passed, the message
 * was dropped on the floor. The control snapped back and the developer was
 * told neither what happened nor what to do.
 *
 * So these tests pin the surface rather than the plumbing: the control's value
 * after a failure, the sentence a reader gets, the association that announces
 * it (`role="alert"` plus the `aria-describedby` on the control that failed),
 * and that one failure REPLACES the message before it rather than stacking a
 * second one under the panel.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { CassetteSettings } from "@/components/dashboard/settings-cassette";
import type { CassetteModeResult } from "@/app/actions/cassette";
import type { ActionResult } from "@/app/actions/result";
import type { CassetteSummary } from "@/lib/cassette-store";

const updateCassetteMode = vi.fn<() => Promise<CassetteModeResult>>();
const updateCassetteStrict = vi.fn<() => Promise<ActionResult>>();
const removeCassette = vi.fn<() => Promise<ActionResult>>();

vi.mock("@/app/actions/cassette", () => ({
  updateCassetteMode: () => updateCassetteMode(),
  updateCassetteStrict: () => updateCassetteStrict(),
  removeCassette: () => removeCassette(),
}));

/** One cassette on disk, named the way a recording session names its file. */
const cassette = (name: string): CassetteSummary => ({
  name,
  entries: 2,
  bytes: 2048,
  createdAt: "2026-09-15T09:00:00.000Z",
  environment: "sandbox",
});

const FIRST = "2026-09-15T09-00-00.json";
const SECOND = "2026-09-15T10-00-00.json";

/**
 * Offline, mode off, strict off: the state the panel is in on a fresh Studio,
 * and the one where Replay is the enabled radio (Record needs sandbox, and a
 * disabled radio cannot be the subject of a failure).
 */
function renderPanel(
  over: { strict?: boolean; cassettes?: CassetteSummary[] } = {},
) {
  return render(
    <CassetteSettings
      mode="off"
      strict={over.strict ?? false}
      session={null}
      cassettes={over.cassettes ?? [cassette(FIRST)]}
      offline
    />,
  );
}

const radio = (label: RegExp) => screen.getByRole("radio", { name: label });
const strictSwitch = () =>
  screen.getByRole("checkbox", { name: /^Strict replay/ });
const messages = () => screen.queryAllByRole("alert");
const message = () => screen.getByRole("alert");

/** The node a control points its `aria-describedby` at. */
const describedBy = (control: HTMLElement) =>
  document.getElementById(control.getAttribute("aria-describedby") ?? "");

const MODE_FAILED =
  "Studio could not change the cassette mode. Reload the page to see " +
  "whether it changed, then try again.";
const STRICT_FAILED =
  "Studio could not change strict replay. Reload the page to see whether " +
  "it changed, then try again.";

beforeEach(() => {
  updateCassetteMode.mockReset();
  updateCassetteStrict.mockReset();
  removeCassette.mockReset();
  // The hook logs the thrown error for whoever has to match it to a server
  // log; silenced so a suite of deliberate throws stays readable.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the cassette panel's mode radio", () => {
  it("keeps the picked mode, says nothing, and clears an earlier failure when the change succeeds", async () => {
    updateCassetteMode.mockRejectedValueOnce(new Error("stale action id"));
    renderPanel();

    fireEvent.click(radio(/^Replay/));
    await waitFor(() => expect(message()).toBeTruthy());

    updateCassetteMode.mockResolvedValueOnce({ success: true, session: null });
    fireEvent.click(radio(/^Replay/));

    await waitFor(() =>
      expect((radio(/^Replay/) as HTMLInputElement).checked).toBe(true),
    );
    expect(messages()).toEqual([]);
    expect(radio(/^Replay/).getAttribute("aria-describedby")).toBeNull();
  });

  it("boundary, the change throws: reverts the radio and names the mode change with a next step", async () => {
    // The #397 class: a rejection rather than a returned failure, which is
    // every failure `updateCassetteStrict` and a stale action id can produce.
    updateCassetteMode.mockRejectedValueOnce(new Error("Failed to fetch"));
    renderPanel();

    fireEvent.click(radio(/^Replay/));

    await waitFor(() => expect(message().textContent).toBe(MODE_FAILED));
    expect((radio(/^Off/) as HTMLInputElement).checked).toBe(true);
    expect((radio(/^Replay/) as HTMLInputElement).checked).toBe(false);
    // Announced, and tied to the control that failed rather than floating
    // loose at the bottom of the panel.
    expect(describedBy(radio(/^Replay/))).toBe(message());
    expect(describedBy(radio(/^Off/))).toBe(message());
  });

  it("boundary, the server refuses with its own sentence: shows that sentence rather than the fallback", async () => {
    // The reachable returned failure: this page was rendered while Studio was
    // offline, the mode moved to sandbox in another tab, and the server's
    // refusal names the switch to make. Flattening it to the generic
    // sentence would lose the only useful half of the answer.
    const refusal =
      "Replay serves recorded answers instead of calling PayPal, so it " +
      "only runs offline. Switch Studio to Offline first.";
    updateCassetteMode.mockResolvedValueOnce({
      success: false,
      error: refusal,
    });
    renderPanel();

    fireEvent.click(radio(/^Replay/));

    await waitFor(() => expect(message().textContent).toBe(refusal));
    expect((radio(/^Off/) as HTMLInputElement).checked).toBe(true);
  });
});

describe("the cassette panel's strict replay switch", () => {
  it("keeps the new position, says nothing, and clears an earlier failure when the toggle succeeds", async () => {
    updateCassetteStrict.mockRejectedValueOnce(new Error("stale action id"));
    renderPanel();

    fireEvent.click(strictSwitch());
    await waitFor(() => expect(message()).toBeTruthy());

    updateCassetteStrict.mockResolvedValueOnce({ success: true });
    fireEvent.click(strictSwitch());

    await waitFor(() =>
      expect((strictSwitch() as HTMLInputElement).checked).toBe(true),
    );
    expect(messages()).toEqual([]);
    expect(strictSwitch().getAttribute("aria-describedby")).toBeNull();
  });

  it("boundary, the toggle throws: reverts the switch and names strict replay with a next step", async () => {
    updateCassetteStrict.mockRejectedValueOnce(
      new Error("assertLocalRequest refused a non-loopback Host"),
    );
    renderPanel();

    fireEvent.click(strictSwitch());

    await waitFor(() => expect(message().textContent).toBe(STRICT_FAILED));
    expect((strictSwitch() as HTMLInputElement).checked).toBe(false);
    expect(describedBy(strictSwitch())).toBe(message());
  });

  it("boundary, strict was already on: reverts to on rather than to the panel's initial off", async () => {
    updateCassetteStrict.mockRejectedValueOnce(new Error("Failed to fetch"));
    renderPanel({ strict: true });

    fireEvent.click(strictSwitch());

    await waitFor(() => expect(message().textContent).toBe(STRICT_FAILED));
    expect((strictSwitch() as HTMLInputElement).checked).toBe(true);
  });
});

describe("the cassette panel's one message region", () => {
  it("boundary, a second failure: replaces the first message rather than stacking a second", async () => {
    updateCassetteMode.mockRejectedValueOnce(new Error("Failed to fetch"));
    updateCassetteStrict.mockRejectedValueOnce(new Error("Failed to fetch"));
    renderPanel();

    fireEvent.click(radio(/^Replay/));
    await waitFor(() => expect(message().textContent).toBe(MODE_FAILED));

    fireEvent.click(strictSwitch());

    await waitFor(() => expect(message().textContent).toBe(STRICT_FAILED));
    expect(messages()).toHaveLength(1);
    // The mode radios stop pointing at a message that is no longer theirs.
    expect(radio(/^Replay/).getAttribute("aria-describedby")).toBeNull();
    expect(describedBy(strictSwitch())).toBe(message());
  });

  it("boundary, a failed delete: keeps the sentence #415 landed, on the cassette it failed for", async () => {
    // The path that already had a surface, and the reason the panel has one
    // message region rather than three: a delete failure must not be worded
    // as a mode failure, and must not stack under one either.
    removeCassette.mockRejectedValueOnce(new Error("EACCES"));
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(message().textContent).toBe(
        "Studio could not delete that cassette. Reload the page to see " +
          "whether it went, then try again.",
      ),
    );
    expect(messages()).toHaveLength(1);
    expect(describedBy(screen.getByRole("button", { name: "Delete" }))).toBe(
      message(),
    );
  });

  it("boundary, two cassettes: only the failed row's Delete is described", async () => {
    // With one row on screen the per-row match cannot be false, so a panel
    // that described EVERY Delete with the one message would pass the test
    // above. Two rows is the smallest case that can tell them apart.
    removeCassette.mockRejectedValueOnce(new Error("EACCES"));
    renderPanel({ cassettes: [cassette(FIRST), cassette(SECOND)] });

    const deleteIn = (name: string) => {
      const row = screen.getByText(name).closest("li");
      if (!(row instanceof HTMLElement)) {
        throw new Error(`no cassette row for ${name}`);
      }
      return within(row).getByRole("button", { name: "Delete" });
    };

    fireEvent.click(deleteIn(SECOND));

    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(describedBy(deleteIn(SECOND))).toBe(message());
    expect(deleteIn(FIRST).getAttribute("aria-describedby")).toBeNull();
  });
});
