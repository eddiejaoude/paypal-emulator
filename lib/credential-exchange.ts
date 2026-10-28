/**
 * One credential exchange, made on purpose: the "Test credentials" button,
 * the save-time proof behind the add-sandbox form, and Health's "PayPal API
 * authentication" check all ask PayPal for a token NOW and want to know
 * exactly what it said.
 *
 * Kept apart from lib/paypal-api.ts, whose token cache serves every other
 * caller: this module records attempts in the API log, so it depends on the
 * log store, and the PayPal client every sync and webhook path imports
 * should not carry that along.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { addApiLog } from "@/lib/api-log-store";
import { CONNECTION_TEST_LOG_ID_PREFIX } from "@/lib/error-groups";
import { nowIso } from "@/lib/now";
import { logRefusal, PayPalApiError, paypalRequest } from "@/lib/paypal-http";
import { redactForStorage } from "@/lib/redact";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";

/** The token response, as far as a credential exchange reads it. */
interface TokenResponse {
  access_token?: unknown;
  app_id?: unknown;
  scope?: unknown;
  expires_in?: unknown;
}

/** The outcome of one credential exchange. */
export interface CredentialExchange {
  /** PayPal's HTTP status, or 0 when no answer arrived at all. */
  status: number;
  /** How long the exchange took, up to PayPal's answer or the failure. */
  durationMs: number;
  /** The response body as text, redacted only on its way to storage. */
  rawBody: string;
  /** The parsed body when PayPal answered 2xx, otherwise null. */
  data: TokenResponse | null;
  /**
   * The failure, or null when PayPal answered with a token. For a thrown
   * error with a message this is that message: for a PayPalApiError the
   * method, path, status and PayPal's body, verbatim. The add-sandbox form's
   * non-pair branch still shows it (#964); the Test credentials card and
   * Health read `apiError` instead.
   */
  error: string | null;
  /**
   * The same failure kept as the PayPalApiError it was, or null when the
   * exchange succeeded or the throw came from elsewhere. For a caller that
   * composes its own sentence: `testCredentials` and Health log a refusal's
   * detail once, under the reference their sentence names, and say a
   * missing answer in words (#914, #1023).
   */
  apiError: PayPalApiError | null;
}

/**
 * Whether PayPal refused the PAIR itself: a 401, or PayPal naming
 * `invalid_client` under any status. Overwhelmingly a Live pair pasted into a
 * sandbox-only tool. One rule for the save-time proof, the Test credentials
 * card and Health, so none of them can disagree about which refusal is the
 * credentials' fault.
 */
export function pairRefused(exchange: CredentialExchange): boolean {
  return exchange.status === 401 || exchange.rawBody.includes("invalid_client");
}

/**
 * The sentence for a refused pair, in PayPal Emulator's words, for the Test
 * credentials card and Health alike so the two cannot drift. PayPal's own
 * answer is logged under the reference the last sentence names
 * (`logRefusal`, #914), never shown.
 */
export function refusedPairMessage(
  profile: string,
  exchange: CredentialExchange,
): string {
  const what = `PayPal refused the credentials in "${profile}"`;
  return (
    `${what} (${exchange.status}), so PayPal Emulator cannot read from or send to ` +
    "that sandbox with them. PayPal Emulator only accepts the pair from the Sandbox " +
    "tab of your PayPal app, not the Live tab. Add the sandbox again " +
    `${ADD_SANDBOX_HINT}.` +
    (exchange.apiError ? ` ${logRefusal(exchange.apiError, what)}` : "")
  );
}

/**
 * Exchange one credential pair for a token, right now, and by default record
 * the attempt in the API log, redacted by the same rule as any other request
 * (lib/api-log-store), which is what puts it in front of the token inspector
 * on the Settings page.
 *
 * Deliberately NOT `getPayPalToken()`: that answers from the cache for up to
 * a token's lifetime, so a check built on it passes through a dropped
 * connection or a PayPal incident (#1023). This performs the exchange every
 * time and does not populate the cache either: a check is a question, not a
 * login.
 *
 * Shared by the "Test credentials" button, the save-time proof and Health's
 * "PayPal API authentication" check so they cannot drift: one exchange, one
 * redaction, one log shape. The two the developer starts by hand are
 * recorded; Health passes `record: false`, because it runs on every Health
 * page load and every rail badge refresh, and a row per run would push the
 * developer's own app's exchanges off the token inspector and count as new
 * requests in the API Requests badge. Recording is best-effort: a log write
 * that fails must not turn a successful exchange into an error.
 *
 * One attempt, always: an exchange that quietly retries hides how the
 * credentials behave, and a wrong secret is not a transient failure.
 */
export async function exchangeCredentials(args: {
  clientId: string;
  secret: string;
  /** Absolute base, when the exchange must not follow the current mode. */
  baseUrl?: string;
  /** The API log's `target` column: emulator | sandbox. */
  target: string;
  /** Whether to write the attempt to the API log. Defaults to true. */
  record?: boolean;
  /** The HTTP client's deadline, when its default is too long to wait. */
  timeoutMs?: number;
}): Promise<CredentialExchange> {
  const startedAt = Date.now();
  const outcome: CredentialExchange = {
    status: 0,
    durationMs: 0,
    rawBody: "",
    data: null,
    error: null,
    apiError: null,
  };

  try {
    const res = await paypalRequest<TokenResponse>("/v1/oauth2/token", {
      method: "POST",
      ...(args.baseUrl && { baseUrl: args.baseUrl }),
      ...(args.timeoutMs !== undefined && { timeoutMs: args.timeoutMs }),
      basicAuth: Buffer.from(`${args.clientId}:${args.secret}`).toString(
        "base64",
      ),
      formBody: "grant_type=client_credentials",
      retries: 0,
      // Never re-authenticate. This call proves a pair with basic auth and
      // carries no bearer, and the HTTP client already skips its 401 retry
      // for the token path, so a 401 here is the pair's own answer; stating
      // it here keeps the intent on the page.
      retryOn401: false,
    });
    outcome.status = res.status;
    outcome.rawBody = res.rawText;
    outcome.data = res.data;
    if (typeof res.data.access_token !== "string") {
      outcome.error = "PayPal answered 200 without an access token.";
    }
  } catch (err) {
    const apiError = err instanceof PayPalApiError ? err : null;
    outcome.status = apiError?.status ?? 0;
    outcome.rawBody = apiError?.rawBody() ?? "";
    outcome.apiError = apiError;
    // `thrownMessage`'s rule (app/actions/result.ts, #431), which a lib
    // module cannot import (lib/mode-copy.ts records why): a non-empty
    // message wins, so for PayPal's client `error` is PayPalApiError.message
    // verbatim, PayPal's `invalid_client` body included. Only a messageless
    // throw gets the sentence, which names the pair as the next step because
    // the pair is the one thing the developer controls here.
    if (err instanceof Error && err.message !== "") {
      outcome.error = err.message;
    } else {
      console.error(
        "[paypal-emulator] could not complete the token exchange: the failure carried no message.",
        err,
      );
      outcome.error =
        "PayPal Emulator could not complete the token exchange. Check the client id " +
        "and secret, then test the app again.";
    }
  }
  outcome.durationMs = Date.now() - startedAt;
  if (args.record === false) return outcome;

  const redacted = redactForStorage({
    path: "/v1/oauth2/token",
    requestBody: "grant_type=client_credentials",
    responseBody: outcome.rawBody,
  });
  await addApiLog({
    // The prefix is how the recurring-error inbox says PayPal Emulator's own check
    // made this call rather than the developer's app (lib/error-groups.ts).
    id: `${CONNECTION_TEST_LOG_ID_PREFIX}${randomUUID()}`,
    method: "POST",
    path: "/v1/oauth2/token",
    status: outcome.status,
    durationMs: outcome.durationMs,
    target: args.target,
    requestHeaders: {
      // The Basic header carries the pair itself, so it is never stored — not
      // even truncated, since the client id half is recoverable from a prefix.
      authorization: "Basic ••••••••",
      "content-type": "application/x-www-form-urlencoded",
    },
    requestBody: redacted.requestBody,
    responseBody: redacted.responseBody,
    createdAt: nowIso(),
  }).catch(() => undefined);

  return outcome;
}
