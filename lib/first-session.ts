import "server-only";

import { hasDeveloperProxyCall } from "@/lib/api-log-store";
import { hasForwardUrl } from "@/lib/env";
import {
  JOURNEY_SOURCE_IDS,
  type SelectableSourceId,
} from "@/lib/journey-model";
import { savedJourneySources } from "@/lib/journey-store";
import {
  FORWARD_TARGET_HREF,
  SANDBOX_APP_LABEL,
  SET_FORWARD_TARGET_NEXT_STEP,
} from "@/lib/mode-copy";
import { getConfig, hasStoredCredentials, setConfig } from "@/lib/state-store";

/**
 * The first-session card on the Overview (#1027): four rows a new install
 * works through, each a link to the control that does it and a tick derived
 * from data Studio already stores. No evidence pipeline of its own and no
 * second stepper: the guided journey recorder (#444) is still the place that
 * proves the whole loop, and the card sends the developer there.
 *
 * Every tick has to be true when it is shown, so each one reads the store
 * that holds the fact rather than a flag the card sets for itself:
 *
 *   connect  a call through the recording proxy that is not a seeded sample,
 *            not Studio's own credential test, and not captured by an
 *            example-store or Test Lab recording (hasDeveloperProxyCall);
 *   record   a saved journey recorded from the developer's application
 *            (savedJourneySources). Example-store and Test Lab journeys are
 *            named instead of ticked;
 *   forward  a forward target in effect, from Settings or the environment
 *            (hasForwardUrl);
 *   sandbox  a stored sandbox app (hasStoredCredentials).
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

/** What the four ticks are derived from, read once per render. */
export interface FirstSessionFacts {
  developerCall: boolean;
  /** The sources of every saved journey, each named once. */
  journeySources: readonly SelectableSourceId[];
  forwardTarget: boolean;
  sandboxApp: boolean;
}

export async function readFirstSessionFacts(): Promise<FirstSessionFacts> {
  const [developerCall, journeySources] = await Promise.all([
    hasDeveloperProxyCall(),
    savedJourneySources(),
  ]);
  return {
    developerCall,
    journeySources,
    forwardTarget: hasForwardUrl(),
    sandboxApp: hasStoredCredentials(),
  };
}

export type FirstSessionStepId = "connect" | "record" | "forward" | "sandbox";

export interface FirstSessionStep {
  id: FirstSessionStepId;
  /** The link's visible text: what the developer does there. */
  label: string;
  href: string;
  done: boolean;
  /** One sentence: what the tick rests on, or what is still missing. */
  detail: string;
}

/**
 * Where Settings mounts the sandbox apps and their "Add sandbox app" button.
 * The header's "+" opens a sheet with no address of its own, so this is the
 * add control a link can land on. The Sandboxes empty state links here too
 * (#1053), and tests/unit/settings-deep-links.test.ts holds the anchor to
 * SETTINGS_SECTIONS in app/dashboard/settings/tabs.ts.
 */
export const ADD_SANDBOX_APP_HREF =
  "/dashboard/settings?tab=sandbox#sandbox-profiles";

/** How a non-application journey source is named in the record row. */
const OTHER_SOURCE_NAMES: Record<Exclude<SelectableSourceId, "app">, string> = {
  example: "example store",
  testlab: "Test Lab",
};

/**
 * The record row's sentence when journeys are saved but none came from the
 * application: say which sources they came from rather than tick, because an
 * example-store or Test Lab journey proves Studio and PayPal, not the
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
  return `Only ${names.join(" and ")} recordings are saved so far. They prove Studio and PayPal, not your app, so record one from your application.`;
}

export function firstSessionSteps(
  facts: FirstSessionFacts,
): FirstSessionStep[] {
  const appJourney = facts.journeySources.includes("app");
  const otherJourneys = facts.journeySources.some((source) => source !== "app");
  return [
    {
      id: "connect",
      label: "Connect your app",
      href: "/dashboard/connect",
      done: facts.developerCall,
      detail: facts.developerCall
        ? "Studio's proxy has recorded a call from your app."
        : "Send one request from your app through Studio's proxy. Sample requests and the credential test do not count.",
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
          : "Record one checkout from your app and Studio checks all six steps, from listening to your handler's answer.",
    },
    {
      id: "forward",
      label: "Forward webhooks to your handler",
      href: FORWARD_TARGET_HREF,
      done: facts.forwardTarget,
      detail: facts.forwardTarget
        ? "A forward target is set, so Studio delivers every webhook to your handler."
        : SET_FORWARD_TARGET_NEXT_STEP,
    },
    {
      id: "sandbox",
      label: `Add a ${SANDBOX_APP_LABEL.toLowerCase()}`,
      href: ADD_SANDBOX_APP_HREF,
      done: facts.sandboxApp,
      detail: facts.sandboxApp
        ? "A sandbox app is stored, so Studio can switch to PayPal's sandbox."
        : "Store a PayPal sandbox app so Studio can test against PayPal's sandbox as well as its emulator.",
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
