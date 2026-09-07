"use server";

/**
 * Credential Server Actions — the "Test credentials" button and the profile
 * switcher on the Settings page.
 *
 * All four are local-control actions: they read or rewrite the credentials
 * Studio authenticates with, so they take the same loopback gate the reset
 * and tunnel actions do rather than trusting proxy.ts alone.
 */

import { randomUUID } from "node:crypto";

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  refreshDashboard,
} from "@/app/actions/result";
import { addApiLog } from "@/lib/api-log-store";
import { redactForStorage } from "@/lib/redact";
import {
  addCredentialProfile,
  deleteCredentialProfile,
  resolveCredentials,
  setActiveCredentialProfile,
} from "@/lib/credential-profiles";
import { getMode, isOffline } from "@/lib/env";
import { explainPayPalError } from "@/lib/paypal-errors";
import {
  clearPayPalToken,
  OFFLINE_CLIENT_ID,
  OFFLINE_CLIENT_SECRET,
} from "@/lib/paypal-api";
import { PayPalApiError, paypalRequest } from "@/lib/paypal-http";
import { nowIso } from "@/lib/now";

/**
 * What the credential test reports. `explanation` is the plain-language
 * reading of the failure from lib/paypal-errors — for a 401 that is the
 * wrong-environment-credentials sentence, which is the commonest cause.
 */
export type TestCredentialsResult = ActionResult<{
  /** The profile the credentials came from. */
  profile?: string;
  /** Where the exchange went: the emulator or sandbox. */
  mode?: string;
  status?: number;
  appId?: string;
  scopeCount?: number;
  expiresInSeconds?: number;
  /** meaning / cause / fix, when PayPal refused. */
  explanation?: { meaning: string; cause: string; fix: string };
}>;

export type CredentialProfileResult = ActionResult<{ profileId?: string }>;

/** The token response, as far as this action reads it. */
interface TokenResponse {
  access_token?: unknown;
  app_id?: unknown;
  scope?: unknown;
  expires_in?: unknown;
}

/**
 * Exchange the ACTIVE profile's credentials for a token, right now, and say
 * what happened.
 *
 * Deliberately NOT `getPayPalToken()`: that returns a cached token, and a
 * button called "Test credentials" that answers from a cache tests nothing.
 * This performs the exchange every time, and does not populate the cache
 * either — a test is a question, not a login.
 *
 * The exchange is recorded in the API log like any other request, redacted by
 * the same rule (lib/api-log-store), which is what puts it in front of the
 * token inspector one card above. Recording is best-effort: a log write that
 * fails must not turn a successful credential test into an error.
 */
export async function testCredentials(): Promise<TestCredentialsResult> {
  await assertLocalRequest("credential test");

  const [credentials, mode, offline] = await Promise.all([
    resolveCredentials(),
    getMode(),
    isOffline(),
  ]);

  const clientId = offline ? OFFLINE_CLIENT_ID : credentials.clientId;
  const secret = offline ? OFFLINE_CLIENT_SECRET : credentials.secret;
  if (!clientId || !secret) {
    return fail(
      `No credentials to test: profile "${credentials.label}" has no client ID or secret.`,
    );
  }

  const startedAt = Date.now();
  let status = 0;
  let rawBody = "";
  let result: TestCredentialsResult;

  try {
    const res = await paypalRequest<TokenResponse>("/v1/oauth2/token", {
      method: "POST",
      basicAuth: Buffer.from(`${clientId}:${secret}`).toString("base64"),
      formBody: "grant_type=client_credentials",
      // One attempt: a credential test that quietly retries hides how the
      // credentials behave, and a wrong secret is not a transient failure.
      retries: 0,
    });
    status = res.status;
    rawBody = res.rawText;

    const scope = typeof res.data.scope === "string" ? res.data.scope : "";
    result = {
      success: typeof res.data.access_token === "string",
      profile: credentials.label,
      mode,
      status,
      ...(typeof res.data.app_id === "string" && { appId: res.data.app_id }),
      scopeCount: scope.split(/\s+/).filter(Boolean).length,
      ...(typeof res.data.expires_in === "number" && {
        expiresInSeconds: res.data.expires_in,
      }),
      ...(typeof res.data.access_token === "string"
        ? {}
        : { error: "PayPal answered 200 without an access token." }),
    };
  } catch (err) {
    const apiError = err instanceof PayPalApiError ? err : null;
    status = apiError?.status ?? 0;
    rawBody = apiError?.rawBody() ?? "";
    // The explainer's first entry is the most specific match — `invalid_client`
    // for a rejected exchange, which is where credentials from the wrong
    // environment are named.
    const [explanation] = explainPayPalError(status, rawBody);
    result = {
      success: false,
      profile: credentials.label,
      mode,
      status,
      error: err instanceof Error ? err.message : "The token exchange failed.",
      ...(explanation && {
        explanation: {
          meaning: explanation.meaning,
          cause: explanation.cause,
          fix: explanation.fix,
        },
      }),
    };
  }

  const redacted = redactForStorage({
    path: "/v1/oauth2/token",
    requestBody: "grant_type=client_credentials",
    responseBody: rawBody,
  });
  await addApiLog({
    id: `test-${randomUUID()}`,
    method: "POST",
    path: "/v1/oauth2/token",
    status,
    durationMs: Date.now() - startedAt,
    target: offline ? "emulator" : mode,
    requestHeaders: {
      authorization: "Basic ••••••••",
      "content-type": "application/x-www-form-urlencoded",
    },
    requestBody: redacted.requestBody,
    responseBody: redacted.responseBody,
    createdAt: nowIso(),
  }).catch(() => undefined);

  // The Settings page reads both the profile list and the recorded exchanges,
  // so it has to re-render for the test to be visible in the inspector.
  refreshDashboard({ paths: ["/dashboard/settings", "/dashboard/requests"] });
  return result;
}

/** Store a new sandbox app as a profile. The secret goes to the data dir. */
export async function saveCredentialProfile(input: {
  label: string;
  clientId: string;
  secret: string;
}): Promise<CredentialProfileResult> {
  await assertLocalRequest("credential profile");
  const outcome = await addCredentialProfile(input);
  if ("error" in outcome) return fail(outcome.error);
  refreshDashboard({ paths: ["/dashboard/settings"] });
  return { success: true, profileId: outcome.id };
}

/**
 * Switch the app Studio authenticates as. The cached token belongs to the
 * PREVIOUS credentials, so it is dropped here rather than left to expire —
 * otherwise the next call would still be made as the old app for up to nine
 * hours, which is precisely the confusion profiles exist to remove.
 */
export async function switchCredentialProfile(
  id: string,
): Promise<CredentialProfileResult> {
  await assertLocalRequest("credential profile");
  if (!(await setActiveCredentialProfile(id))) {
    return fail(`No credential profile named "${id}".`);
  }
  clearPayPalToken();
  refreshDashboard({ broadcast: true });
  return { success: true, profileId: id };
}

/** Forget a stored profile. `.env.local` cannot be removed this way. */
export async function removeCredentialProfile(
  id: string,
): Promise<CredentialProfileResult> {
  await assertLocalRequest("credential profile");
  await deleteCredentialProfile(id);
  clearPayPalToken();
  refreshDashboard({ paths: ["/dashboard/settings"] });
  return { success: true, profileId: id };
}
