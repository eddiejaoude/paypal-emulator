"use server";

/**
 * Webhook management Server Actions.
 *
 * deleteWebhookEndpoint — removes an orphaned endpoint from PayPal AND the
 * local SQLite cache. Protects the currently-active tunnel endpoint by ID.
 *
 * saveForwardTarget — stores (or clears) where PayPal Emulator forwards the webhooks
 * it receives, from Settings (#1015).
 *
 * Every action that changes something goes through `assertLocalRequest`: the
 * three that change a registration edit the webhook registrations of the app
 * whose credentials PayPal Emulator holds, and the forward target decides where every
 * delivery goes, so a tunnelled or cross-origin caller is refused here rather
 * than left to proxy.ts alone (#525). `getWebhookEventDetail` only reads.
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  failThrown,
  refreshDashboard,
  refuseInSnapshot,
} from "@/app/actions/result";
import {
  getPayPalToken,
  deletePayPalWebhookEndpoint,
  createPayPalWebhookEndpoint,
  updatePayPalWebhookEndpoint,
} from "@/lib/paypal-api";
import { insertWebhookEndpoint, removeWebhookEndpoint } from "@/lib/sync-store";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";
import { getTunnelState } from "@/lib/tunnel";
import { getEvent, readWebhookCertFetchedAt } from "@/lib/webhook-store";
import { toWebhookEvent } from "@/lib/event-mapping";
import { mockWebhookEvents } from "@/lib/mock";
import { forwardTargetProblem, forwardUrlSetting } from "@/lib/env";
import { FORWARD_URL_KEY, setConfig } from "@/lib/state-store";
import { FORWARD_TARGET_ENV_LOCKED } from "@/lib/mode-copy";
import type { WebhookEvent } from "@/types";

/** Names the surface in `assertLocalRequest`'s refusal. */
const SURFACE = "webhook endpoint editor";

export type DeleteWebhookResult = ActionResult;

export type CreateWebhookResult = ActionResult<{
  endpointId?: string;
}>;

/**
 * Register a new webhook endpoint, subscribed to PayPal Emulator's tracked event
 * catalogue. Goes through the shared API client, so offline it registers
 * with the emulator and online with the real PayPal app; either way the
 * local cache gains the row immediately.
 */
export async function createWebhookEndpoint(
  url: string,
): Promise<CreateWebhookResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Registering a webhook endpoint");
  if (frozen) return frozen;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("bad protocol");
    }
  } catch {
    return fail("Enter a valid http(s) URL.");
  }

  try {
    const token = await getPayPalToken();
    const endpoint = await createPayPalWebhookEndpoint(token, url, [
      ...TRACKED_EVENT_TYPES,
    ]);
    await insertWebhookEndpoint(endpoint);
    refreshDashboard({ paths: ["/dashboard/webhooks"] });
    return { success: true, endpointId: endpoint.id };
  } catch (err) {
    return failThrown("register that webhook endpoint", err);
  }
}

/**
 * Edit a registered endpoint's subscribed event types in place
 * (PATCH /v1/notifications/webhooks/{id}).
 *
 * The alternative — delete and re-create — mints a NEW webhook id, and the id
 * is what every stored delivery, every verify-webhook-signature call and
 * PayPal's own event simulator refer to. Editing keeps it.
 *
 * The local cache is updated from what PayPal answered, not from what was
 * asked for: PayPal is free to normalise the list (it expands `*`), and the
 * page must show the account's state rather than the request's.
 */
export async function updateWebhookEndpointEvents(
  id: string,
  events: string[],
): Promise<CreateWebhookResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Changing a webhook endpoint's events");
  if (frozen) return frozen;
  if (events.length === 0) {
    return fail("Select at least one event type to subscribe to.");
  }

  try {
    const token = await getPayPalToken();
    const endpoint = await updatePayPalWebhookEndpoint(token, id, { events });
    await insertWebhookEndpoint(endpoint);
    refreshDashboard({ paths: ["/dashboard/webhooks"] });
    return { success: true, endpointId: endpoint.id };
  } catch (err) {
    return failThrown("update that endpoint's event types", err);
  }
}

/**
 * Full detail (including the payload) for one webhook event. The event list
 * ships payload-free summaries to the client; the drawer fetches this when a
 * row is opened, and the Webhooks page calls it on the server for a `?event=`
 * deep link (#923). Either way a page carries at most the one inspected
 * event's payload, never the 200 in the feed.
 *
 * It carries when the handler last fetched the signing certificate too
 * (#1268): the drawer's "Your handler" block names it for a delivery with no
 * stamp of its own, because a handler caches the certificate and so cannot
 * be seen self-verifying each delivery.
 */
export async function getWebhookEventDetail(
  id: string,
): Promise<WebhookEvent | null> {
  const stored = await getEvent(id);
  if (stored) {
    return {
      ...toWebhookEvent(stored),
      certFetchedAt: await readWebhookCertFetchedAt(),
    };
  }
  // Pre-sync static fallback events don't exist in the store
  return mockWebhookEvents().find((e) => e.id === id) ?? null;
}

/**
 * Delete a webhook endpoint from PayPal and remove it from the local cache.
 *
 * Guards:
 *  - Refuses to delete the currently-active tunnel webhook (would break
 *    inbound event delivery until the tunnel is restarted).
 *  - Swallows 404 from PayPal (endpoint already gone — still cleans up SQLite).
 */
export async function deleteWebhookEndpoint(
  id: string,
): Promise<DeleteWebhookResult> {
  await assertLocalRequest(SURFACE);
  const frozen = refuseInSnapshot("Deleting a webhook endpoint");
  if (frozen) return frozen;
  // Safety check — never allow deleting the active tunnel endpoint
  const tunnelState = getTunnelState();
  if (tunnelState.webhookId === id) {
    return fail(
      "Cannot delete the active tunnel endpoint. Stop the tunnel first.",
    );
  }

  try {
    const token = await getPayPalToken();
    await deletePayPalWebhookEndpoint(token, id);
    await removeWebhookEndpoint(id);
    refreshDashboard({ paths: ["/dashboard/webhooks"] });
    return { success: true };
  } catch (err) {
    return failThrown("delete that webhook endpoint", err);
  }
}

export type ForwardTargetResult = ActionResult<{ url?: string }>;

/**
 * Store the webhook forward target typed into Settings, or clear it with "".
 *
 * The next delivery uses it with no restart: `getForwardUrl` (lib/env.ts)
 * reads .paypal-emulator/state.json on every call. Refused, with nothing stored, when:
 *
 *   • PAYPAL_EMULATOR_FORWARD_URL is set. It outranks this value, so storing one would
 *     report a target PayPal Emulator is not using. The field is disabled for the same
 *     reason, and this is the check that holds when the field is not the
 *     caller: a Server Action is a public endpoint;
 *   • the value is not a loopback http(s) URL, or holds whitespace
 *     (`forwardTargetProblem` says which, in the sentence the field shows).
 *
 * The snapshot does not refuse it: it writes state.json, never the
 * snapshot's database, and calls nothing at PayPal.
 *
 * Broadcast, not only revalidated: the header's forward-target chip is on
 * every open tab, and a tab that still read "Webhooks: off" after the save
 * would be telling the developer their deliveries go nowhere.
 */
export async function saveForwardTarget(
  url: string,
): Promise<ForwardTargetResult> {
  await assertLocalRequest("webhook forward target");
  if (forwardUrlSetting()?.source === "env") {
    return fail(FORWARD_TARGET_ENV_LOCKED);
  }
  if (typeof url !== "string") {
    return fail(
      "Send the forward target as text: your handler's URL, or nothing to clear it.",
    );
  }
  if (url !== "") {
    const problem = forwardTargetProblem(url);
    if (problem) return fail(problem);
  }
  await setConfig(FORWARD_URL_KEY, url);
  refreshDashboard({ broadcast: true });
  return { success: true, url };
}
