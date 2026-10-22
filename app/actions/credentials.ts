"use server";

/**
 * Credential Server Actions — the "Test credentials" button, the shared
 * add-a-sandbox form, and the profile switcher.
 *
 * All of them are local-control actions: they read or rewrite the credentials
 * Studio authenticates with, so they take the same loopback gate the reset
 * and tunnel actions do rather than trusting proxy.ts alone.
 *
 * Adding a profile PROVES the pair against PayPal's sandbox before anything
 * is written. Studio has no other way to tell a sandbox credential from a
 * live one — the two tabs of a PayPal app hand out identically shaped
 * strings, and a live pair stored here would sit in the UI looking configured
 * while every call it made came back 401.
 */

import { randomUUID } from "node:crypto";

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  refreshDashboard,
  thrownMessage,
  refuseInSnapshot,
} from "@/app/actions/result";
import { addApiLog } from "@/lib/api-log-store";
import { CONNECTION_TEST_LOG_ID_PREFIX } from "@/lib/error-groups";
import { redactForStorage } from "@/lib/redact";
import {
  addCredentialProfile,
  deleteCredentialProfile,
  NO_SANDBOX_CREDENTIALS_MESSAGE,
  recordCredentialTest,
  resolveCredentials,
  revealCredentials,
  SANDBOX_ONLY_REFUSAL_MESSAGE,
  setActiveCredentialProfile,
} from "@/lib/credential-profiles";
import { deleteProfileDb, envDbPath } from "@/lib/db";
import {
  type ProfileActivation,
  withTunnelWebhookHandover,
} from "@/lib/tunnel";
import { reanchorPolling } from "@/lib/poller";
import { getApiBase, getApiBaseOverride, getMode, isOffline } from "@/lib/env";
import { explainPayPalError } from "@/lib/paypal-errors";
import {
  clearPayPalToken,
  endActivePayPalToken,
  OFFLINE_CLIENT_ID,
  OFFLINE_CLIENT_SECRET,
  type TokenTermination,
} from "@/lib/paypal-api";
import { MINT_TOKEN_ACTION } from "@/lib/mode-copy";
import { REPORTING_SCOPE, TOKEN_TERMINATE_PATH } from "@/lib/token-exchange";
import { logRefusal, PayPalApiError, paypalRequest } from "@/lib/paypal-http";
import {
  readCredentialProfilesForWrite,
  setDataSource,
} from "@/lib/state-store";
import {
  ADD_SANDBOX_HINT,
  credentialLooksPlausible,
  credentialShapeHint,
} from "@/lib/setup-credentials";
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
  appId?: string;
  scopeCount?: number;
  expiresInSeconds?: number;
  /** meaning / cause / fix, when PayPal refused. */
  explanation?: { meaning: string; cause: string; fix: string };
}>;

export type CredentialProfileResult = ActionResult<{
  profileId?: string;
  /** PayPal's app_id from the exchange that authorised the save. */
  appId?: string | null;
}>;

/**
 * The pair behind Settings' "Show credentials". Both fields are absent on the
 * failure path, so a caller that renders them has to have read `success`
 * first.
 */
export type RevealedCredentialsResult = ActionResult<{
  clientId?: string;
  secret?: string;
}>;

/** The token response, as far as these actions read it. */
interface TokenResponse {
  access_token?: unknown;
  app_id?: unknown;
  scope?: unknown;
  expires_in?: unknown;
}

/** The outcome of one token exchange, already recorded in the API log. */
interface ExchangeOutcome {
  status: number;
  /** The response body as text, redacted only on its way to storage. */
  rawBody: string;
  /** The parsed body when PayPal answered 2xx, otherwise null. */
  data: TokenResponse | null;
  /**
   * The failure, or null when PayPal answered with a token. For a
   * PayPalApiError this is its `message` through `thrownMessage`: method,
   * path, status and PayPal's body, verbatim. The add-sandbox form's
   * non-pair branch still shows it (#964); the Test credentials card reads
   * `apiError` instead.
   */
  error: string | null;
  /**
   * The same failure kept as the PayPalApiError it was, or null when the
   * exchange succeeded or the throw came from elsewhere. For a caller that
   * composes its own sentence: `testCredentials` logs a refusal's detail
   * once, under the reference its sentence names, and says a missing answer
   * in words (#914).
   */
  apiError: PayPalApiError | null;
}

/**
 * Whether PayPal refused the PAIR itself: a 401, or PayPal naming
 * `invalid_client` under any status. Overwhelmingly a Live pair pasted into a
 * sandbox-only tool. One rule for the save-time proof and the Test
 * credentials card, so the two cannot disagree about which refusal is the
 * credentials' fault.
 */
function pairRefused(exchange: ExchangeOutcome): boolean {
  return exchange.status === 401 || exchange.rawBody.includes("invalid_client");
}

/**
 * The Test credentials card's error line (#914), or null when the test
 * passed.
 *
 * Two audiences, as #826 split them for the sync path: the card gets what
 * happened, what it means for this profile and what to do next, and the
 * terminal gets the detail. A refusal's detail (PayPal's JSON, its error code
 * and its debug id) is logged under the reference the last sentence names
 * (`logRefusal`); a missing answer is logged the way `failMint` logs one
 * (app/actions/result.ts), with the transport's own words and no reference,
 * since PayPal said nothing to look up. The card used to render
 * `PayPalApiError.message` verbatim, which put the raw `invalid_client` body,
 * or `POST /v1/oauth2/token failed (network)`, above explainer rows that
 * already say it in words.
 */
async function failedTestMessage(
  profile: string,
  offline: boolean,
  exchange: ExchangeOutcome,
): Promise<string | null> {
  const failure = exchange.apiError;
  // Not PayPal's client: a pass, a 200 with no token, or a messageless
  // throw, each of which `error` already says in Studio's words.
  if (!failure) return exchange.error;

  if (failure.status === null) {
    // A refused redirect keeps its own one-line diagnosis, as `failMint`
    // does (#274): it names a misconfigured base, not a dropped connection.
    if (failure.reason === "redirect") return exchange.error;
    console.error(
      `[studio] the credential test for "${profile}" got no response.`,
      failure,
    );
    const host = new URL(await getApiBase()).host;
    return offline
      ? `Studio's own emulator on ${host} did not answer the credential ` +
          "test. Check that the dev server is still running, then test again."
      : `PayPal did not answer the credential test for "${profile}" on ` +
          `${host}, so Studio recorded nothing about those credentials. ` +
          "Check this machine's connection to PayPal, then test again.";
  }

  if (pairRefused(exchange)) {
    const what = `PayPal refused the credentials in "${profile}"`;
    return (
      `${what} (${failure.status}), so Studio cannot read from or send to ` +
      "that sandbox with them. Studio only accepts the pair from the Sandbox " +
      "tab of your PayPal app, not the Live tab. Add the sandbox again " +
      `${ADD_SANDBOX_HINT}. ` +
      logRefusal(failure, what)
    );
  }
  const what = `PayPal answered the credential test for "${profile}" with ${failure.status}`;
  return (
    `${what} instead of a token, so Studio could not confirm those ` +
    "credentials work. The rows below say what that status usually means. " +
    "Test them again once it is fixed. " +
    logRefusal(failure, what)
  );
}

/**
 * PayPal's sandbox token endpoint. The save-time proof goes here and nowhere
 * else — not through `getApiBase()`, which resolves to the local emulator
 * while Studio is offline. The emulator accepts any non-empty pair, so
 * proving credentials through it would prove nothing and would store a live
 * pair as if PayPal had blessed it.
 *
 * The STUDIO_PAYPAL_API_BASE test seam still wins, because the e2e suite
 * stands in for PayPal there and is already fenced to loopback origins
 * (lib/env.ts `getApiBaseOverride`).
 */
const SANDBOX_API_BASE = "https://api-m.sandbox.paypal.com";

/**
 * Exchange one credential pair for a token and record the attempt in the API
 * log, redacted by the same rule as any other request (lib/api-log-store),
 * which is what puts it in front of the token inspector on the Settings page.
 *
 * Shared by the "Test credentials" button and the save-time proof so the two
 * cannot drift: one exchange, one redaction, one log shape. Recording is
 * best-effort — a log write that fails must not turn a successful exchange
 * into an error.
 *
 * One attempt, always: an exchange that quietly retries hides how the
 * credentials behave, and a wrong secret is not a transient failure.
 */
async function exchangeCredentials(args: {
  clientId: string;
  secret: string;
  /** Absolute base, when the exchange must not follow the current mode. */
  baseUrl?: string;
  /** The API log's `target` column: emulator | sandbox. */
  target: string;
}): Promise<ExchangeOutcome> {
  const startedAt = Date.now();
  const outcome: ExchangeOutcome = {
    status: 0,
    rawBody: "",
    data: null,
    error: null,
    apiError: null,
  };

  try {
    const res = await paypalRequest<TokenResponse>("/v1/oauth2/token", {
      method: "POST",
      ...(args.baseUrl && { baseUrl: args.baseUrl }),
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
    // `thrownMessage` keeps a non-empty `err.message` ahead of the sentence
    // below (#431), so for PayPal's client `error` is PayPalApiError.message
    // verbatim, PayPal's `invalid_client` body included. Only a messageless
    // throw reaches the sentence, which names the pair as the next step
    // because the pair is the one thing the developer controls here.
    outcome.apiError = apiError;
    outcome.error = thrownMessage(
      "complete the token exchange",
      err,
      "Check the client id and secret, then test the app again.",
    );
  }

  const redacted = redactForStorage({
    path: "/v1/oauth2/token",
    requestBody: "grant_type=client_credentials",
    responseBody: outcome.rawBody,
  });
  await addApiLog({
    // The prefix is how the recurring-error inbox says Studio's own check
    // made this call rather than the developer's app (lib/error-groups.ts).
    id: `${CONNECTION_TEST_LOG_ID_PREFIX}${randomUUID()}`,
    method: "POST",
    path: "/v1/oauth2/token",
    status: outcome.status,
    durationMs: Date.now() - startedAt,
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

/**
 * Exchange the ACTIVE profile's credentials for a token, right now, and say
 * what happened.
 *
 * Deliberately NOT `getPayPalToken()`: that returns a cached token, and a
 * button called "Test credentials" that answers from a cache tests nothing.
 * This performs the exchange every time, and does not populate the cache
 * either — a test is a question, not a login.
 */
export async function testCredentials(): Promise<TestCredentialsResult> {
  await assertLocalRequest("credential test");
  const frozen = refuseInSnapshot("Testing credentials");
  if (frozen) return frozen;

  const [credentials, mode, offline] = await Promise.all([
    resolveCredentials(),
    getMode(),
    isOffline(),
  ]);

  // Offline the emulator's own pair is what the dashboard authenticates with,
  // so testing anything else would test a credential Studio does not use.
  // Online with no stored profile there is nothing to test at all.
  if (!offline && !credentials) return fail(NO_SANDBOX_CREDENTIALS_MESSAGE);
  const clientId = offline ? OFFLINE_CLIENT_ID : (credentials?.clientId ?? "");
  const secret = offline ? OFFLINE_CLIENT_SECRET : (credentials?.secret ?? "");
  const profile = offline ? "offline emulator" : (credentials?.label ?? "");

  const exchange = await exchangeCredentials({
    clientId,
    secret,
    target: offline ? "emulator" : mode,
  });

  const appId =
    typeof exchange.data?.app_id === "string" ? exchange.data.app_id : null;

  // Write what the exchange just proved onto the profile it authenticated as,
  // in BOTH directions. This is what the sidebar badge and the "Verified"
  // line on the Settings card read: without it a profile written into
  // state.json outside the add flow stayed `sandbox ?` forever, and a secret
  // rotated at PayPal stayed green. The emulator pair is skipped — it is not
  // a stored profile and has nothing to record against.
  //
  // Only when PayPal ANSWERED, though: `status` is 0 for a timeout, a DNS
  // failure or PayPal being down (lib/paypal-http throws with a null status
  // for those). Recording `lastTestOk: false` there stated a verdict on the
  // credentials from evidence about the network, so a dropped wifi
  // connection turned a perfectly good profile red and left it reading
  // "Failed" — which on this card means "refused by PayPal" — until the next
  // successful test. The result below still reports the failure to the
  // developer; it just does not write it down as something we learned about
  // the pair.
  if (!offline && credentials && exchange.status > 0) {
    await recordCredentialTest(credentials.profileId, {
      ok: exchange.error === null,
      appId,
      testedAt: nowIso(),
    });
  }

  // The explainer's first entry is the most specific match — `invalid_client`
  // for a rejected exchange, which is where credentials from the wrong
  // environment are named.
  const [explanation] = exchange.error
    ? explainPayPalError(exchange.status, exchange.rawBody)
    : [];
  const error = await failedTestMessage(profile, offline, exchange);
  const scope =
    typeof exchange.data?.scope === "string" ? exchange.data.scope : "";
  const result: TestCredentialsResult = {
    success: exchange.error === null,
    profile,
    mode,
    ...(appId && { appId }),
    ...(exchange.error === null && {
      scopeCount: scope.split(/\s+/).filter(Boolean).length,
    }),
    ...(typeof exchange.data?.expires_in === "number" && {
      expiresInSeconds: exchange.data.expires_in,
    }),
    ...(error && { error }),
    ...(explanation && {
      explanation: {
        meaning: explanation.meaning,
        cause: explanation.cause,
        fix: explanation.fix,
      },
    }),
  };

  // The Settings page reads both the profile list and the recorded exchanges,
  // so it has to re-render for the test to be visible in the inspector.
  refreshDashboard({ paths: ["/dashboard/settings", "/dashboard/requests"] });
  return result;
}

/**
 * What MINT_TOKEN_ACTION reports. `scopeGranted` is whether the token PayPal
 * minted after ending the old one carries REPORTING_SCOPE: false means the
 * feature really is off, which the sync menu shows as a warning rather than
 * a success.
 */
export type MintTokenResult = ActionResult<{
  message?: string;
  scopeGranted?: boolean;
}>;

/**
 * The sync menu's MINT_TOKEN_ACTION (#1024): end the access token PayPal
 * keeps handing the active sandbox app, mint a new one, and say whether it
 * carries the reporting scope.
 *
 * PayPal hands the same token back to every exchange until it expires, so
 * a feature enabled on the app after it was issued stays out of reach for up
 * to nine hours. Ending it is the one way to get a token minted after the
 * change. Sandbox only: `endActivePayPalToken` refuses the emulator before
 * anything is sent.
 *
 * The terminate call is recorded on API Requests like the credential test's
 * exchange, through the same `redactForStorage` the recording proxy uses,
 * which masks the bearer token in its body. The Basic header is never
 * stored at all.
 */
export async function mintNewToken(): Promise<MintTokenResult> {
  await assertLocalRequest("token mint");
  const frozen = refuseInSnapshot("Minting a new token");
  if (frozen) return frozen;

  let ended: TokenTermination;
  try {
    ended = await endActivePayPalToken();
  } catch (err) {
    return fail(
      thrownMessage(
        "mint a new token",
        err,
        `Check the sandbox app named in the header, then press "${MINT_TOKEN_ACTION}" again.`,
      ),
    );
  }

  const redacted = redactForStorage({
    path: TOKEN_TERMINATE_PATH,
    requestBody: ended.requestBody,
    responseBody: ended.responseBody,
  });
  await addApiLog({
    // Studio's own call, not the developer's app: the same prefix keeps it
    // out of the app's health counts (lib/error-groups.ts).
    id: `${CONNECTION_TEST_LOG_ID_PREFIX}${randomUUID()}`,
    method: "POST",
    path: TOKEN_TERMINATE_PATH,
    status: ended.status,
    durationMs: ended.durationMs,
    target: "sandbox",
    requestHeaders: {
      authorization: "Basic ••••••••",
      "content-type": "application/x-www-form-urlencoded",
    },
    requestBody: redacted.requestBody,
    responseBody: redacted.responseBody,
    createdAt: nowIso(),
  }).catch(() => undefined);
  refreshDashboard({ paths: ["/dashboard/requests"] });

  const profile = `"${ended.label}"`;
  if (ended.error) {
    if (ended.status === 0) {
      return fail(
        `PayPal did not answer the request to end the token for ${profile}, ` +
          "so the old token is still in use. Check this machine's " +
          `connection to PayPal, then press "${MINT_TOKEN_ACTION}" again.`,
      );
    }
    const what = `PayPal refused to end the token for ${profile} (${ended.status})`;
    return fail(
      `${what}, so it keeps handing out the old token until it expires, up ` +
        "to nine hours after it was issued. The call is on API Requests. " +
        logRefusal(ended.error, what),
    );
  }

  if (ended.mintError) {
    const what = `PayPal ended the old token for ${profile}, but Studio could not mint a new one`;
    // A PayPalApiError is PayPal's raw answer: the terminal keeps it under
    // the reference the sentence names. Anything else (the 401 sentence
    // mintToken writes for a refused pair) is already the reader's words.
    const detail =
      ended.mintError instanceof PayPalApiError
        ? logRefusal(ended.mintError, what)
        : ended.mintError.message;
    return fail(
      `${what}. The next sync asks PayPal for one again on its own, so ` +
        `sync again in a moment. ${detail}`,
    );
  }

  if (ended.scopes?.includes(REPORTING_SCOPE)) {
    return {
      success: true,
      scopeGranted: true,
      message:
        `PayPal ended the old token for ${profile}, and the new one carries ` +
        "the reporting scope. Sync again to read Transaction Search. PayPal " +
        "can take up to three hours to publish a transaction there.",
    };
  }
  return {
    success: true,
    scopeGranted: false,
    message:
      `PayPal ended the old token for ${profile}, and the new one still ` +
      "does not carry the reporting scope, so Transaction Search is off for " +
      'this app. Turn on the "Transaction Search" feature at ' +
      "developer.paypal.com → Apps & Credentials, then press " +
      `"${MINT_TOKEN_ACTION}" again.`,
  };
}

/**
 * Store a new sandbox app as a profile. The secret goes to the data dir.
 *
 * The order is the whole point: shape hints, then a REAL sandbox token
 * exchange with the submitted pair, and only then a write. Nothing is
 * persisted for a pair PayPal refuses — a stored-but-broken profile is worse
 * than no profile, because it makes the dashboard look connected and turns
 * every subsequent failure into a mystery.
 *
 * `activateAsDataSource` separates the two callers. The first-run wizard is
 * the developer saying "connect me", so it flips the data source to real. The
 * header "+" and Settings are the developer adding an app while already
 * running; whether Studio is pointed at sandbox or offline stays their
 * explicit choice, and silently switching it under them would move the data
 * every open page is showing.
 */
export async function saveCredentialProfile(input: {
  label: string;
  clientId: string;
  secret: string;
  notes?: string | null;
  accountEmail?: string | null;
  activateAsDataSource?: boolean;
}): Promise<CredentialProfileResult> {
  await assertLocalRequest("credential profile");
  const frozen = refuseInSnapshot("Saving a sandbox app");
  if (frozen) return frozen;

  const label = input.label.trim();
  const clientId = input.clientId.trim();
  const secret = input.secret.trim();
  if (!label) return fail("Give the sandbox a name.");
  // Shape first, so an obviously truncated paste is answered instantly rather
  // than after a round trip to PayPal that says the same thing less clearly.
  // `credentialLooksPlausible` is the gate; the hint is only the wording, and
  // it says nothing about an empty field — hence the fallback.
  if (
    !credentialLooksPlausible(clientId) ||
    !credentialLooksPlausible(secret)
  ) {
    return fail(
      credentialShapeHint(clientId, "clientId") ??
        credentialShapeHint(secret, "clientSecret") ??
        "Both a client ID and a secret are required.",
    );
  }

  const exchange = await exchangeCredentials({
    clientId,
    secret,
    baseUrl: getApiBaseOverride() ?? SANDBOX_API_BASE,
    target: "sandbox",
  });
  if (exchange.error) {
    // The wrong-credentials case is overwhelmingly a Live pair pasted into a
    // sandbox-only tool, so the message says that rather than repeating
    // PayPal's own wording, which does not mention environments at all.
    if (pairRefused(exchange)) return fail(SANDBOX_ONLY_REFUSAL_MESSAGE);
    const [explanation] = explainPayPalError(exchange.status, exchange.rawBody);
    return fail(
      explanation ? `${exchange.error} ${explanation.fix}` : exchange.error,
    );
  }

  const appId =
    typeof exchange.data?.app_id === "string" ? exchange.data.app_id : null;
  const outcome = await addCredentialProfile({
    label,
    clientId,
    secret,
    notes: input.notes,
    accountEmail: input.accountEmail,
  });
  if ("error" in outcome) return fail(outcome.error);

  // The exchange above IS this profile's first verification, recorded through
  // the same single writer the "Test credentials" button uses. Writing those
  // fields as part of the insert made this a second writer, and the two
  // disagreed: a profile saved here looked permanently verified while a test
  // run later could not change it.
  await recordCredentialTest(outcome.id, {
    ok: true,
    appId,
    testedAt: nowIso(),
  });

  // A newly added app is the one the developer wants to be, so it becomes
  // active either way — and an activation is never just a state write, which
  // is what `activateProfile` is for. This path used to do the token half
  // alone: with a tunnel up under the previous app, adding a sandbox through
  // the form left the PayPal endpoint registered under that app, so its
  // deliveries were filed against ITS database file and verified with the NEW
  // profile's token — refused every time, recorded unverified, never
  // forwarded — while the header showed the tunnel active with no error.
  await activateProfile({ activating: outcome.id }, async () => {
    await setActiveCredentialProfile(outcome.id);
    if (input.activateAsDataSource) await setDataSource("real");
  });

  refreshDashboard({ broadcast: true });
  return { success: true, profileId: outcome.id, appId };
}

/**
 * Switch the app Studio authenticates as. Everything that has to move with
 * the switch moves inside `activateProfile` — the tunnel's PayPal
 * registration, the cached token and the poll watermark.
 *
 * An id that names nothing is refused BEFORE any of that runs. A tab left
 * open across a delete posts a stale id, and the activation machinery then
 * spent all three on a change that did not happen: the live webhook endpoint
 * was deleted and re-created under the very same profile (a new id against
 * that app's cap of ten, and a second or two in which PayPal delivered to an
 * endpoint Studio had already forgotten), a token good for nine hours was
 * dropped, and the poll relay was re-anchored and restarted. Read through
 * the WRITE reader, so an unreadable `credential_profiles` still says so
 * rather than reporting every stored profile as missing.
 */
export async function switchCredentialProfile(
  id: string,
): Promise<CredentialProfileResult> {
  await assertLocalRequest("credential profile");
  const frozen = refuseInSnapshot("Switching sandbox apps");
  if (frozen) return frozen;
  if (!readCredentialProfilesForWrite().some((p) => p.id === id)) {
    return fail(`No credential profile named "${id}".`);
  }
  const switched = await activateProfile({ activating: id }, () =>
    setActiveCredentialProfile(id),
  );
  // Deleted between that check and this write: rare, and the handover has
  // already put the registration back under the profile that is still
  // active, so the developer is told the same thing either way.
  if (!switched) return fail(`No credential profile named "${id}".`);
  refreshDashboard({ broadcast: true });
  return { success: true, profileId: id };
}

/**
 * Hand one stored profile's client id and secret back to Settings.
 *
 * The loopback gate is the whole authorisation here, and it is the same one
 * the destructive actions take: a Server Action is a public endpoint, and
 * this one answers with a credential, so a request that did not come from
 * this machine must not reach the state file at all.
 *
 * Nothing is logged and nothing is revalidated: reading a value changes no
 * state, and the one thing this returns is the one thing that must never
 * land in the API log.
 */
export async function revealCredentialProfile(
  id: string,
): Promise<RevealedCredentialsResult> {
  await assertLocalRequest("credential reveal");
  const pair = await revealCredentials(id);
  if (!pair) return fail(`No credential profile named "${id}".`);
  return { success: true, ...pair };
}

/**
 * Forget a stored profile, and its data only when asked.
 *
 * `deleteData` defaults to keeping the file. The rows in it — subscribers
 * above all — arrived by webhook and cannot be re-fetched from PayPal, so a
 * mis-click on a Delete button is not consent to destroy them. The kept file
 * is reachable by hand (`.studio/sandbox.<id>.db`) rather than
 * automatically: re-adding the same sandbox app mints a DIFFERENT id, because
 * ids are minted against the files on disk as well as the stored profiles
 * (`addCredentialProfile`). It has to be that way round — while the slug was
 * free again, the second "Marketplace" reopened the first one's database and
 * showed a new PayPal app the previous account's subscribers.
 *
 * The data source is deliberately NOT touched, even when this deletes the
 * last one. Returning it to null would make the first-run gate
 * (app/dashboard/layout.tsx) fire again and bounce a developer who is simply
 * tidying up into the setup wizard. With no profiles left, mode resolution
 * already reports offline (lib/state-store's `envForDataSource`), so Studio
 * falls back to the emulator and the layout banner asks for a sandbox.
 *
 * Only the id that came BACK from `deleteCredentialProfile` reaches the
 * filesystem. The id this action is given used to go straight to
 * `deleteProfileDb`, existing profile or not, and `sandbox.` + `/../offline`
 * + `.db` joins to `offline.db` — so a delete for a profile that did not
 * exist destroyed the offline environment's database instead.
 */
export async function removeCredentialProfile(
  id: string,
  options: { deleteData?: boolean } = {},
): Promise<CredentialProfileResult> {
  await assertLocalRequest("credential profile");
  const frozen = refuseInSnapshot("Removing a sandbox app");
  if (frozen) return frozen;
  const removed = await activateProfile({ removing: id }, async () => {
    const gone = await deleteCredentialProfile(id);
    if (gone && options.deleteData) {
      // Last, and inside the activation: the unlink is the one fallible
      // destructive step here, and it must not be able to strand the
      // recoverable ones. It ran BEFORE the tunnel was re-claimed, so a
      // Windows EBUSY (a handle still open on the file) threw out of this
      // action with the profile already deleted, the endpoint already
      // released, and nothing left to re-register it.
      try {
        await deleteProfileDb(gone.id);
      } catch (err) {
        console.warn(
          `[studio] Deleted the profile "${gone.id}" but could not delete ` +
            `its database file: ${
              err instanceof Error ? err.message : String(err)
            }. ${envDbPath({
              sandbox: gone.id,
            })} is still there; remove it by hand if you meant its data to go.`,
        );
      }
    }
    return gone;
  });
  refreshDashboard({ broadcast: true });
  return { success: true, profileId: removed?.id ?? id };
}

/**
 * Every path that changes WHICH sandbox app Studio authenticates as goes
 * through here. Three things have to happen around such a change, and a call
 * site that remembers two of them is a bug that hides for a whole session:
 *
 *   • the tunnel's PayPal registration moves to the newly active app
 *     (`withTunnelWebhookHandover`, which also decides when moving it would
 *     be pointless churn);
 *   • the cached token is dropped — it belongs to the app that was active
 *     before, and it is good for up to nine hours, so the next PayPal call
 *     would still be made as the old app: exactly the confusion profiles
 *     exist to remove;
 *   • the poll relay is re-anchored, because its watermark is per process
 *     and per profile (`reanchorPolling`).
 *
 * That is not hypothetical tidiness. `saveCredentialProfile` activates the
 * app it just stored and did the token drop only, so adding a sandbox while a
 * tunnel was up left every delivery unverifiable and unforwarded until the
 * developer restarted the tunnel.
 *
 * The two last steps run in a `finally` for the same reason the handover
 * claims in one: a change that threw half way through is exactly when a
 * stale token and a stale watermark are most harmful.
 */
async function activateProfile<T>(
  change: ProfileActivation,
  apply: () => Promise<T>,
): Promise<T> {
  return withTunnelWebhookHandover(change, async () => {
    try {
      return await apply();
    } finally {
      clearPayPalToken();
      await reanchorPolling();
    }
  });
}
