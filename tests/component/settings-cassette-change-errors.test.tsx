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
 *
 * The last two suites are #430, which is the other half of the same press:
 * where focus and the announcement END UP once the action settles. Every
 * control here carries `disabled={isPending}`, and a browser takes focus off a
 * control the moment it is disabled, so the developer who just operated one
 * was left on `body` whichever way the action went. That cost the #425 message
 * too, because a description is only read out when something focuses the
 * control it belongs to.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { CassetteSettings } from "@/components/dashboard/settings-cassette";
import type { CassetteModeResult } from "@/app/actions/cassette";
import type { ActionResult } from "@/app/actions/result";
import type { CassetteListing, CassetteSummary } from "@/lib/cassette-store";
import { at } from "@/tests/support/at";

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
  status: "readable",
  name,
  entries: 2,
  bytes: 2048,
  createdAt: "2026-09-15T09:00:00.000Z",
  environment: "sandbox",
});

/** An entry the store could not read, as listCassettes reports it (#254). */
const unreadable = (name: string): CassetteListing => ({
  status: "unreadable",
  name,
  reason: "it points at a file that is not there",
});

const FIRST = "2026-09-15T09-00-00.json";
const SECOND = "2026-09-15T10-00-00.json";

/**
 * Offline, mode off, strict off: the state the panel is in on a fresh PayPal Emulator,
 * and the one where Replay is the enabled radio (Record needs sandbox, and a
 * disabled radio cannot be the subject of a failure).
 */
function renderPanel(
  over: {
    strict?: boolean;
    cassettes?: CassetteListing[];
    /** A focusable node outside the panel, for the tests that leave it. */
    alongside?: ReactNode;
  } = {},
) {
  return render(
    <>
      {over.alongside}
      <CassetteSettings
        mode="off"
        strict={over.strict ?? false}
        session={null}
        cassettes={over.cassettes ?? [cassette(FIRST)]}
        offline
      />
    </>,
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

const status = () => screen.getByRole("status");

/** The label the list's Delete buttons hand focus back to when they go. */
const cassettesLabel = () => screen.getByText("Cassettes");

/**
 * Every element focus left during the current #430 case, newest last: the
 * capture-phase `focusout` record `disableTakesFocus` reads.
 */
const focusLeft: EventTarget[] = [];
function recordFocusLeaving(event: FocusEvent) {
  if (event.target) focusLeft.push(event.target);
}

/**
 * The step a browser takes once a focused control becomes disabled: focus
 * leaves it for `body`. #430 IS that step, measured in Chromium at
 * /dashboard/settings?tab=testing, so a test that did not wait for it would
 * find focus still on the control at the settle and pass against the bug.
 *
 * jsdom takes the step itself since 31.0.0, at its next rendering update
 * rather than at the disable ("Focus now moves asynchronously to the
 * document's viewport"), so this waits for it instead of modelling it. jsdom
 * 30 kept focus on a disabled control, and this helper used to lift the
 * attribute to `blur()` the control by hand. The moment between the disable
 * and the move is no longer observable from here, so the precondition that
 * the developer's control held focus until the disable took it is read from
 * `focusLeft` instead: the last element focus left has to be that control.
 *
 * These cases cover the restore's decisions and not the browser step they
 * wait for. The step itself is asserted where a real browser executes it, in
 * `e2e/cassette.spec.ts` (the strict switch, Delete, and the mode group's
 * ArrowDown).
 */
async function disableTakesFocus(control: HTMLElement) {
  await waitFor(() => expect(control.matches(":disabled")).toBe(true));
  await waitFor(() => expect(document.activeElement).toBe(document.body));
  expect(focusLeft.at(-1)).toBe(control);
}

const MODE_FAILED =
  "PayPal Emulator could not change the cassette mode. Reload the page to see " +
  "whether it changed, then try again.";
const STRICT_FAILED =
  "PayPal Emulator could not change strict replay. Reload the page to see whether " +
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
    // The reachable returned failure: this page was rendered while PayPal Emulator was
    // offline, the mode moved to sandbox in another tab, and the server's
    // refusal names the switch to make. Flattening it to the generic
    // sentence would lose the only useful half of the answer.
    const refusal =
      "Replay serves recorded answers instead of calling PayPal, so it " +
      "only runs offline. Switch PayPal Emulator to Offline first.";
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
        "PayPal Emulator could not delete that cassette. Reload the page to see " +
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

describe("the cassette panel's focus once an action settles (#430)", () => {
  beforeEach(() => {
    focusLeft.length = 0;
    document.addEventListener("focusout", recordFocusLeaving, true);
  });

  afterEach(() => {
    document.removeEventListener("focusout", recordFocusLeaving, true);
  });

  it("hands the mode radio the developer picked its place back", async () => {
    const change = Promise.withResolvers<CassetteModeResult>();
    updateCassetteMode.mockReturnValueOnce(change.promise);
    const user = userEvent.setup();
    renderPanel();

    radio(/^Off/).focus();
    // ArrowDown skips Record, which is disabled offline, and lands on Replay:
    // the keyboard press the issue was measured with.
    await user.keyboard("{ArrowDown}");
    const replay = radio(/^Replay/);
    await disableTakesFocus(replay);

    change.resolve({ success: true, session: null });

    await waitFor(() => expect(document.activeElement).toBe(replay));
    // The place being back is the point: the next arrow press moves the
    // selection again instead of going nowhere, which is the reproduction
    // step 3 on the issue.
    updateCassetteMode.mockResolvedValueOnce({ success: true, session: null });
    await user.keyboard("{ArrowUp}");
    await waitFor(() =>
      expect((radio(/^Off/) as HTMLInputElement).checked).toBe(true),
    );
  });

  it("boundary, the mode change fails: hands the radio its place back, where its description is read", async () => {
    const change = Promise.withResolvers<CassetteModeResult>();
    updateCassetteMode.mockReturnValueOnce(change.promise);
    const user = userEvent.setup();
    renderPanel();

    radio(/^Off/).focus();
    await user.keyboard("{ArrowDown}");
    const replay = radio(/^Replay/);
    await disableTakesFocus(replay);

    change.reject(new Error("Failed to fetch"));

    await waitFor(() => expect(document.activeElement).toBe(replay));
    // Reverted, announced, and the focused control is the one the message
    // describes: without the focus the #425 sentence is never read as a
    // description at all.
    expect((radio(/^Off/) as HTMLInputElement).checked).toBe(true);
    expect(message().textContent).toBe(MODE_FAILED);
    expect(describedBy(replay)).toBe(message());
  });

  it("hands the strict replay switch its place back", async () => {
    const toggle = Promise.withResolvers<ActionResult>();
    updateCassetteStrict.mockReturnValueOnce(toggle.promise);
    const user = userEvent.setup();
    renderPanel();

    const strict = strictSwitch();
    strict.focus();
    await user.keyboard(" ");
    await disableTakesFocus(strict);

    toggle.resolve({ success: true });

    await waitFor(() => expect(document.activeElement).toBe(strict));
    expect((strict as HTMLInputElement).checked).toBe(true);
  });

  it("boundary, the toggle fails: hands the switch its place back, where its description is read", async () => {
    const toggle = Promise.withResolvers<ActionResult>();
    updateCassetteStrict.mockReturnValueOnce(toggle.promise);
    const user = userEvent.setup();
    renderPanel();

    const strict = strictSwitch();
    strict.focus();
    await user.keyboard(" ");
    await disableTakesFocus(strict);

    toggle.reject(new Error("assertLocalRequest refused a non-loopback Host"));

    await waitFor(() => expect(document.activeElement).toBe(strict));
    expect((strict as HTMLInputElement).checked).toBe(false);
    expect(describedBy(strict)).toBe(message());
  });

  it("boundary, the delete takes its own control with it: focus lands on the Cassettes label", async () => {
    const removal = Promise.withResolvers<ActionResult>();
    removeCassette.mockReturnValueOnce(removal.promise);
    const user = userEvent.setup();
    renderPanel({ cassettes: [cassette(FIRST), cassette(SECOND)] });

    const remove = at(screen.getAllByRole("button", { name: "Delete" }), 0);
    remove.focus();
    await user.keyboard("{Enter}");
    await disableTakesFocus(remove);

    removal.resolve({ success: true });

    // The button that started it has left the DOM with its row, so the
    // destination is the label above the list rather than <body>.
    await waitFor(() => expect(document.activeElement).toBe(cassettesLabel()));
    expect(remove.isConnected).toBe(false);
  });

  it("boundary, the delete fails: hands that row's Delete its place back", async () => {
    const removal = Promise.withResolvers<ActionResult>();
    removeCassette.mockReturnValueOnce(removal.promise);
    const user = userEvent.setup();
    renderPanel();

    const remove = screen.getByRole("button", { name: "Delete" });
    remove.focus();
    await user.keyboard("{Enter}");
    await disableTakesFocus(remove);

    removal.reject(new Error("EACCES"));

    await waitFor(() => expect(document.activeElement).toBe(remove));
    expect(describedBy(remove)).toBe(message());
  });

  it("boundary, the developer moved on while the action ran: leaves the focus they chose alone", async () => {
    const toggle = Promise.withResolvers<ActionResult>();
    updateCassetteStrict.mockReturnValueOnce(toggle.promise);
    const user = userEvent.setup();
    renderPanel({
      alongside: <button type="button">Elsewhere</button>,
    });

    const strict = strictSwitch();
    strict.focus();
    await user.keyboard(" ");
    await disableTakesFocus(strict);
    // Every control in the panel is disabled while the action runs, so the
    // next Tab leaves it. Reclaiming focus from there would be the same bug
    // pointing the other way (the sandbox switcher's rule, #274).
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();

    toggle.resolve({ success: true });

    // The re-enabled control is the settled transition: the checkbox was
    // already on optimistically, so waiting on that would end the test
    // before the restore could have run at all.
    await waitFor(() => expect(strict.matches(":disabled")).toBe(false));
    // That commit can reach the DOM before the restore effect on
    // `isPending` runs (#743). Flush it, so the assertion checks the
    // effect's decision and not the moment before it.
    await act(async () => {});
    expect(document.activeElement).toBe(elsewhere);
    expect((strict as HTMLInputElement).checked).toBe(true);
  });
});

describe("the cassette panel's action status region", () => {
  it("names the change that landed, and replaces it when the next one does", async () => {
    updateCassetteMode.mockResolvedValueOnce({ success: true, session: null });
    updateCassetteStrict.mockResolvedValueOnce({ success: true });
    renderPanel();

    fireEvent.click(radio(/^Replay/));
    await waitFor(() =>
      expect(status().textContent).toBe("Cassette mode is Replay."),
    );

    fireEvent.click(strictSwitch());

    await waitFor(() =>
      expect(status().textContent).toBe("Strict replay is on."),
    );
  });

  it("boundary, the delete succeeded: names it, after the row that carried it has gone", async () => {
    removeCassette.mockResolvedValueOnce({ success: true });
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(status().textContent).toBe(`Deleted cassette ${FIRST}.`),
    );
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("boundary, the action failed: leaves it to the alert rather than saying it twice", async () => {
    updateCassetteMode.mockResolvedValueOnce({ success: true, session: null });
    updateCassetteStrict.mockRejectedValueOnce(new Error("Failed to fetch"));
    renderPanel();

    fireEvent.click(radio(/^Replay/));
    await waitFor(() =>
      expect(status().textContent).toBe("Cassette mode is Replay."),
    );

    fireEvent.click(strictSwitch());

    await waitFor(() => expect(message().textContent).toBe(STRICT_FAILED));
    // The polite region is emptied rather than filled: a failure already
    // announces itself assertively, and two regions saying it is worse than
    // one saying it once.
    expect(status().textContent).toBe("");
  });
});

describe("the cassette panel's unreadable row (#254)", () => {
  const BROKEN = "2026-09-15T11-00-00.json";

  it("names the entry with the word and a next step, never a dash, and offers Delete", () => {
    renderPanel({ cassettes: [unreadable(BROKEN)] });

    const row = screen.getByText(BROKEN).closest("li");
    if (!row) throw new Error("expected a row for the unreadable entry");
    // The word carries the meaning; the detail line is not a dash standing in
    // for a value the entry does not have.
    const note = within(row).getByText(/^Unreadable:/);
    expect(note.textContent).toContain(
      "Unreadable: it points at a file that is not there",
    );
    // Scoped to the NOTE, and banning all three dash characters ANYWHERE in
    // it (#254 review round 3). The two earlier versions of this assertion
    // could not fail: `queryByText("-")` matched hyphen-minus only, and the
    // `$`-anchored form was measured against `row.textContent`, which always
    // ends in "Delete", so no dash could ever sit at the end of it. The note
    // is the string that stands where a healthy cassette prints its exchange
    // count and size, so it is the string that must not fall back to a dash.
    expect(note.textContent ?? "").not.toMatch(/[-\u2013\u2014]/);
    // The same control a healthy cassette has, so the developer can delete the
    // file that broke replay from the one surface that used to hide it.
    expect(within(row).getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  it("deletes it and announces the removal in the unreadable-entry words", async () => {
    removeCassette.mockResolvedValueOnce({ success: true });
    renderPanel({ cassettes: [unreadable(BROKEN)] });

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(status().textContent).toBe(`Deleted unreadable entry ${BROKEN}.`),
    );
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });
});
