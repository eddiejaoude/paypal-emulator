import { expect, type Locator, type Page } from "@playwright/test";
import { gotoDashboard } from "./navigation";

/**
 * Opens the webhook payload drawer through its `?event=` deep link and
 * returns it once it can be operated.
 *
 * The page reads a deep-linked event on the server, so the drawer arrives in
 * the HTML with its content and its Retry forward or Re-verify button (#923).
 * Those buttons, Close, the copy and download controls and the Escape
 * listener only work once React has hydrated the drawer: a press before that
 * is swallowed with no trace. The dialog's `data-hydrated` reports that
 * point, as the catalog Apply button's does (#121). A spec that only reads
 * the drawer does not need this; one that presses anything in it does.
 */
export async function openWebhookEvent(
  page: Page,
  eventId: string,
): Promise<Locator> {
  await gotoDashboard(
    page,
    `/dashboard/webhooks?event=${encodeURIComponent(eventId)}`,
  );
  const dialog = page.getByRole("dialog", { name: /^Webhook event/ });
  await expect(dialog).toHaveAttribute("data-hydrated", "true");
  return dialog;
}
