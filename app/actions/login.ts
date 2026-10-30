"use server";

/**
 * The consent page's two choices for the mock Log in with PayPal provider
 * (app/connect/page.tsx, #983): share a synthetic identity, or deny.
 *
 * Each action answers with the URL to send the browser to, and the client
 * navigates there with `window.location.assign`, the /approve pattern
 * (components/approval/approve-buttons.tsx). A Server Action that redirected
 * itself would be a form submission followed by a cross-origin redirect,
 * which `form-action 'self'` in next.config.ts may block.
 *
 * Nothing the browser sends is trusted: the authorization request is
 * validated again here, in full, exactly as the page validated it, so a
 * tampered client id, redirect URI, scope or challenge is refused rather than
 * minted into a code. Offline only, and local only, like every other action
 * that drives the emulator.
 */

import {
  assertLocalRequest,
  fail,
  refuseInSnapshot,
  requireOffline,
} from "@/app/actions/result";
import {
  clientRedirect,
  denialRedirect,
  findSyntheticUser,
  issueAuthorizationCode,
  validateAuthorizationRequest,
  type AuthorizationParams,
  type AuthorizationRequest,
} from "@/lib/emulator/login";

/**
 * Split on `success`, so a success always carries the URL the browser goes
 * to next and the consent form's `onSuccess` needs no guard for a missing one.
 */
export type LoginConsentResult =
  { success: true; redirectUrl: string } | { success: false; error: string };

const OFFLINE_ONLY =
  "Log in with PayPal is offline only, and PayPal Emulator is on the PayPal " +
  "sandbox. Sign in through PayPal's sandbox, or switch PayPal Emulator back " +
  "to offline mode and start the sign-in again from your app.";

/**
 * The authorization parameters as the client sent them, narrowed: a plain
 * object of string values, or null. Anything else did not come from the
 * consent page.
 */
function asParams(value: unknown): AuthorizationParams | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return null;
    out[key] = entry;
  }
  return out;
}

/**
 * The validated request, or the result the action answers with instead. A
 * request whose client and redirect URI hold but which fails a later rule
 * (scope, response type, challenge) goes back to the app with that error,
 * exactly as the page would have sent it.
 */
function validated(
  params: unknown,
): { request: AuthorizationRequest } | { result: LoginConsentResult } {
  const narrowed = asParams(params);
  const validation = narrowed ? validateAuthorizationRequest(narrowed) : null;
  if (validation === null || validation.kind === "page-error") {
    return {
      result: fail(
        "This sign-in request is no longer valid, so nothing was sent to " +
          "your app. Start the sign-in again from your app.",
      ),
    };
  }
  if (validation.kind === "redirect-error") {
    return { result: { success: true, redirectUrl: validation.redirectTo } };
  }
  return { request: validation.request };
}

/** Share the chosen synthetic identity: mint a code and return to the app. */
export async function approveLoginAction(
  params: unknown,
  userId: unknown,
): Promise<LoginConsentResult> {
  await assertLocalRequest("Log in with PayPal consent page");
  const frozen = refuseInSnapshot("Signing in with a synthetic identity");
  if (frozen) return frozen;
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;

  const checked = validated(params);
  if ("result" in checked) return checked.result;
  const user = typeof userId === "string" ? findSyntheticUser(userId) : null;
  if (!user) {
    return fail(
      "Choose one of the listed synthetic identities, then select Share " +
        "identity and continue.",
    );
  }
  const { request } = checked;
  const code = issueAuthorizationCode(request, user.id);
  return {
    success: true,
    // PayPal's return carries the granted scope beside the code
    // (https://developer.paypal.com/log-in/build-button/, "Get authorization
    // code"); `state` only when the app sent one.
    redirectUrl: clientRedirect(request.redirectUri, {
      code,
      scope: request.scopes.join(" "),
      state: request.state,
    }),
  };
}

/** Deny: return to the app with `error=access_denied` and its state. */
export async function denyLoginAction(
  params: unknown,
): Promise<LoginConsentResult> {
  await assertLocalRequest("Log in with PayPal consent page");
  const frozen = refuseInSnapshot("Answering a sign-in request");
  if (frozen) return frozen;
  const guard = await requireOffline(OFFLINE_ONLY);
  if (guard) return guard;

  const checked = validated(params);
  if ("result" in checked) return checked.result;
  return { success: true, redirectUrl: denialRedirect(checked.request) };
}
