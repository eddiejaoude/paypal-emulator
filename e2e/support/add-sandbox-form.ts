import type { Locator, Page } from "@playwright/test";
import { expect } from "./coverage-fixture";
import { expectNoSeriousA11yViolations } from "./axe";
import { focusByTab } from "./focus";

/**
 * The keyboard-only pass and the axe audit for the add-a-sandbox form
 * (components/dashboard/credential-profile-form.tsx, #843), shared by the
 * three surfaces that mount it: setup step 3 (e2e/setup.spec.ts), the header
 * "+" sheet and Settings > Sandbox (e2e/a11y.spec.ts).
 *
 * The case is the one the form used to strand a keyboard user in: a Client ID
 * the shape check calls too short. The submit button used to be disabled for
 * it, so Tab skipped the button and Enter did nothing. Now the button is
 * reachable, Enter on it refuses the save, and focus lands on the field with
 * the reason as its accessible description. axe runs with that warn hint on
 * screen, which is the state its rules had never been pointed at.
 *
 * Nothing is sent: the refusal happens before the Server Action, so the
 * surface's server state is the same afterwards.
 */
const SHORT_CLIENT_ID_HINT =
  "That looks too short: a PayPal Client ID is around 80 characters.";

/** The optional email's help, which says which sandbox account it is (#1029). */
const ACCOUNT_EMAIL_HINT =
  "The business sandbox account this app belongs to, shown on the comparison page. Buyers approve orders with the personal sandbox account, not this one.";

/** 80 unbroken characters, so only the Client ID is wrong. */
const SECRET = `EKeyboardSecret${"0".repeat(61)}1234`;

export async function expectKeyboardRefusalOnShortClientId(
  page: Page,
  form: Locator,
  surface: string,
): Promise<void> {
  const name = form.getByLabel("Name");
  const clientId = form.getByLabel("Client ID");
  const secret = form.getByLabel("Secret");
  const accountEmail = form.getByLabel("Sandbox account email (optional)");
  const submit = form.getByRole("button", { name: "Add sandbox app" });

  await name.focus();
  await page.keyboard.type("Keyboard sandbox");
  await focusByTab(page, clientId);
  await page.keyboard.type("AeShortPaste");
  await focusByTab(page, secret);
  await page.keyboard.type(SECRET);

  // The hint is the field's description before any submit, as it is typed.
  await expect(clientId).toHaveAccessibleDescription(SHORT_CLIENT_ID_HINT);
  await expect(clientId).toHaveAttribute("aria-invalid", "true");

  // The optional email is a Tab stop like the rest, and its hint is read on
  // arrival: which of the two sandbox accounts it is, and which one approves.
  await focusByTab(page, accountEmail);
  await expect(accountEmail).toHaveAccessibleDescription(ACCOUNT_EMAIL_HINT);

  await focusByTab(page, submit);
  await page.keyboard.press("Enter");

  await expect(
    clientId,
    `${surface}: focus returns to Client ID`,
  ).toBeFocused();
  await expect(clientId).toHaveAccessibleDescription(SHORT_CLIENT_ID_HINT);
  await expect(name).not.toHaveAttribute("aria-invalid");
  await expect(secret).not.toHaveAttribute("aria-invalid");
  await expect(submit).toBeEnabled();
  const alert = form.getByRole("alert");
  await expect(alert).toHaveText(SHORT_CLIENT_ID_HINT);

  // Enter again in the field that already has focus, where moving focus
  // changes nothing: the refusal is a freshly mounted alert, so it is
  // announced again rather than silently re-rendered.
  await alert.evaluate((node) => node.setAttribute("data-seen", ""));
  await page.keyboard.press("Enter");
  await expect(clientId).toBeFocused();
  await expect(alert).toHaveText(SHORT_CLIENT_ID_HINT);
  await expect(form.locator('[role="alert"][data-seen]')).toHaveCount(0);

  await expectNoSeriousA11yViolations(
    page,
    `${surface} with a Client ID warn hint showing`,
  );
}
