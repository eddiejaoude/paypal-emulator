import "server-only";

/**
 * Credential profiles — the ONLY way Studio holds a PayPal sandbox app.
 *
 * `.env.local` used to be the default profile, and the presence of
 * PAYPAL_CLIENT_ID in the process env used to be what decided whether Studio
 * could go online at all. Both are gone. A developer adds a sandbox in the UI,
 * Studio proves the pair against PayPal's sandbox token endpoint before it is
 * stored (app/actions/credentials.ts), and a restart is never part of getting
 * connected. The old split — "a profile changes WHICH app you are, but only
 * `.env.local` can turn you online" — was the single most confusing thing
 * about the feature, and it existed only because the env read was synchronous.
 * It no longer needs to be: lib/state-store.ts answers "are there
 * credentials?" synchronously from the mtime-cached state file.
 *
 * A pair still present in the process env is imported ONCE, as an ordinary
 * profile, by lib/legacy-credential-import.ts. Nothing else here reads the
 * environment.
 *
 * Profiles live in the shared state file (the data dir's `state.json`, via
 * lib/state-store.ts, which owns the persisted shape and the parser) rather
 * than in `.env.local`:
 *
 *   • `.env.local` is the developer's file. Studio writing to it — reordering
 *     it, dropping a comment, clobbering an edit made while the server ran —
 *     is not a trade a dev tool gets to make.
 *   • The data dir is already where Studio's own state lives, is already
 *     gitignored, and is already wiped by "Reset all data".
 *
 * Nothing in this module hands a secret to the client —
 * {@link CredentialProfileSummary} is what the UI receives.
 */

import {
  ACTIVE_PROFILE_KEY,
  activeProfileIdSync,
  CREDENTIAL_PROFILES_KEY,
  type CredentialProfile,
  readCredentialProfiles,
  setConfig,
} from "@/lib/state-store";
import { MAX_PROFILE_LABEL } from "@/lib/setup-credentials";
import { nowIso } from "@/lib/now";

export type { CredentialProfile };

/**
 * What every caller says when there is nothing to authenticate as. One
 * constant because the token fetch, the sync actions and the MCP mode switch
 * all have to say the same thing — "+ in the header" is a specific place, and
 * three paraphrases of it would send the developer looking in three.
 */
export const NO_SANDBOX_CREDENTIALS_MESSAGE =
  "No sandbox credentials: add a sandbox with + in the header.";

/**
 * What PayPal refusing the pair means, said in full. Live credentials are the
 * overwhelmingly likely cause of a 401 here — the Sandbox and Live tabs of a
 * PayPal app look identical — so the message names that before anything else.
 */
export const SANDBOX_ONLY_REFUSAL_MESSAGE =
  "Those credentials were refused by PayPal's sandbox. Studio is sandbox-only — check you copied them from the Sandbox tab of your PayPal app, not Live.";

/** What the UI is given: enough to choose a profile, never enough to be one. */
export interface CredentialProfileSummary {
  id: string;
  label: string;
  /** First 6 + last 4 of the client id, or "••••••••" when it is too short. */
  maskedClientId: string;
  active: boolean;
  createdAt: string;
  /** PayPal's `app_id` from the exchange that authorised the save. */
  appId: string | null;
  lastTestedAt: string | null;
  lastTestOk: boolean;
  notes: string | null;
  accountEmail: string | null;
}

/** The credentials a PayPal call should authenticate with. */
export interface ResolvedCredentials {
  clientId: string;
  secret: string;
  /** The profile the pair came from. */
  profileId: string;
  label: string;
}

/**
 * A client id, masked for display: first 6 and last 4 characters. The one
 * implementation, so a profile's id is masked identically wherever it is
 * shown.
 */
export function maskClientId(clientId: string): string {
  if (clientId.length < 8) return "••••••••";
  return `${clientId.slice(0, 6)}••••••••${clientId.slice(-4)}`;
}

/**
 * A stable, readable id for a new profile: the label, slugged, with a short
 * suffix so two profiles called "Marketplace" never collide.
 */
function profileId(label: string, taken: ReadonlySet<string>): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 24) || "profile";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Every stored profile. Malformed state is treated as no profiles at all —
 * the parse and the normalisation of profiles written before Phase 2 both
 * live in lib/state-store.ts, so this module and the synchronous first-run
 * gate can never disagree about what counts as a profile.
 *
 * Async purely to keep the signature its callers already await; the read
 * underneath is synchronous.
 */
export async function listCredentialProfiles(): Promise<CredentialProfile[]> {
  return readCredentialProfiles();
}

/**
 * The active profile's id, or null when none is stored. A selection naming a
 * deleted profile resolves to the first stored one — see
 * `activeProfileIdSync`, which is the single implementation of that rule.
 */
export async function getActiveProfileId(): Promise<string | null> {
  return activeProfileIdSync();
}

/**
 * The credentials every PayPal call should use, or null when there are no
 * profiles. There is no environment fallback to return instead: the caller
 * (getPayPalToken) refuses with {@link NO_SANDBOX_CREDENTIALS_MESSAGE}, which
 * names the button that fixes it. Returning an empty pair instead — which is
 * what the `.env.local` fallback did once the env was unset — sent an empty
 * Basic header to PayPal and turned a missing credential into an
 * indistinguishable 401.
 */
export async function resolveCredentials(): Promise<ResolvedCredentials | null> {
  const profiles = readCredentialProfiles();
  const activeId = activeProfileIdSync();
  const profile = profiles.find((p) => p.id === activeId);
  if (!profile) return null;
  return {
    clientId: profile.clientId,
    secret: profile.secret,
    profileId: profile.id,
    label: profile.label,
  };
}

/** The profile list as the UI renders it, in the order the profiles were added. */
export async function listProfileSummaries(): Promise<
  CredentialProfileSummary[]
> {
  const activeId = activeProfileIdSync();
  return readCredentialProfiles().map((p) => ({
    id: p.id,
    label: p.label,
    maskedClientId: maskClientId(p.clientId),
    active: activeId === p.id,
    createdAt: p.createdAt,
    appId: p.appId,
    lastTestedAt: p.lastTestedAt,
    lastTestOk: p.lastTestOk,
    notes: p.notes,
    accountEmail: p.accountEmail,
  }));
}

/** A submitted optional field: trimmed, or null when it holds nothing. */
function optionalText(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

/**
 * Add a profile. Returns its id, or a message naming what was wrong — the
 * caller is a Server Action and turns either into an ActionResult.
 *
 * `appId` / `lastTestedAt` / `lastTestOk` are passed in rather than measured
 * here: the caller has just exchanged this exact pair for a token against the
 * sandbox, and that exchange is the proof the profile is worth storing. This
 * function does not repeat it — the legacy import has no exchange to report
 * and must still be able to store a profile.
 */
export async function addCredentialProfile(input: {
  label: string;
  clientId: string;
  secret: string;
  notes?: string | null;
  accountEmail?: string | null;
  appId?: string | null;
  lastTestedAt?: string | null;
  lastTestOk?: boolean;
}): Promise<{ id: string } | { error: string }> {
  const label = input.label.trim().slice(0, MAX_PROFILE_LABEL);
  const clientId = input.clientId.trim();
  const secret = input.secret.trim();
  if (!label) return { error: "Give the profile a name." };
  if (!clientId || !secret) {
    return { error: "Both a client ID and a secret are required." };
  }

  const profiles = readCredentialProfiles();
  const id = profileId(label, new Set(profiles.map((p) => p.id)));
  profiles.push({
    id,
    label,
    clientId,
    secret,
    createdAt: nowIso(),
    appId: optionalText(input.appId),
    lastTestedAt: optionalText(input.lastTestedAt),
    lastTestOk: input.lastTestOk === true,
    notes: optionalText(input.notes),
    accountEmail: optionalText(input.accountEmail),
  });
  await setConfig(CREDENTIAL_PROFILES_KEY, JSON.stringify(profiles));
  return { id };
}

/**
 * Delete a profile. Deleting the ACTIVE one clears the selection, which
 * `activeProfileIdSync` reads as "the first remaining profile" — or as "none"
 * when that was the last one. The data source is deliberately left alone by
 * the caller; see removeCredentialProfile in app/actions/credentials.ts.
 */
export async function deleteCredentialProfile(id: string): Promise<void> {
  const profiles = readCredentialProfiles();
  const remaining = profiles.filter((p) => p.id !== id);
  if (remaining.length === profiles.length) return;
  await setConfig(CREDENTIAL_PROFILES_KEY, JSON.stringify(remaining));
  if (activeProfileIdSync() === id) await setConfig(ACTIVE_PROFILE_KEY, "");
}

/**
 * Switch the active profile. Returns false when the id names nothing — the
 * caller reports that rather than silently selecting something else.
 */
export async function setActiveCredentialProfile(id: string): Promise<boolean> {
  if (!readCredentialProfiles().some((p) => p.id === id)) return false;
  await setConfig(ACTIVE_PROFILE_KEY, id);
  return true;
}
