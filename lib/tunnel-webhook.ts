/**
 * PayPal webhook registration for the Cloudflare tunnel.
 *
 * Shared by the startTunnel Server Action (initial registration), the
 * auto-recovery path in lib/tunnel.ts (re-registration after a respawn gets
 * a fresh Quick Tunnel URL) and the handover there (a profile change, or
 * going back online with a tunnel that came up offline) — so they can never
 * drift apart.
 */

import "server-only";

import { isOffline } from "@/lib/env";
import {
  activeProfileIdSync,
  addPendingTunnelWebhook,
  getPendingTunnelWebhooks,
  hasStoredCredentials,
  markPendingTunnelWebhookMissed,
  profileListAuthoritative,
  readCredentialProfiles,
  removePendingTunnelWebhook,
} from "@/lib/state-store";
import {
  getPayPalToken,
  getPayPalTokenForProfile,
  fetchPayPalWebhookEndpoints,
  createPayPalWebhookEndpoint,
  deletePayPalWebhookEndpoint,
} from "@/lib/paypal-api";
import { PayPalApiError } from "@/lib/paypal-http";
import {
  getOwnedTunnelWebhooks,
  addOwnedTunnelWebhook,
  removeOwnedTunnelWebhook,
} from "@/lib/sync-store";
import { TRACKED_EVENT_TYPES } from "@/lib/webhook-subscriptions";

export const WEBHOOK_PATH = "/api/webhooks/paypal";

/** A registered tunnel endpoint, and the profile whose app holds it. */
export interface RegisteredTunnelWebhook {
  id: string;
  /**
   * null when the id came from PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID: nothing registered
   * it, so nothing knows which app it belongs to. The receive route falls
   * back to the active profile for that case.
   */
  profileId: string | null;
}

/**
 * Quick Tunnel URLs are ephemeral, so endpoints registered in previous
 * sessions are dead weight — and PayPal caps webhooks at 10 per app, so
 * leftovers eventually make every new registration fail. Deletes those, and
 * returns the id of an owned endpoint that is ALREADY registered at the
 * current URL, for the caller to adopt instead of creating a second one.
 *
 * That adoption is the retry path for an endpoint PayPal Emulator could not delete.
 * The old code skipped a same-URL endpoint and then created another for the
 * same URL, which PayPal refuses as a duplicate — so after a failed release
 * (the tunnel URL has not changed; only the profile has), switching back to
 * the app that still holds the endpoint could not re-register at all until
 * the tunnel was restarted, and the live endpoint kept answering deliveries
 * that PayPal Emulator no longer recognised.
 *
 * Only endpoints PayPal Emulator itself registered (tracked by id in the state file)
 * are swept. A *.trycloudflare.com URL is NOT proof of ownership — a
 * teammate's PayPal Emulator or any other tunnel-based tool may have registered it
 * against the same PayPal app, and deleting it would break them silently.
 * Unknown endpoints are left alone; the Webhooks page lists them for an
 * explicit, human-confirmed delete.
 *
 * Scoped to the endpoints this app can actually see: `endpoints` came from
 * ONE profile's token, so an owned id belonging to another profile is
 * legitimately absent from it. Judging those against this list would delete
 * the only record that they are PayPal Emulator's to clean up, leaking them against
 * the other app's cap for good.
 *
 * Pending registrations come first (#925): a create whose outcome was never
 * established left only its callback URL behind, under this profile. An
 * endpoint this app lists at EXACTLY that URL is the one it asked for, so it
 * is recorded as owned and then judged like every other owned endpoint below:
 * deleted when the tunnel has moved on, adopted when it has not. Exact for
 * the reason endpointAt gives. The entry is cleared once a list has found
 * it, or once a SECOND list has missed it. One miss is not enough: the
 * failure copy (webhookRegistrationFailure, lib/tunnel.ts) tells the
 * developer to restart the tunnel, so the first list can run seconds after
 * the create whose answer was lost, before PayPal has committed the
 * endpoint. The first miss is recorded on the entry; the next registration
 * under this profile asks once more, and clears it either way, so an entry
 * PayPal never lists costs one extra list rather than one on every start. A
 * list that fails keeps every entry, missed or not, for the next try.
 */
async function reconcileTunnelWebhooks(
  token: string,
  currentUrl: string,
  profileId: string,
): Promise<string | null> {
  const pending = (await getPendingTunnelWebhooks()).filter(
    (entry) => entry.profileId === profileId,
  );
  const ownedBefore = (await getOwnedTunnelWebhooks()).filter(
    (entry) => entry.profileId === null || entry.profileId === profileId,
  );
  if (ownedBefore.length === 0 && pending.length === 0) return null;

  const endpoints = await fetchPayPalWebhookEndpoints(token);
  for (const entry of pending) {
    const found = endpoints.filter((ep) => ep.url === entry.url);
    // Owned before the entry is cleared, so a crash between the two leaves
    // an owned endpoint for the next sweep rather than nothing at all.
    for (const ep of found) await addOwnedTunnelWebhook(ep.id, profileId);
    if (found.length > 0 || entry.missed) {
      await removePendingTunnelWebhook(entry);
    } else {
      await markPendingTunnelWebhookMissed(entry);
    }
  }

  // Read again: the loop above may have added to it.
  const owned = (await getOwnedTunnelWebhooks()).filter(
    (entry) => entry.profileId === null || entry.profileId === profileId,
  );

  const ownedIds = new Set(owned.map((entry) => entry.id));
  let adoptable: string | null = null;
  for (const ep of endpoints) {
    if (!ownedIds.has(ep.id)) continue;
    if (ep.url.startsWith(currentUrl)) {
      adoptable = ep.id;
      continue;
    }
    await deletePayPalWebhookEndpoint(token, ep.id)
      .then(() => removeOwnedTunnelWebhook(ep.id))
      .catch(() => undefined);
  }

  // Owned ids that PayPal no longer knows about are stale bookkeeping.
  const knownIds = new Set(endpoints.map((ep) => ep.id));
  for (const entry of owned) {
    if (!knownIds.has(entry.id)) await removeOwnedTunnelWebhook(entry.id);
  }
  return adoptable;
}

/**
 * Could an endpoint be sitting at the callback URL after this create failed?
 *
 * The create is sent once (createPayPalWebhookEndpoint, #860), so a failure
 * is not always a "no". With no response at all (timeout, network) or a 5xx,
 * PayPal may have registered the endpoint before the answer was lost. A
 * refusal may be PayPal declining a second endpoint for a URL it already
 * holds, which is what an endpoint a lost answer registered looks like to the
 * next try. Neither the name nor the status of that refusal is measured:
 * PayPal's webhooks schema lists WEBHOOK_URL_ALREADY_EXISTS with no status,
 * so both 400 and 422 qualify, and the exact-URL match in the lookup is what
 * decides. The status filter only saves a GET.
 *
 * A 2xx whose body failed validation (no id) qualifies too: PayPal accepted
 * the create, so an endpoint almost certainly exists and only its id was
 * lost. A 2xx that was not PayPal's (a proxy page) costs one extra list on
 * the next start, the same trade a 400 or 422 already makes.
 *
 * Not after 401/403/429, which say PayPal did not act on the request, and
 * not after a refused redirect, where the request never reached PayPal.
 */
function endpointMayExistAfter(err: unknown): boolean {
  if (!(err instanceof PayPalApiError)) return false;
  if (err.status === null) return err.reason !== "redirect";
  return (
    err.status < 300 ||
    err.status === 400 ||
    err.status === 422 ||
    err.status >= 500
  );
}

/**
 * The id of the endpoint registered at exactly `callbackUrl`, or null when
 * there is none or the list could not be read.
 *
 * Exact, not a prefix match like the sweep's: the sweep only ever compares
 * endpoints PayPal Emulator already owns, while this one may claim an endpoint PayPal Emulator
 * never recorded, and only an endpoint delivering to this tunnel's own
 * receiver is traffic PayPal Emulator already gets. Any other trycloudflare URL may be
 * a teammate's (see reconcileTunnelWebhooks).
 */
async function endpointAt(
  token: string,
  callbackUrl: string,
): Promise<string | null> {
  try {
    const endpoints = await fetchPayPalWebhookEndpoints(token);
    return endpoints.find((ep) => ep.url === callbackUrl)?.id ?? null;
  } catch {
    // Handled by the caller: it reports the create's own failure, which is
    // what the developer has to act on. A list that failed says nothing
    // about whether the create landed.
    return null;
  }
}

/**
 * Register `url` as a PayPal webhook endpoint subscribed to PayPal Emulator's tracked
 * event types, sweeping PayPal Emulator's own stale tunnel registrations first, and
 * record ownership of the new id.
 *
 * The list is the shared one the manual endpoint form uses
 * (lib/webhook-subscriptions.ts). This path used to register the catch-all
 * `*` instead, which PayPal accepts but nothing else in PayPal Emulator reads: the
 * health check compared its critical types against the literal list and
 * reported the tunnel endpoint as missing events it was in fact receiving.
 *
 * Returns the webhook id AND the profile it was registered under, or null
 * when registration doesn't apply (offline mode has no PayPal to register
 * with, and with no stored sandbox profile there are no credentials to
 * register under). Throws when PayPal refuses the registration.
 *
 * A create that may have landed despite failing (a timeout, a network error,
 * a 5xx, a 2xx with no id in its body, or a 400 or 422 that may be PayPal
 * refusing a duplicate URL) is followed by one look at the app's endpoints:
 * one at exactly this tunnel's callback is adopted and recorded as owned,
 * because whoever registered it, everything it delivers already arrives at
 * this PayPal Emulator's receiver. Without that, an endpoint whose create
 * answer was lost held one of the app's ten slots with no owner for the
 * sweep to delete it as, and blocked this URL from registering again (#860).
 *
 * When neither settles it (the answer is lost AND the lookup fails, or runs
 * before PayPal has committed the endpoint) the create's error is reported,
 * and the restart the failure copy suggests gets a new tunnel URL, so this
 * adoption never meets that endpoint again. The callback URL is therefore
 * held as a pending registration from before the create goes out until its
 * outcome is known: created, adopted, or refused in a way that says PayPal
 * did not act. The next registration under this profile, at any tunnel URL,
 * looks for an endpoint at exactly that URL and sweeps it (#925).
 *
 * The profile is part of the answer because the endpoint lives inside that
 * one PayPal app: its deliveries belong to that app's database file for as
 * long as the endpoint exists, whatever the developer switches to next.
 */
export async function registerTunnelWebhook(
  url: string,
): Promise<RegisteredTunnelWebhook | null> {
  const profileId = activeProfileIdSync();
  if (!profileId || (await isOffline())) return null;

  const token = await getPayPalToken();
  const adoptable = await reconcileTunnelWebhooks(token, url, profileId).catch(
    () => null,
  );
  // An endpoint of this app's, already pointing here and already owned: reuse
  // it. Creating a second one for the same URL is what PayPal refuses.
  //
  // Recorded under this profile even when the entry predates per-profile
  // ownership (`profileId: null`): this app's token just listed it, which is
  // proof the app holds it. Left null, the persisted list would disagree with
  // the routing returned here, and a later delete would go out as whichever
  // profile is active then, when only the owner's token can delete it.
  if (adoptable) {
    await addOwnedTunnelWebhook(adoptable, profileId);
    return { id: adoptable, profileId };
  }

  const callbackUrl = `${url}${WEBHOOK_PATH}`;
  const pending = { profileId, url: callbackUrl };
  // Before the create, so a process that dies with it in flight still leaves
  // the URL behind for the next registration to look for.
  await addPendingTunnelWebhook(pending);
  let id: string;
  try {
    ({ id } = await createPayPalWebhookEndpoint(token, callbackUrl, [
      ...TRACKED_EVENT_TYPES,
    ]));
  } catch (err) {
    const mayExist = endpointMayExistAfter(err);
    const adopted = mayExist ? await endpointAt(token, callbackUrl) : null;
    if (!adopted) {
      // Written again rather than trusted to still be there: a registration
      // that ran while this create was in flight cleared it, or marked it
      // missed, when its own list came back without the endpoint. Written
      // fresh, it gets both of its lists again.
      if (mayExist) await addPendingTunnelWebhook(pending);
      else await removePendingTunnelWebhook(pending);
      throw err;
    }
    id = adopted;
  }
  await addOwnedTunnelWebhook(id, profileId);
  await removePendingTunnelWebhook(pending);
  return { id, profileId };
}

/**
 * Delete a tunnel webhook registration and drop it from the owned list.
 * Resolves true once the entry is gone, and false when nothing went out
 * (offline, or no stored sandbox profile to ask as) and the entry stays
 * owned, so a caller can keep routing an endpoint that is still live.
 * Throws when PayPal is unreachable — callers decide whether that blocks
 * (it never blocks a stop; the id stays owned so the next start's sweep
 * retries the delete).
 *
 * The delete goes out as the profile that REGISTERED the endpoint, whichever
 * one is active. An endpoint lives inside one PayPal app and only that app's
 * token can delete it, so with the active token a release that failed while
 * another profile was active could only be retried after switching back to
 * the owner, and the endpoint held one of the owner's ten webhook slots until
 * then. An owned entry with no recorded profile predates that bookkeeping and
 * was never adopted since (adoption records the adopter), so it is asked
 * about as the active profile, which is all the old code ever did.
 *
 * Offline this does nothing and keeps the entry. The endpoint lives in a
 * sandbox app, but offline every request goes to the emulator, which answers
 * a delete for an id it never minted with a 404 that the delete reads as
 * "already gone". That forgot an endpoint still live in the sandbox app, and
 * got there by exchanging the owner's real sandbox pair at the emulator's
 * token endpoint. The next online start's sweep retries it instead, and the
 * false answer tells a handover the endpoint is still there.
 *
 * An entry whose owner is no longer a stored profile is dropped without a
 * request. PayPal Emulator holds no credentials for that app any more, so no token can
 * delete it, and no start sweeps it (each sweep reads only its own profile's
 * entries): kept, it would sit in the owned list for good. Only when the
 * profile list was read in full, though. A profile PayPal Emulator could not read is
 * not a profile that does not exist, so then the token lookup throws and the
 * entry stays owned until the list is fixed.
 */
export async function unregisterTunnelWebhook(
  webhookId: string,
): Promise<boolean> {
  if (!hasStoredCredentials() || (await isOffline())) return false;
  const owner = (await getOwnedTunnelWebhooks()).find(
    (entry) => entry.id === webhookId,
  )?.profileId;
  if (
    owner &&
    profileListAuthoritative() &&
    !readCredentialProfiles().some((profile) => profile.id === owner)
  ) {
    await removeOwnedTunnelWebhook(webhookId);
    return true;
  }
  const token = owner
    ? await getPayPalTokenForProfile(owner)
    : await getPayPalToken();
  await deletePayPalWebhookEndpoint(token, webhookId);
  await removeOwnedTunnelWebhook(webhookId);
  return true;
}
