/**
 * `components/layout/header/sandbox-switcher` — the header control that says
 * which sandbox app PayPal Emulator is authenticated as and changes it (#274 phase 4).
 *
 * The contract worth defending here is the part a screen-reader or keyboard
 * user meets, which no server-side test can see: the menu roles, which row is
 * announced as the chosen one, the arrow keys and Escape, and the fact that
 * choosing a row calls the ONE activate action rather than a second copy of
 * its logic. Plus the two distinctions that are easy to lose in a refactor —
 * a profile PayPal refused must not read as verified, and a sandbox added from
 * the header must not move the offline/sandbox choice.
 *
 * `@/app/actions/credentials` is mocked because it is the seam: switching IS
 * `switchCredentialProfile(id)` and adding IS `saveCredentialProfile(...)`, so
 * asserting the calls is asserting the contract. The components are real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UserEvent } from "@testing-library/user-event";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { SandboxSwitcher } from "@/components/layout/header/sandbox-switcher";
import {
  ERROR_REGION,
  SUCCESS_REGION,
  ToastProvider,
} from "@/components/ui/toast";

const actions = vi.hoisted(() => ({
  switchCredentialProfile: vi.fn(async (_id: string) => ({
    success: true as const,
    profileId: _id,
  })),
  // Typed loosely on purpose: what this test asserts about the argument is
  // the ONE field the header owns — that it does not claim the data source.
  saveCredentialProfile: vi.fn(async (_input: Record<string, unknown>) => ({
    success: true as const,
    profileId: "third",
    appId: "APP-THIRD",
  })),
}));
vi.mock("@/app/actions/credentials", () => actions);

function summary(
  over: Partial<CredentialProfileSummary> & { id: string },
): CredentialProfileSummary {
  return {
    label: over.id,
    maskedClientId: "AeA1QI••••••••4242",
    active: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    appId: null,
    lastTestedAt: null,
    lastTestOk: false,
    notes: null,
    accountEmail: null,
    ...over,
  };
}

/** One of each verification state, which is the whole point of the list. */
const ALL = [
  summary({
    id: "marketplace",
    label: "Marketplace sandbox",
    active: true,
    appId: "APP-80W284485P519543T",
    lastTestedAt: "2026-03-17T14:23:45.000Z",
    lastTestOk: true,
    notes: "Subscriptions only",
    accountEmail: "sb-buyer@business.example.com",
  }),
  summary({
    id: "checkout",
    label: "Checkout sandbox",
    maskedClientId: "AbXyZ9••••••••9999",
  }),
  summary({
    id: "rotated",
    label: "Rotated app",
    maskedClientId: "AcRefu••••••••5555",
    appId: "APP-80W284485P519999X",
    lastTestedAt: "2026-04-02T09:10:11.000Z",
    lastTestOk: false,
  }),
];

const face = () => screen.getByRole("button", { name: /^Sandbox app:/ });
const menu = () => screen.getByRole("menu", { name: "Sandbox apps" });
const closedMenu = () => screen.queryByRole("menu", { name: "Sandbox apps" });
const row = (name: RegExp) => screen.getByRole("menuitemradio", { name });
const addItem = () => screen.getByRole("menuitem", { name: "Add sandbox app" });

/** The row box: the menu item PLUS the identity block it describes. */
const rowBox = (id: string) =>
  document.querySelector<HTMLElement>(`[data-profile-id="${id}"]`)!;

/**
 * A switch held open, so the test can move the developer on before it
 * resolves. Every focus bug in this file lives in that window: the tunnel
 * handover runs inside `switchCredentialProfile`, so it is a real second or
 * two of a live page.
 */
function deferredSwitch() {
  let settle!: (result: { success: boolean; error?: string }) => void;
  const pending = new Promise<{ success: boolean; error?: string }>((res) => {
    settle = res;
  });
  actions.switchCredentialProfile.mockReturnValueOnce(pending as never);
  return async (result: { success: boolean; error?: string }) => {
    await act(async () => {
      settle(result);
      await pending;
    });
  };
}

/**
 * The switcher as the header mounts it: under the toast host, which is where
 * a refusal goes when it arrives with the menu already closed.
 *
 * `offline` defaults to false — the mode most of this file is about, where a
 * switch is answered by the revalidated dashboard. The offline cases pass it,
 * because there the panel and a receipt are the only answer the developer
 * gets (sandbox-switcher.tsx).
 *
 * A case with NO profiles has to pass it too. `envForDataSource`
 * (lib/state-store.ts) resolves offline before it reads the active profile,
 * so an empty list is always offline and `profiles: [], offline: false` is a
 * pair the layout cannot hand this component — the combination this default
 * quietly produced, which is why the empty panel could grow a second note
 * nobody noticed.
 */
function renderSwitcher(
  profiles: CredentialProfileSummary[],
  mode: { offline?: boolean; offlinePinned?: boolean } = {},
) {
  const { offline = false, offlinePinned = false } = mode;
  const view = render(
    <ToastProvider>
      <SandboxSwitcher
        profiles={profiles}
        offline={offline}
        offlinePinned={offlinePinned}
      />
      {/* Somewhere else to put the focus, which is the whole subject of the
          "a switch that resolves late" tests. */}
      <input aria-label="Elsewhere" />
    </ToastProvider>,
  );
  return {
    ...view,
    /** A re-render with a fresh array, as the SSE `router.refresh()` gives. */
    refresh: (next: CredentialProfileSummary[] = profiles) =>
      view.rerender(
        <ToastProvider>
          <SandboxSwitcher
            profiles={next.map((p) => ({ ...p }))}
            offline={offline}
            offlinePinned={offlinePinned}
          />
          <input aria-label="Elsewhere" />
        </ToastProvider>,
      ),
  };
}

/** The block a row points its `aria-describedby` at: the identity table. */
const detailsOf = (item: HTMLElement) =>
  document.getElementById(item.getAttribute("aria-describedby") ?? "")!;

/**
 * The header "+" all the way through: open the sheet, fill the shared form
 * with a pair PayPal's own shape check accepts, submit. The NAME is the
 * argument because it is what a save has to be able to report — the profile
 * it stores is activated, and offline the receipt is the only thing that says
 * so.
 */
async function addFromSheet(user: UserEvent, label: string) {
  await user.click(screen.getByRole("button", { name: "Add a sandbox app" }));
  const form = within(
    screen.getByRole("dialog", { name: "Add a sandbox app" }),
  ).getByTestId("credential-profile-form");
  await user.type(within(form).getByLabelText("Name"), label);
  await user.type(
    within(form).getByLabelText("Client ID"),
    `AeThird${"0".repeat(64)}7777`,
  );
  await user.type(
    within(form).getByLabelText("Secret"),
    `EThirdSecret${"0".repeat(58)}8888`,
  );
  await user.click(
    within(form).getByRole("button", { name: "Add sandbox app" }),
  );
}

beforeEach(() => {
  actions.switchCredentialProfile.mockClear();
  actions.saveCredentialProfile.mockClear();
});

describe("SandboxSwitcher", () => {
  it("names the active app and its verified state on the face", () => {
    renderSwitcher(ALL);

    expect(face().getAttribute("aria-label")).toBe(
      "Sandbox app: Marketplace sandbox, credentials verified with PayPal. Choose a sandbox app.",
    );
    expect(face().getAttribute("aria-expanded")).toBe("false");
    expect(face().getAttribute("aria-haspopup")).toBe("menu");
    // The label is on screen, not only in the accessible name: this chip is
    // how a developer answers "which app am I" at a glance.
    expect(face().textContent).toContain("Marketplace sandbox");
  });

  it("lists every profile's identity, with the active one announced as chosen", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());

    const rows = within(menu()).getAllByRole("menuitemradio");
    expect(rows.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    expect(rows[0]!.getAttribute("aria-label")).toBe(
      "Use sandbox app Marketplace sandbox, credentials verified with PayPal",
    );

    // Label, masked client id, app_id, verified time, account and notes — the
    // row's short name plus the description it points at.
    const details = detailsOf(rows[0]!).textContent ?? "";
    expect(details).toContain("AeA1QI••••••••4242");
    expect(details).toContain("APP-80W284485P519543T");
    expect(details).toMatch(/Credentials verifiedyes, Mar 17, 2026/);
    expect(details).toContain("sb-buyer@business.example.com");
    expect(details).toContain("Subscriptions only");
  });

  it("keeps a refused profile and an untested one out of the verified state", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());

    const rows = within(menu()).getAllByRole("menuitemradio");
    // An untested profile was never asked; a rotated secret was asked and
    // refused. Neither may read as proven, and they are not each other.
    expect(rows[1]!.getAttribute("aria-label")).toBe(
      "Use sandbox app Checkout sandbox, credentials not verified yet",
    );
    expect(rows[2]!.getAttribute("aria-label")).toBe(
      "Use sandbox app Rotated app, credentials refused by PayPal",
    );

    const verified = (item: HTMLElement) =>
      detailsOf(item).querySelectorAll("dd")[1]!;
    expect(verified(rows[0]!).className).toContain("text-green-400");
    expect(verified(rows[1]!).textContent).toBe("never");
    expect(verified(rows[1]!).className).toContain("text-amber-400");
    expect(verified(rows[2]!).textContent).toMatch(/^failed,/);
    expect(verified(rows[2]!).className).toContain("text-red-400");
  });

  it("switches through the existing activate action, then closes", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    expect(actions.switchCredentialProfile).toHaveBeenCalledTimes(1);
    expect(actions.switchCredentialProfile).toHaveBeenCalledWith("rotated");
    // The action revalidates the dashboard itself, so the menu's job is done:
    // it closes and gives the focus back.
    await waitFor(() => expect(closedMenu()).toBeNull());
    expect(document.activeElement).toBe(face());
  });

  it("does not re-activate the app already in use", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Marketplace sandbox/));

    // Re-running the action would throw away a perfectly good token.
    expect(actions.switchCredentialProfile).not.toHaveBeenCalled();
    expect(closedMenu()).toBeNull();
  });

  it("names the refused profile in a refusal the menu itself does not own", async () => {
    actions.switchCredentialProfile.mockResolvedValueOnce({
      success: false,
      error: 'No credential profile named "rotated".',
    } as never);
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // The menu stays open: a failure the developer cannot see is a menu that
    // silently did nothing. The message NAMES the app it was refused for —
    // at the foot of the panel it was 260px from the choice that raised it
    // and off screen entirely once the list was long enough to scroll, and
    // inside the row it was a `role="alert"` the `role="menu"` owned (axe:
    // aria-required-children, critical).
    const alert = await within(screen.getByTestId("sandbox-menu")).findByRole(
      "alert",
    );
    expect(alert.textContent).toBe(
      'Rotated app: No credential profile named "rotated".',
    );
    // Outside the menu widget, and outside the row: a menu may own nothing
    // but menu items.
    expect(menu().contains(alert)).toBe(false);
    expect(rowBox("rotated").contains(alert)).toBe(false);
    expect(closedMenu()).not.toBeNull();
    // Not duplicated into the toast host: the developer is looking at the
    // panel.
    expect(
      within(screen.getByRole("alert", { name: ERROR_REGION })).queryByText(
        /No credential profile named/,
      ),
    ).toBeNull();
  });

  it("still names the refused profile after its row has left the list", async () => {
    const settle = deferredSwitch();
    const user = userEvent.setup();
    const { refresh } = renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // What refuses a switch, nearly always: the profile was deleted in
    // another tab. That delete broadcasts a refresh, so the row is gone from
    // the list before the answer arrives — a message that looked the name up
    // at that moment would name nothing, which is the whole reason the label
    // is captured at the click.
    await act(async () => refresh([ALL[0]!, ALL[1]!]));
    await settle({
      success: false,
      error: 'No credential profile named "rotated".',
    });

    expect(
      within(screen.getByTestId("sandbox-menu")).getByRole("alert").textContent,
    ).toBe('Rotated app: No credential profile named "rotated".');
  });

  it("is operable from the keyboard: ArrowDown opens, arrows move, Escape returns", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);

    face().focus();
    await user.keyboard("{ArrowDown}");
    // An open menu owns the focus, so the arrows have something to move.
    expect(document.activeElement).toBe(row(/Marketplace sandbox/));

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row(/Checkout sandbox/));
    await user.keyboard("{ArrowUp}{ArrowUp}");
    // Wrapping upward off the first row lands on the "+", the last item.
    expect(document.activeElement).toBe(addItem());
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(addItem());
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(row(/Marketplace sandbox/));

    await user.keyboard("{Escape}");
    expect(closedMenu()).toBeNull();
    expect(document.activeElement).toBe(face());
  });

  it("opens the menu on the last row for ArrowUp", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);

    face().focus();
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(addItem());
  });

  it("adds a sandbox from the sheet without moving the data source", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);

    // The "+" beside the face: the control every "add a sandbox with + in the
    // header" sentence in the app points at.
    await user.click(screen.getByRole("button", { name: "Add a sandbox app" }));
    const sheet = screen.getByRole("dialog", { name: "Add a sandbox app" });
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(
      within(sheet).getByRole("button", { name: "Close add sandbox app" }),
    );

    // The shared form, not a copy of it.
    const form = within(sheet).getByTestId("credential-profile-form");
    await user.type(within(form).getByLabelText("Name"), "Third sandbox");
    await user.type(
      within(form).getByLabelText("Client ID"),
      `AeThird${"0".repeat(64)}7777`,
    );
    await user.type(
      within(form).getByLabelText("Secret"),
      `EThirdSecret${"0".repeat(58)}8888`,
    );
    await user.click(
      within(form).getByRole("button", { name: "Add sandbox app" }),
    );

    expect(actions.saveCredentialProfile).toHaveBeenCalledTimes(1);
    // A profile added from the header ACTIVATES; it does not decide for the
    // developer whether PayPal Emulator is reading offline or sandbox data.
    expect(actions.saveCredentialProfile.mock.calls[0]![0]).toMatchObject({
      label: "Third sandbox",
      activateAsDataSource: false,
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Add a sandbox app" }),
      ).toBeNull(),
    );
  });

  it("closes the sheet on Escape and hands focus back", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);

    const add = screen.getByRole("button", { name: "Add a sandbox app" });
    await user.click(add);
    expect(
      screen.queryByRole("dialog", { name: "Add a sandbox app" }),
    ).not.toBeNull();

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Add a sandbox app" }),
    ).toBeNull();
    expect(document.activeElement).toBe(add);
  });

  it("hands focus back to the face when the sheet was opened from the menu", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);

    // The keyboard route to the form: open the menu, walk to the "+" row,
    // Enter. That row is unmounted by the same click that opens the sheet, so
    // the sheet's "focus whatever was focused before" had a detached node to
    // hand focus back to and Escape dropped the user on <body> — at the top
    // of the document, with the menu they came from gone.
    face().focus();
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(addItem());
    await user.keyboard("{Enter}");

    const sheet = screen.getByRole("dialog", { name: "Add a sandbox app" });
    expect(document.activeElement).toBe(
      within(sheet).getByRole("button", { name: "Close add sandbox app" }),
    );

    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Add a sandbox app" }),
    ).toBeNull();
    expect(document.activeElement).toBe(face());
  });

  it("says so with nothing stored, and offers only the +", async () => {
    const user = userEvent.setup();
    // Offline, because nothing else is possible: `envForDataSource` answers
    // offline before it reads the active profile, so an empty list has no
    // sandbox-mode counterpart.
    renderSwitcher([], { offline: true });

    // Nothing to choose between, so the name says what the control does: the
    // menu it opens offers the "+" and nothing else.
    expect(face().getAttribute("aria-label")).toBe(
      "Sandbox app: None stored. Add one.",
    );
    await user.click(face());

    expect(within(menu()).queryAllByRole("menuitemradio")).toHaveLength(0);
    // The sentence lives on the panel around the menu: a paragraph a menu
    // OWNS is a child assistive technology has no rule for.
    const panel = screen.getByTestId("sandbox-menu");
    expect(panel.textContent).toContain("No sandbox app stored");
    // Reachable in focus mode as well as browse mode: the menu opens with
    // focus on the "+", where a sibling <p> outside the widget is never
    // announced, so the panel's sentence is the menu's DESCRIPTION.
    expect(
      document.getElementById(menu().getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toContain("No sandbox app stored");
    expect(menu().getAttribute("aria-label")).toBe("Sandbox apps");
    // And it is the ONLY note. The offline note is about which app a later
    // sync authenticates as, which is not a question an empty list can ask:
    // two paragraphs, one of them naming a control the sync menu calls
    // "Reload samples" in this state, and nothing to choose between.
    expect(within(panel).queryByText(/Choosing an app/)).toBeNull();
    expect(
      within(panel).queryByText(/Switch to PayPal sandbox & sync/),
    ).toBeNull();
    expect(within(menu()).getAllByRole("menuitem")).toHaveLength(1);
    expect(document.activeElement).toBe(addItem());
  });

  it("selects a profile from anywhere on its row, not just the top strip", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());

    // The identity block under the name — measured at 172 of a 204px row on a
    // Pixel 7, and inert. Tapping the middle of a profile did nothing while
    // the chip and the "+" beside it were both 44×44.
    await user.click(detailsOf(row(/Rotated app/)));

    expect(actions.switchCredentialProfile).toHaveBeenCalledTimes(1);
    expect(actions.switchCredentialProfile).toHaveBeenCalledWith("rotated");
  });

  it("switches once when the row's own button is pressed", async () => {
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // The row forwards clicks to the same handler the button calls, so a
    // press on the button must not count twice.
    expect(actions.switchCredentialProfile).toHaveBeenCalledTimes(1);
  });

  it("annotates the trust mark during a switch instead of replacing it", async () => {
    const settle = deferredSwitch();
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // "✗…", not "…": the state being switched to is the one thing worth
    // reading twice, and it disappeared exactly when it mattered.
    expect(rowBox("rotated").textContent).toContain("✗…");
    await settle({ success: true });
  });

  it("keeps the arrow keys working when the list shrinks under an open menu", async () => {
    const user = userEvent.setup();
    const { refresh } = renderSwitcher(ALL);

    face().focus();
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(addItem());

    // Another tab deletes a profile; the SSE refresh re-renders the open menu
    // with a shorter list. Unclamped, focus sat on index 3 of a 2-item menu:
    // nothing carried tabIndex 0 and ArrowDown walked the number past the end
    // while the focus never moved.
    await act(async () => refresh(ALL.slice(0, 2)));
    expect(document.activeElement).toBe(addItem());

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row(/Marketplace sandbox/));
  });

  it("scrolls the whole row into view as the arrows move, not just its button", async () => {
    const scrolled: Element[] = [];
    const scrollIntoView = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this);
      });
    const nativeFocus = HTMLElement.prototype.focus;
    const focusCalls: { target: HTMLElement; options?: FocusOptions }[] = [];
    const focus = vi
      .spyOn(HTMLElement.prototype, "focus")
      .mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
        focusCalls.push({ target: this, options });
        nativeFocus.call(this, options);
      });
    try {
      const user = userEvent.setup();
      renderSwitcher(ALL);

      face().focus();
      await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
      const item = row(/Rotated app/);
      expect(document.activeElement).toBe(item);

      // The ROW, not the 32px button strip at the top of it. `focus()` scrolls
      // the minimum that reveals the CONTROL, so in a capped panel 104px of
      // the identity block the row's own `aria-describedby` is reading out
      // stayed below the fold — the developer heard an app described and saw
      // none of it.
      expect(scrolled.at(-1)).toBe(rowBox("rotated"));
      // And the browser's own scroll is suppressed, or it would have yanked
      // the button to the edge before this could place the row.
      expect(
        focusCalls.filter((call) => call.target === item).at(-1)?.options,
      ).toEqual({ preventScroll: true });
    } finally {
      focus.mockRestore();
      scrollIntoView.mockRestore();
    }
  });

  it("keeps focus in the menu when the focused row is deleted from another tab", async () => {
    const user = userEvent.setup();
    const { refresh } = renderSwitcher(ALL);

    face().focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(row(/Checkout sandbox/));

    // Another tab forgets that exact profile. The clamp cannot see it: index 1
    // is still a row, so the NUMBER does not change — and keyed on the number
    // alone the focus effect never re-ran, the unmounted button's focus fell
    // to <body>, and the arrows were dead until a click, Tab or Escape.
    await act(async () => refresh([ALL[0]!, ALL[2]!]));

    expect(document.activeElement).not.toBe(document.body);
    const survivor = row(/Rotated app/);
    expect(document.activeElement).toBe(survivor);
    // The tab stop came with it: a menu whose focus and `tabIndex 0` disagree
    // sends the next Tab somewhere the developer is not looking.
    expect(survivor.getAttribute("tabindex")).toBe("0");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(addItem());
  });

  it("keeps the focus and the tab stop on one row when a row above it goes", async () => {
    const user = userEvent.setup();
    const { refresh } = renderSwitcher(ALL);

    face().focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(row(/Checkout sandbox/));

    // Row 0 deleted, so every row below it shifts up one. The focused element
    // survived at index 0 while `tabIndex 0` stayed on index 1: the two
    // disagreed, and ArrowDown steps from the NUMBER, so it skipped the row
    // the developer could see the ring on.
    await act(async () => refresh([ALL[1]!, ALL[2]!]));

    const focused = row(/Rotated app/);
    expect(document.activeElement).toBe(focused);
    expect(focused.getAttribute("tabindex")).toBe("0");
    expect(row(/Checkout sandbox/).getAttribute("tabindex")).toBe("-1");
  });

  it("leaves the typing alone when the header re-renders under an open sheet", async () => {
    const user = userEvent.setup();
    const { refresh } = renderSwitcher(ALL);

    await user.click(screen.getByRole("button", { name: "Add a sandbox app" }));
    const sheet = screen.getByRole("dialog", { name: "Add a sandbox app" });
    const name = within(sheet).getByLabelText("Name");
    await user.click(name);
    await user.type(name, "Half typed");

    // One SSE `router.refresh()` — an emulated delivery, a tunnel delivery, a
    // broadcast from another tab. The sheet's focus effect used to re-run on
    // it, landing focus on "Close add sandbox", so the developer's next Enter
    // closed the sheet and threw the form away.
    await act(async () => refresh());

    expect(document.activeElement).toBe(name);
    expect((name as HTMLInputElement).value).toBe("Half typed");
    await user.keyboard("{Enter}");
    expect(
      screen.queryByRole("dialog", { name: "Add a sandbox app" }),
    ).not.toBeNull();
  });

  it("does not pull focus out of the sheet when a switch resolves late", async () => {
    const settle = deferredSwitch();
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // The switch runs the tunnel handover before it returns, so the developer
    // has time to give up on it and add a sandbox instead.
    await user.click(screen.getByRole("button", { name: "Add a sandbox app" }));
    const sheet = screen.getByRole("dialog", { name: "Add a sandbox app" });
    const name = within(sheet).getByLabelText("Name");
    await user.click(name);
    await user.type(name, "Typed while switching");

    await settle({ success: true });

    expect(document.activeElement).toBe(name);
    expect(
      screen.queryByRole("dialog", { name: "Add a sandbox app" }),
    ).not.toBeNull();
  });

  it("does not yank focus back to the chip when the menu has been left behind", async () => {
    const settle = deferredSwitch();
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // Clicking away closes the menu; the switch is still in flight.
    const elsewhere = screen.getByLabelText("Elsewhere");
    await user.click(elsewhere);
    expect(closedMenu()).toBeNull();

    await settle({ success: true });

    expect(document.activeElement).toBe(elsewhere);
  });

  it("announces a refusal that lands after the menu closed", async () => {
    const settle = deferredSwitch();
    const user = userEvent.setup();
    renderSwitcher(ALL);
    await user.click(face());
    await user.click(row(/Rotated app/));
    await user.keyboard("{Escape}");
    expect(closedMenu()).toBeNull();

    await settle({
      success: false,
      error: 'No credential profile named "rotated".',
    });

    // Nowhere to put it inline, so it goes to the toast host. Dropped, the
    // chip went on naming the old app and the switch had silently not
    // happened.
    expect(
      within(screen.getByRole("alert", { name: ERROR_REGION })).getByText(
        /No credential profile named "rotated"\./,
      ),
    ).not.toBeNull();
  });

  /**
   * Offline the mode resolver answers before it reads the active profile
   * (`envForDataSource` in lib/state-store.ts) and `getPayPalToken` sends the
   * emulator's placeholder pair, so a switch changes which app a LATER sync
   * authenticates as and nothing that is on screen. The dashboard cannot
   * confirm it, which is what made this control look broken and what #274
   * phase 5 proposed to fix by merging it with the sidebar's environment
   * toggle — at the cost of the state a developer with no PayPal account
   * starts in. These are the two answers that replaced that merge.
   */
  describe("offline, where a switch changes nothing on screen", () => {
    it("says what choosing an app will mean before the click", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL, { offline: true });

      await user.click(face());

      // Outside the `role="menu"`, which may own nothing but menu items —
      // and it has to carry BOTH facts: that this click does not leave the
      // emulator, and where the control that does can be found. Naming the
      // sync action by where it lives matters because offline the sync chip's
      // face reads "Sample data" and the action is only on screen once its
      // chevron menu is open.
      const panel = within(screen.getByTestId("sandbox-menu"));
      expect(
        panel.getByText(/does not leave the local emulator/),
      ).not.toBeNull();
      expect(
        panel.getByText(
          /API target control in the sidebar[\s\S]*Switch to PayPal sandbox & sync/,
        ),
      ).not.toBeNull();
    });

    it("points the menu's description at the note, not its name", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL, { offline: true });

      await user.click(face());

      // The menu opens by FOCUSING a row, and focus mode reads the widget and
      // its items: a sibling <p> outside the `role="menu"` is browse-mode
      // only, so a screen-reader user arrowing this list heard three app
      // names and never what a click would do.
      const described = (menu().getAttribute("aria-describedby") ?? "").split(
        " ",
      );
      expect(described).toHaveLength(1);
      expect(document.getElementById(described[0]!)?.textContent).toMatch(
        /open the sync menu \(top-right\) and click Switch to PayPal sandbox & sync/,
      );
      // Description, not name: swept into the name, the whole paragraph would
      // be announced again every time focus entered the widget.
      expect(menu().getAttribute("aria-label")).toBe("Sandbox apps");
    });

    it("confirms the switch in one sentence, because the dashboard cannot", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL, { offline: true });

      await user.click(face());
      await user.click(row(/^Use sandbox app Checkout sandbox/));

      // Politely announced and self-clearing after a window sized to read ONE
      // sentence (components/ui/toast.tsx), so the receipt is the fact and
      // nothing else: what to press is the panel note's job, and the note is
      // still there to be read when the toast has gone.
      const receipt = await waitFor(() =>
        within(screen.getByRole("status", { name: SUCCESS_REGION })).getByText(
          /authenticate as “Checkout sandbox”/,
        ),
      );
      expect(receipt.textContent).toBe(
        "Saved for PayPal sandbox mode. PayPal Emulator is still using the local " +
          "emulator; it will authenticate as “Checkout sandbox” the next time " +
          "it reaches PayPal.",
      );
      expect(actions.switchCredentialProfile).toHaveBeenCalledWith("checkout");
    });

    it("names the variable when offline is pinned, and offers no way out", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL, { offline: true, offlinePinned: true });

      await user.click(face());
      // No click here can leave offline, so the note must not tell the
      // developer to press a control that will refuse them (switchToSandbox
      // in app/actions/sync.ts refuses with the same fact). The two switch
      // controls are the strings that DISCRIMINATE: the unpinned note sends
      // the developer to them, this one must not.
      const panel = within(screen.getByTestId("sandbox-menu"));
      expect(panel.getByText(/PAYPAL_EMULATOR_OFFLINE=1/)).not.toBeNull();
      expect(panel.queryByText(/Switch to PayPal sandbox & sync/)).toBeNull();
      expect(panel.queryByText(/API target control in the sidebar/)).toBeNull();

      await user.click(row(/^Use sandbox app Checkout sandbox/));

      const receipt = await waitFor(() =>
        within(screen.getByRole("status", { name: SUCCESS_REGION })).getByText(
          /once PAYPAL_EMULATOR_OFFLINE=1 is removed/,
        ),
      );
      expect(receipt.textContent).toBe(
        "Saved. PayPal Emulator will authenticate as “Checkout sandbox” once " +
          "PAYPAL_EMULATOR_OFFLINE=1 is removed. It is still using the local emulator.",
      );
    });

    it("says the mode in the chip's accessible name, not only in the panel", () => {
      renderSwitcher(ALL, { offline: true });

      // A screen-reader user was told which app PayPal Emulator is authenticated as
      // and never that nothing it does reaches PayPal.
      expect(face().getAttribute("aria-label")).toBe(
        "Sandbox app: Marketplace sandbox, not in use, credentials verified " +
          "with PayPal. PayPal Emulator is using the local emulator, and this choice " +
          "is saved for PayPal sandbox mode. Choose a sandbox app.",
      );
    });

    it("stays silent in sandbox mode, where the dashboard is the answer", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL);

      await user.click(face());
      expect(
        within(screen.getByTestId("sandbox-menu")).queryByText(/offline/i),
      ).toBeNull();
      await user.click(row(/^Use sandbox app Checkout sandbox/));

      await waitFor(() =>
        expect(actions.switchCredentialProfile).toHaveBeenCalledWith(
          "checkout",
        ),
      );
      expect(
        screen.queryByRole("status", { name: SUCCESS_REGION })?.textContent ??
          "",
      ).toBe("");
    });

    it("confirms a sandbox added from the sheet, which activates it too", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL, { offline: true });

      await addFromSheet(user, "Third sandbox");

      // The sheet ACTIVATES what it saves (sandbox-sheet.tsx), so offline it
      // repeats the symptom this whole control exists to answer: the chip
      // renames itself, the dashboard goes on rendering offline.db, and
      // nothing says a switch happened. Same sentence as a switch, named
      // after the app the developer just typed.
      const receipt = await waitFor(() =>
        within(screen.getByRole("status", { name: SUCCESS_REGION })).getByText(
          /authenticate as “Third sandbox”/,
        ),
      );
      expect(receipt.textContent).toBe(
        "Saved for PayPal sandbox mode. PayPal Emulator is still using the local " +
          "emulator; it will authenticate as “Third sandbox” the next time it " +
          "reaches PayPal.",
      );
      expect(
        screen.queryByRole("dialog", { name: "Add a sandbox app" }),
      ).toBeNull();
    });

    it("stays silent when a sandbox is added in sandbox mode", async () => {
      const user = userEvent.setup();
      renderSwitcher(ALL);

      await addFromSheet(user, "Third sandbox");

      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Add a sandbox app" }),
        ).toBeNull(),
      );
      // `saveCredentialProfile` revalidates the dashboard, so it re-renders as
      // the new app: a receipt would only repeat what the developer can see.
      expect(
        screen.queryByRole("status", { name: SUCCESS_REGION })?.textContent ??
          "",
      ).toBe("");
    });
  });
});
