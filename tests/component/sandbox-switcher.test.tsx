/**
 * `components/layout/header/sandbox-switcher` — the header control that says
 * which sandbox app Studio is authenticated as and changes it (#274 phase 4).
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
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CredentialProfileSummary } from "@/lib/credential-profiles";
import { SandboxSwitcher } from "@/components/layout/header/sandbox-switcher";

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
    id: "legacy",
    label: "Imported from .env.local",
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

const face = () =>
  screen.getByRole("button", { name: /^Sandbox:|^No sandbox/ });
const menu = () => screen.getByRole("menu", { name: "Sandbox profiles" });
const closedMenu = () =>
  screen.queryByRole("menu", { name: "Sandbox profiles" });
const row = (name: RegExp) => screen.getByRole("menuitemradio", { name });
const addItem = () => screen.getByRole("menuitem", { name: "Add sandbox" });

/** The block a row points its `aria-describedby` at: the identity table. */
const detailsOf = (item: HTMLElement) =>
  document.getElementById(item.getAttribute("aria-describedby") ?? "")!;

beforeEach(() => {
  actions.switchCredentialProfile.mockClear();
  actions.saveCredentialProfile.mockClear();
});

describe("SandboxSwitcher", () => {
  it("names the active app and its verified state on the face", () => {
    render(<SandboxSwitcher profiles={ALL} />);

    expect(face().getAttribute("aria-label")).toBe(
      "Sandbox: Marketplace sandbox, verified with PayPal. Choose a sandbox.",
    );
    expect(face().getAttribute("aria-expanded")).toBe("false");
    expect(face().getAttribute("aria-haspopup")).toBe("menu");
    // The label is on screen, not only in the accessible name: this chip is
    // how a developer answers "which app am I" at a glance.
    expect(face().textContent).toContain("Marketplace sandbox");
  });

  it("lists every profile's identity, with the active one announced as chosen", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);
    await user.click(face());

    const rows = within(menu()).getAllByRole("menuitemradio");
    expect(rows.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    expect(rows[0]!.getAttribute("aria-label")).toBe(
      "Use sandbox Marketplace sandbox, verified with PayPal",
    );

    // Label, masked client id, app_id, verified time, account and notes — the
    // row's short name plus the description it points at.
    const details = detailsOf(rows[0]!).textContent ?? "";
    expect(details).toContain("AeA1QI••••••••4242");
    expect(details).toContain("APP-80W284485P519543T");
    expect(details).toMatch(/Verifiedyes, Mar 17, 2026/);
    expect(details).toContain("sb-buyer@business.example.com");
    expect(details).toContain("Subscriptions only");
  });

  it("keeps a refused profile and an untested one out of the verified state", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);
    await user.click(face());

    const rows = within(menu()).getAllByRole("menuitemradio");
    // A legacy import was never asked; a rotated secret was asked and
    // refused. Neither may read as proven, and they are not each other.
    expect(rows[1]!.getAttribute("aria-label")).toBe(
      "Use sandbox Imported from .env.local, not verified yet",
    );
    expect(rows[2]!.getAttribute("aria-label")).toBe(
      "Use sandbox Rotated app, refused by PayPal",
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
    render(<SandboxSwitcher profiles={ALL} />);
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
    render(<SandboxSwitcher profiles={ALL} />);
    await user.click(face());
    await user.click(row(/Marketplace sandbox/));

    // Re-running the action would throw away a perfectly good token.
    expect(actions.switchCredentialProfile).not.toHaveBeenCalled();
    expect(closedMenu()).toBeNull();
  });

  it("reports a refused switch where the choice was made", async () => {
    actions.switchCredentialProfile.mockResolvedValueOnce({
      success: false,
      error: 'No credential profile named "rotated".',
    } as never);
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);
    await user.click(face());
    await user.click(row(/Rotated app/));

    // The menu stays open: a failure the developer cannot see is a menu that
    // silently did nothing.
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      'No credential profile named "rotated".',
    );
    expect(closedMenu()).not.toBeNull();
  });

  it("is operable from the keyboard: ArrowDown opens, arrows move, Escape returns", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);

    face().focus();
    await user.keyboard("{ArrowDown}");
    // An open menu owns the focus, so the arrows have something to move.
    expect(document.activeElement).toBe(row(/Marketplace sandbox/));

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row(/Imported from/));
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
    render(<SandboxSwitcher profiles={ALL} />);

    face().focus();
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(addItem());
  });

  it("adds a sandbox from the sheet without moving the data source", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);

    // The "+" beside the face: the control every "add a sandbox with + in the
    // header" sentence in the app points at.
    await user.click(screen.getByRole("button", { name: "Add a sandbox" }));
    const sheet = screen.getByRole("dialog", { name: "Add a sandbox" });
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(
      within(sheet).getByRole("button", { name: "Close add sandbox" }),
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
    await user.click(within(form).getByRole("button", { name: "Add sandbox" }));

    expect(actions.saveCredentialProfile).toHaveBeenCalledTimes(1);
    // A profile added from the header ACTIVATES; it does not decide for the
    // developer whether Studio is reading offline or sandbox data.
    expect(actions.saveCredentialProfile.mock.calls[0]![0]).toMatchObject({
      label: "Third sandbox",
      activateAsDataSource: false,
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Add a sandbox" }),
      ).toBeNull(),
    );
  });

  it("closes the sheet on Escape and hands focus back", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);

    const add = screen.getByRole("button", { name: "Add a sandbox" });
    await user.click(add);
    expect(
      screen.queryByRole("dialog", { name: "Add a sandbox" }),
    ).not.toBeNull();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Add a sandbox" })).toBeNull();
    expect(document.activeElement).toBe(add);
  });

  it("hands focus back to the face when the sheet was opened from the menu", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={ALL} />);

    // The keyboard route to the form: open the menu, walk to the "+" row,
    // Enter. That row is unmounted by the same click that opens the sheet, so
    // the sheet's "focus whatever was focused before" had a detached node to
    // hand focus back to and Escape dropped the user on <body> — at the top
    // of the document, with the menu they came from gone.
    face().focus();
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(addItem());
    await user.keyboard("{Enter}");

    const sheet = screen.getByRole("dialog", { name: "Add a sandbox" });
    expect(document.activeElement).toBe(
      within(sheet).getByRole("button", { name: "Close add sandbox" }),
    );

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Add a sandbox" })).toBeNull();
    expect(document.activeElement).toBe(face());
  });

  it("says so with nothing stored, and offers only the +", async () => {
    const user = userEvent.setup();
    render(<SandboxSwitcher profiles={[]} />);

    expect(face().getAttribute("aria-label")).toBe(
      "No sandbox stored. Choose a sandbox.",
    );
    await user.click(face());

    expect(within(menu()).queryAllByRole("menuitemradio")).toHaveLength(0);
    // The sentence lives on the panel around the menu: a paragraph a menu
    // OWNS is a child assistive technology has no rule for.
    expect(screen.getByTestId("sandbox-menu").textContent).toContain(
      "No sandbox stored",
    );
    expect(within(menu()).getAllByRole("menuitem")).toHaveLength(1);
    expect(document.activeElement).toBe(addItem());
  });
});
