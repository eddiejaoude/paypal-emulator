import "server-only";

import { hasDeveloperProxyCall } from "@/lib/api-log-store";
import { hasForwardUrl } from "@/lib/env";
import {
  JOURNEY_SOURCE_IDS,
  type SelectableSourceId,
} from "@/lib/journey-model";
import { savedJourneySources } from "@/lib/journey-store";
import {
  ADD_SANDBOX_APP_HREF,
  FORWARD_TARGET_HREF,
  SANDBOX_APP_LABEL,
  SET_FORWARD_TARGET_NEXT_STEP,
} from "@/lib/mode-copy";
import { getConfig, hasStoredCredentials, setConfig } from "@/lib/state-store";
import {
  hasAcceptedRealDelivery,
  hasHandlerVerifiedDelivery,
  latestHandlerVerification,
  readWebhookCertFetchedAt,
} from "@/lib/webhook-store";
import type { HandlerVerificationState } from "@/lib/webhook-policy";

/**
 * The first-session card on the Overview (#1027): five rows a new install
 * works through, each a link to the control that does it and a tick derived
 * from data PayPal Emulator already stores. No evidence pipeline of its own and no
 * second stepper: the guided journey recorder (#444) is still the place that
 * proves the whole loop, and the card sends the developer there.
 *
 * Every tick has to be true when it is shown, so each one reads the store
 * that holds the fact rather than a flag the card sets for itself:
 *
 *   connect  a call through the recording proxy that is not a seeded sample,
 *            not PayPal Emulator's own credential test, not sent by PayPal Emulator itself
 *            (API Explorer, replay, workflow, Test Lab, example store), and
 *            not captured by an example-store or Test Lab recording
 *            (hasDeveloperProxyCall);
 *   record   a saved journey recorded from the developer's application
 *            (savedJourneySources). Example-store and Test Lab journeys are
 *            named instead of ticked;
 *   forward  a forward target in effect, from Settings or the environment
 *            (hasForwardUrl), AND a real delivery the handler accepted 2xx
 *            (hasAcceptedRealDelivery). A target alone is not delivery: the
 *            app behind it may not be running, and the header chip can say
 *            so while this row claims the opposite (#1181). The card never
 *            dials the target itself;
 *   sandbox  a stored sandbox app (hasStoredCredentials);
 *   verify   the handler verified a real delivery (#1268), real meaning the
 *            rows the forward tick counts (no sample, no Test Lab fault
 *            case): its verify-webhook-signature call about one answered
 *            SUCCESS, or it fetched the signing certificate while one was
 *            in flight (hasHandlerVerifiedDelivery), or it has fetched the
 *            certificate at all (readWebhookCertFetchedAt), because a
 *            handler caches the certificate and a later delivery cannot
 *            show the fetch. A FAILURE leaves it undone and says where to
 *            look; a fault case's FAILURE is the correct answer, so it is
 *            not one.
 */

/**
 * The state.json key holding the dismissal, stored the way lib/mcp/enabled.ts
 * stores its flag. state.json is one file for the whole install, outside
 * every per-profile database, so a dismissal holds across restarts and
 * profile switches alike.
 */
const DISMISSED_KEY = "first_session_dismissed";

export async function isFirstSessionDismissed(): Promise<boolean> {
  return (await getConfig(DISMISSED_KEY, "false")) === "true";
}

/** One way only: the card does not come back once dismissed. */
export async function dismissFirstSession(): Promise<void> {
  await setConfig(DISMISSED_KEY, "true");
}

/** What the five ticks are derived from, read once per render. */
export interface FirstSessionFacts {
  developerCall: boolean;
  /** The sources of every saved journey, each named once. */
  journeySources: readonly SelectableSourceId[];
  forwardTarget: boolean;
  /** A real delivery, not a sample or a fault test, the handler accepted. */
  acceptedDelivery: boolean;
  sandboxApp: boolean;
  /** A real delivery the handler verified, by postback or certificate. */
  verifiedDelivery: boolean;
  /** The handler has fetched the signing certificate. */
  certFetched: boolean;
  /** The most recent handler stamp on a real delivery, or null. */
  latestHandlerVerification: HandlerVerificationState | null;
}

export async function readFirstSessionFacts(): Promise<FirstSessionFacts> {
  const [
    developerCall,
    journeySources,
    acceptedDelivery,
    verifiedDelivery,
    certFetchedAt,
    latest,
  ] = await Promise.all([
    hasDeveloperProxyCall(),
    savedJourneySources(),
    hasAcceptedRealDelivery(),
    hasHandlerVerifiedDelivery(),
    readWebhookCertFetchedAt(),
    latestHandlerVerification(),
  ]);
  return {
    developerCall,
    journeySources,
    forwardTarget: hasForwardUrl(),
    acceptedDelivery,
    sandboxApp: hasStoredCredentials(),
    verifiedDelivery,
    certFetched: certFetchedAt !== null,
    latestHandlerVerification: latest,
  };
}

export type FirstSessionStepId =
  "connect" | "record" | "forward" | "sandbox" | "verify";

/** Where verifying a delivery, by postback or by certificate, is explained. */
const VERIFY_WEBHOOK_HREF =
  "/docs/webhooks#signature-verification-real-even-offline";

export interface FirstSessionStep {
  id: FirstSessionStepId;
  /** The link's visible text: what the developer does there. */
  label: string;
  href: string;
  done: boolean;
  /** One sentence: what the tick rests on, or what is still missing. */
  detail: string;
}

/** How a non-application journey source is named in the record row. */
const OTHER_SOURCE_NAMES: Record<Exclude<SelectableSourceId, "app">, string> = {
  example: "example store",
  testlab: "Test Lab",
};

/**
 * The record row's sentence when journeys are saved but none came from the
 * application: say which sources they came from rather than tick, because an
 * example-store or Test Lab journey proves PayPal Emulator and PayPal, not the
 * developer's app (SOURCES in lib/journey-model.ts).
 *
 * Named in JOURNEY_SOURCE_IDS order, not in the order the store returned
 * them: a DISTINCT has no order of its own, and copy must not depend on one.
 */
function otherSourcesDetail(sources: readonly SelectableSourceId[]): string {
  const names: string[] = [];
  for (const id of JOURNEY_SOURCE_IDS) {
    if (id !== "app" && sources.includes(id)) {
      names.push(OTHER_SOURCE_NAMES[id]);
    }
  }
  return `Only ${names.join(" and ")} recordings are saved so far. They prove PayPal Emulator and PayPal, not your app, so record one from your application.`;
}

export function firstSessionSteps(
  facts: FirstSessionFacts,
): FirstSessionStep[] {
  const appJourney = facts.journeySources.includes("app");
  const otherJourneys = facts.journeySources.some((source) => source !== "app");
  const forwarded = facts.forwardTarget && facts.acceptedDelivery;
  const verified = facts.verifiedDelivery || facts.certFetched;
  return [
    {
      id: "connect",
      label: "Connect your app",
      href: "/dashboard/connect",
      done: facts.developerCall,
      detail: facts.developerCall
        ? "PayPal Emulator's proxy has recorded a call from your app."
        : "Send one request from your app through PayPal Emulator's proxy. Sample requests, the credential test and calls PayPal Emulator sends itself, such as from the API Explorer, do not count.",
    },
    {
      id: "record",
      label: "Record a journey",
      href: "/dashboard/journeys/record",
      done: appJourney,
      detail: appJourney
        ? "A journey recorded from your application is saved."
        : otherJourneys
          ? otherSourcesDetail(facts.journeySources)
          : "Record one checkout from your app and PayPal Emulator checks all six steps, from listening to your handler's answer.",
    },
    {
      id: "forward",
      label: "Forward webhooks to your handler",
      href: FORWARD_TARGET_HREF,
      done: forwarded,
      detail: forwarded
        ? "Your handler has accepted a delivery from PayPal Emulator."
        : facts.forwardTarget
          ? "A forward target is set. This ticks when your handler answers 2xx to a delivery: send one from the Test Lab."
          : SET_FORWARD_TARGET_NEXT_STEP,
    },
    {
      id: "sandbox",
      label: `Add a ${SANDBOX_APP_LABEL.toLowerCase()}`,
      href: ADD_SANDBOX_APP_HREF,
      done: facts.sandboxApp,
      detail: facts.sandboxApp
        ? "A sandbox app is stored, so PayPal Emulator can switch to PayPal's sandbox."
        : "Store a PayPal sandbox app so PayPal Emulator can test against PayPal's sandbox as well as its emulator.",
    },
    {
      id: "verify",
      label: "Verify a webhook",
      href: VERIFY_WEBHOOK_HREF,
      done: verified,
      detail: verified
        ? "Your handler has verified a delivery from PayPal Emulator."
        : facts.latestHandlerVerification === "failed"
          ? "Your handler called verify-webhook-signature and got FAILURE. Open the delivery to see why."
          : "Verify one delivery in your handler, by postback or with the signing certificate.",
    },
  ];
}

/**
 * The card's rows for this render, or null once it has been dismissed. The
 * dismissal is read first so a dismissed card costs one state.json lookup
 * and no database read.
 */
export async function firstSessionForRender(): Promise<
  FirstSessionStep[] | null
> {
  if (await isFirstSessionDismissed()) return null;
  return firstSessionSteps(await readFirstSessionFacts());
}
