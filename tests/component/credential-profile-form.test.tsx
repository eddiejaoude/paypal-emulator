/**
 * `components/dashboard/credential-profile-form` — the one add-a-sandbox form
 * the setup wizard, the header sheet and Settings > Sandbox all mount (#843).
 *
 * The contract defended here is the part a keyboard or screen-reader user
 * meets: the submit button is never disabled for a field problem, pressing it
 * with one names the problem on that field and moves focus there, and every
 * hint under a field is that field's accessible description, so what is on
 * screen is what is read on focus.
 *
 * `@/app/actions/credentials` is mocked because it is the seam: saving IS
 * `saveCredentialProfile(...)`, so asserting the call (or its absence) is
 * asserting whether the form let a save through.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UserEvent } from "@testing-library/user-event";
import { CredentialProfileForm } from "@/components/dashboard/credential-profile-form";
import { MAX_PROFILE_LABEL } from "@/lib/setup-credentials";

const actions = vi.hoisted(() => ({
  saveCredentialProfile: vi.fn(
    async (
      _input: Record<string, unknown>,
    ): Promise<{
      success: boolean;
      error?: string;
      profileId?: string;
      appId?: string;
    }> => ({ success: true, profileId: "marketplace", appId: "APP-1" }),
  ),
}));
vi.mock("@/app/actions/credentials", () => actions);

/** 80 unbroken characters each, so the shape hints have nothing to say. */
const CLIENT_ID = `AeFormClientId${"0".repeat(62)}7890`;
const SECRET = `EFormSecret${"0".repeat(65)}1234`;

const NAME_HINT =
  "Yours to choose. PayPal cannot tell PayPal Emulator the app's name, so this is how you will recognize it in the switcher.";
const CLIENT_ID_HINT =
  "From the Sandbox tab of your app at developer.paypal.com, not the Live tab.";
const SECRET_HINT =
  "Stored in PayPal Emulator's own data directory, readable only by you. Never sent anywhere except PayPal.";
const NAME_MISSING =
  "Give this sandbox a name so you can tell it from the next one.";
const CLIENT_ID_SHORT =
  "That looks too short: a PayPal Client ID is around 80 characters.";
const SECRET_SPACE =
  "That contains a space: a PayPal Client Secret is one unbroken string, so the paste probably picked up extra text.";
const EMAIL_HINT =
  "The business sandbox account this app belongs to, shown on the Sandboxes page. Buyers approve orders with the personal sandbox account, not this one.";

const nameField = () => screen.getByLabelText<HTMLInputElement>("Name");
const clientIdField = () => screen.getByLabelText("Client ID");
const secretField = () => screen.getByLabelText("Secret");
const emailField = () =>
  screen.getByLabelText<HTMLInputElement>("Sandbox account email (optional)");
const submitButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Add sandbox app" });

/**
 * The accessible description from `aria-describedby`, the only source this
 * form uses: the referenced elements' text, joined and whitespace-collapsed.
 * Read this way rather than through `getByRole({ description })` because the
 * Secret field is a password input, which has no role to query by.
 */
function descriptionOf(element: HTMLElement): string {
  return (element.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fill(
  user: UserEvent,
  values: { name?: string; clientId?: string; secret?: string },
) {
  if (values.name) await user.type(nameField(), values.name);
  if (values.clientId) await user.type(clientIdField(), values.clientId);
  if (values.secret) await user.type(secretField(), values.secret);
}

beforeEach(() => actions.saveCredentialProfile.mockClear());

describe("CredentialProfileForm", () => {
  it("happy path, no props: the roomy form focuses Name on mount", () => {
    render(<CredentialProfileForm />);
    expect(document.activeElement).toBe(nameField());
  });

  it.each([
    [
      "autoFocus={false}",
      <CredentialProfileForm key="off" autoFocus={false} />,
    ],
    ["dense", <CredentialProfileForm key="dense" dense />],
  ])("boundary, %s: Name is not focused on mount", (_, form) => {
    render(form);
    expect(document.activeElement).not.toBe(nameField());
  });

  it("happy path: a valid name, client ID and secret submit once, trimmed", async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(<CredentialProfileForm onSaved={onSaved} />);

    await fill(user, {
      name: "  Marketplace sandbox  ",
      clientId: ` ${CLIENT_ID} `,
      secret: `${SECRET}  `,
    });
    await user.click(submitButton());

    expect(actions.saveCredentialProfile).toHaveBeenCalledTimes(1);
    expect(actions.saveCredentialProfile.mock.calls[0]![0]).toEqual({
      label: "Marketplace sandbox",
      clientId: CLIENT_ID,
      secret: SECRET,
      notes: undefined,
      accountEmail: undefined,
      activateAsDataSource: false,
    });
    await vi.waitFor(() =>
      expect(onSaved).toHaveBeenCalledWith({
        profileId: "marketplace",
        appId: "APP-1",
        label: "Marketplace sandbox",
      }),
    );
  });

  it.each([
    ["empty", "", undefined],
    ["whitespace only", "   ", undefined],
    [
      "filled in",
      "  sb-47ktz@business.example.com ",
      "sb-47ktz@business.example.com",
    ],
  ])(
    "the optional account email, %s: the save goes through, and only a real address is sent",
    async (_case, typed, sent) => {
      // PayPal Emulator only stores and shows this address (#1029), so no value of it
      // may stop a save. Blank and whitespace are absent, not "", as for
      // notes: the identity card renders it whenever it is non-null.
      const user = userEvent.setup();
      const onSaved = vi.fn();
      render(<CredentialProfileForm onSaved={onSaved} />);
      await fill(user, {
        name: "Marketplace sandbox",
        clientId: CLIENT_ID,
        secret: SECRET,
      });
      if (typed) await user.type(emailField(), typed);
      await user.click(submitButton());

      expect(actions.saveCredentialProfile).toHaveBeenCalledTimes(1);
      expect(actions.saveCredentialProfile.mock.calls[0]![0]).toMatchObject({
        accountEmail: sent,
      });
      await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    },
  );

  it.each([
    ["an empty name", ""],
    ["a whitespace-only name", "   "],
  ])(
    "boundary, %s: the Name field says why, is invalid, takes focus, and nothing is sent",
    async (_case, name) => {
      const user = userEvent.setup();
      render(<CredentialProfileForm />);
      await fill(user, { name, clientId: CLIENT_ID, secret: SECRET });

      expect(submitButton().disabled).toBe(false);
      await user.click(submitButton());

      expect(actions.saveCredentialProfile).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(nameField());
      expect(nameField().getAttribute("aria-invalid")).toBe("true");
      expect(descriptionOf(nameField())).toBe(NAME_MISSING);
      expect(screen.getByText(NAME_MISSING).tagName).toBe("P");
      // The other two fields were fine and are not marked.
      expect(clientIdField().getAttribute("aria-invalid")).toBeNull();
      expect(secretField().getAttribute("aria-invalid")).toBeNull();
    },
  );

  it("boundary, a too-short client ID: the button stays enabled and focus lands on Client ID", async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm />);
    await fill(user, {
      name: "Marketplace",
      clientId: "AeShortPaste",
      secret: SECRET,
    });

    expect(submitButton().disabled).toBe(false);
    await user.click(submitButton());

    expect(actions.saveCredentialProfile).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(clientIdField());
    expect(clientIdField().getAttribute("aria-invalid")).toBe("true");
    // Through the real accessible-description computation as well.
    expect(
      screen.getByRole("textbox", {
        name: "Client ID",
        description: CLIENT_ID_SHORT,
      }),
    ).toBe(clientIdField());
  });

  it("the Enter key in a field is the same refused submit, from the keyboard alone", async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm dense />);
    await fill(user, { name: "Marketplace", clientId: "AeShortPaste" });
    await user.type(secretField(), `${SECRET}{Enter}`);

    expect(actions.saveCredentialProfile).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(clientIdField());
    expect(descriptionOf(clientIdField())).toBe(CLIENT_ID_SHORT);
  });

  it("boundary, Enter in the bad Client ID that already has focus: the refusal is an alert, again on every attempt", async () => {
    // Focus cannot move to a field that already has it, and the live hint
    // already showed these words, so without the alert nothing would change.
    const user = userEvent.setup();
    render(<CredentialProfileForm />);
    await fill(user, { name: "Marketplace", secret: SECRET });
    await user.type(clientIdField(), "AeShortPaste");
    expect(screen.queryByRole("alert")).toBeNull();

    await user.keyboard("{Enter}");
    const first = screen.getByRole("alert");
    expect(first.textContent).toBe(CLIENT_ID_SHORT);
    expect(document.activeElement).toBe(clientIdField());
    expect(descriptionOf(clientIdField())).toBe(CLIENT_ID_SHORT);

    // A second Enter mounts a fresh alert rather than re-rendering the old
    // one, which is what makes a screen reader say it again.
    await user.keyboard("{Enter}");
    const second = screen.getByRole("alert");
    expect(second.textContent).toBe(CLIENT_ID_SHORT);
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(actions.saveCredentialProfile).not.toHaveBeenCalled();

    // Editing the field withdraws the alert; its live hint speaks again.
    await user.type(clientIdField(), "0");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("boundary, Enter in an empty Name that already has focus: the refusal is an alert", async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm />);
    await fill(user, { clientId: CLIENT_ID, secret: SECRET });
    await user.click(nameField());

    await user.keyboard("{Enter}");

    expect(screen.getByRole("alert").textContent).toBe(NAME_MISSING);
    expect(document.activeElement).toBe(nameField());
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(actions.saveCredentialProfile).not.toHaveBeenCalled();
  });

  it("boundary, two or more refused fields: no field alerts, the summary takes focus instead", async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm />);
    await fill(user, { name: "Marketplace", clientId: "AeShortPaste" });

    await user.keyboard("{Enter}");

    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("group", {
        name: "Fix 2 fields before PayPal Emulator checks with PayPal",
      }),
    );
  });

  it(`boundary, a name of exactly ${MAX_PROFILE_LABEL} characters: submits, and the field holds no more`, async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm />);
    const atLimit = "n".repeat(MAX_PROFILE_LABEL);

    await fill(user, {
      name: `${atLimit}x`,
      clientId: CLIENT_ID,
      secret: SECRET,
    });
    expect(nameField().value).toBe(atLimit);

    await user.click(submitButton());
    expect(actions.saveCredentialProfile).toHaveBeenCalledTimes(1);
    expect(actions.saveCredentialProfile.mock.calls[0]![0]).toMatchObject({
      label: atLimit,
    });
  });

  it("every field's accessible description is its visible hint, neutral and warn", async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm />);

    // Neutral: nothing typed, nothing refused.
    expect(descriptionOf(nameField())).toBe(NAME_HINT);
    expect(descriptionOf(clientIdField())).toBe(CLIENT_ID_HINT);
    expect(descriptionOf(secretField())).toBe(SECRET_HINT);
    // The optional email has help but no refusal: it is never invalid here.
    expect(descriptionOf(emailField())).toBe(EMAIL_HINT);
    expect(screen.getByText(EMAIL_HINT).tagName).toBe("P");
    expect(
      screen.getByRole("textbox", {
        name: "Sandbox account email (optional)",
        description: EMAIL_HINT,
      }),
    ).toBe(emailField());
    // A business-shaped example, not a mix of buyer and business.
    expect(emailField().placeholder).toBe("sb-xxxxx@business.example.com");
    for (const field of [nameField(), clientIdField(), secretField()]) {
      expect(field.getAttribute("aria-invalid")).toBeNull();
    }

    // Warn: the live shape hints as the developer types, and the name's
    // refusal once a save is asked for.
    await fill(user, { clientId: "AeShortPaste", secret: "EOne Two" });
    await user.click(submitButton());
    expect(descriptionOf(nameField())).toBe(NAME_MISSING);
    expect(descriptionOf(clientIdField())).toBe(CLIENT_ID_SHORT);
    expect(descriptionOf(secretField())).toBe(SECRET_SPACE);
    for (const field of [nameField(), clientIdField(), secretField()]) {
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(screen.getByText(descriptionOf(field)).tagName).toBe("P");
    }
  });

  it("boundary, every required field empty: focus goes to a summary that leads to each field", async () => {
    const user = userEvent.setup();
    render(<CredentialProfileForm />);

    await user.click(submitButton());

    expect(actions.saveCredentialProfile).not.toHaveBeenCalled();
    const summary = screen.getByRole("group", {
      name: "Fix 3 fields before PayPal Emulator checks with PayPal",
    });
    expect(document.activeElement).toBe(summary);
    expect(descriptionOf(clientIdField())).toBe(
      "Paste the Client ID from the Sandbox tab of your app at developer.paypal.com.",
    );
    expect(descriptionOf(secretField())).toBe(
      "Paste the Secret from the Sandbox tab of your app at developer.paypal.com.",
    );

    await user.click(
      screen.getByRole("button", { name: /^Client ID: Paste the Client ID/ }),
    );
    expect(document.activeElement).toBe(clientIdField());

    // Editing a field withdraws its refusal; the summary goes once only one
    // field is left to fix, and that field still says why.
    await user.type(clientIdField(), CLIENT_ID);
    expect(clientIdField().getAttribute("aria-invalid")).toBeNull();
    await user.type(secretField(), SECRET);
    expect(screen.queryByRole("group")).toBeNull();
    expect(descriptionOf(nameField())).toBe(NAME_MISSING);
  });

  it("a server refusal is announced and is the button's description", async () => {
    const refusal =
      "Those credentials were refused by PayPal's sandbox. PayPal Emulator is sandbox-only.";
    actions.saveCredentialProfile.mockResolvedValueOnce({
      success: false,
      error: refusal,
    });
    const user = userEvent.setup();
    render(<CredentialProfileForm />);
    await fill(user, {
      name: "Marketplace",
      clientId: CLIENT_ID,
      secret: SECRET,
    });

    await user.click(submitButton());

    // The alert and the idle button are one commit (useServerAction wraps
    // its post-await `setError` in the transition, #910), so the synchronous
    // lookups below meet the button the alert describes. Before that, the
    // alert landed a render early and this lost the race under load.
    expect((await screen.findByRole("alert")).textContent).toBe(refusal);
    expect(descriptionOf(submitButton())).toBe(refusal);
    expect(submitButton().disabled).toBe(false);
  });
});
