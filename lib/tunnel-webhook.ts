/**
 * PayPal webhook registration for the Cloudflare tunnel.
 *
 * Shared by the startTunnel Server Action (initial registration) and the
 * auto-recovery path in lib/tunnel.ts (re-registration after a respawn gets
 * a fresh Quick Tunnel URL) — so the two can never drift apart.
 */

import "server-only";

import { isOffline } from "@/lib/env";
import { hasStoredCredentials } from "@/lib/state-store";
import {
  getPayPalToken,
  fetchPayPalWebhookEndpoints,
  createPayPalWebhookEndpoint,
  deletePayPalWebhookEndpoint,
} from "@/lib/paypal-api";
import {
  getOwnedTunnelWebhookIds,
  addOwnedTunnelWebhookId,
  removeOwnedTunnelWebhookId,
} from "@/lib/sync-store";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";

export const WEBHOOK_PATH = "/api/webhooks/paypal";

/**
 * Quick Tunnel URLs are ephemeral, so endpoints registered in previous
 * sessions are dead weight — and PayPal caps webhooks at 10 per app, so
 * leftovers eventually make every new registration fail.
 *
 * Only endpoints Studio itself registered (tracked by id in the local DB)
 * are swept. A *.trycloudflare.com URL is NOT proof of ownership — a
 * teammate's Studio or any other tunnel-based tool may have registered it
 * against the same PayPal app, and deleting it would break them silently.
 * Unknown endpoints are left alone; the Webhooks page lists them for an
 * explicit, human-confirmed delete.
 */
async function deleteStaleTunnelWebhooks(
  token: string,
  currentUrl: string,
): Promise<void> {
  const owned = await getOwnedTunnelWebhookIds();
  if (owned.length === 0) return;

  const endpoints = await fetchPayPalWebhookEndpoints(token);
  for (const ep of endpoints) {
    if (!owned.includes(ep.id)) continue;
    if (ep.url.startsWith(currentUrl)) continue;
    await deletePayPalWebhookEndpoint(token, ep.id)
      .then(() => removeOwnedTunnelWebhookId(ep.id))
      .catch(() => undefined);
  }

  // Owned ids that PayPal no longer knows about are stale bookkeeping.
  const knownIds = new Set(endpoints.map((ep) => ep.id));
  for (const id of owned) {
    if (!knownIds.has(id)) await removeOwnedTunnelWebhookId(id);
  }
}

/**
 * Register `url` as a PayPal webhook endpoint subscribed to Studio's tracked
 * event types, sweeping Studio's own stale tunnel registrations first, and
 * record ownership of the new id.
 *
 * The list is the shared one the manual endpoint form uses
 * (lib/webhook-subscriptions.ts). This path used to register the catch-all
 * `*` instead, which PayPal accepts but nothing else in Studio reads: the
 * health check compared its critical types against the literal list and
 * reported the tunnel endpoint as missing events it was in fact receiving.
 *
 * Returns the webhook id, or null when registration doesn't apply (offline
 * mode has no PayPal to register with, and with no stored sandbox profile
 * there are no credentials to register under). Throws when PayPal refuses
 * the registration.
 */
export async function registerTunnelWebhook(
  url: string,
): Promise<string | null> {
  if (!hasStoredCredentials() || (await isOffline())) return null;

  const token = await getPayPalToken();
  await deleteStaleTunnelWebhooks(token, url).catch(() => undefined);

  const endpoint = await createPayPalWebhookEndpoint(
    token,
    `${url}${WEBHOOK_PATH}`,
    [...TRACKED_EVENT_TYPES],
  );
  await addOwnedTunnelWebhookId(endpoint.id);
  return endpoint.id;
}

/**
 * Delete a tunnel webhook registration and drop it from the owned list.
 * Throws when PayPal is unreachable — callers decide whether that blocks
 * (it never blocks a stop; the id stays owned so the next start's sweep
 * retries the delete).
 */
export async function unregisterTunnelWebhook(
  webhookId: string,
): Promise<void> {
  if (!hasStoredCredentials()) return;
  const token = await getPayPalToken();
  await deletePayPalWebhookEndpoint(token, webhookId);
  await removeOwnedTunnelWebhookId(webhookId);
}
