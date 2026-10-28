import "server-only";

/**
 * Credential profiles — the ONLY way PayPal Emulator holds a PayPal sandbox app.
 *
 * `.env.local` used to be the default profile, and the presence of
 * PAYPAL_CLIENT_ID in the process env used to be what decided whether PayPal Emulator
 * could go online at all. Both are gone, and gone completely: no code path
 * reads a PayPal credential from the environment, so a pair left in
 * `.env.local` changes nothing and a developer editing that file is editing
 * something PayPal Emulator does not consult. A sandbox is added in the first-run
 * wizard, the header switcher's "+", or Settings → Sandbox profiles; PayPal Emulator
 * proves the pair against PayPal's sandbox token endpoint before it is
 * stored (app/actions/credentials.ts); a restart is never part of getting
 * connected. The old split — "a profile changes WHICH app you are, but only
 * `.env.local` can turn you online" — was the single most confusing thing
 * about the feature, and it existed only because the env read was synchronous.
 * It no longer needs to be: lib/state-store.ts answers "are there
 * credentials?" synchronously from the mtime-cached state file.
 *
 * Profiles live in the shared state file (the data dir's `state.json`, via
 * lib/state-store.ts, which owns the persisted shape and the parser) rather
 * than in `.env.local`:
 *
 *   • `.env.local` is the developer's file. PayPal Emulator writing to it — reordering
 *     it, dropping a comment, clobbering an edit made while the server ran —
 *     is not a trade a dev tool gets to make.
 *   • The data dir is already where PayPal Emulator's own state lives, is already
 *     gitignored, and is already wiped by "Reset all data".
 *
 * {@link CredentialProfileSummary} is what the UI receives, and it carries
 * the mask rather than the pair: it is rendered by the profile list, the
 * header switcher and the rail badge, so every dashboard page would otherwise
 * ship a credential it has no use for. {@link revealCredentials} is the one
 * exception, and it is a per-profile lookup rather than a field for exactly
 * that reason — the pair reaches a browser only when a developer asks Settings
 * for the app they themselves stored.
 */

import {
  ACTIVE_PROFILE_KEY,
  activeProfileIdSync,
  CREDENTIAL_PROFILES_KEY,
  type CredentialProfile,
  readCredentialProfiles,
  readCredentialProfilesForWrite,
  setConfig,
  UNREADABLE_PROFILE_LIST_MESSAGE,
} from "@/lib/state-store";
import { listSandboxDbProfileIds } from "@/lib/db";
import { ADD_SANDBOX_HINT, MAX_PROFILE_LABEL } from "@/lib/setup-credentials";
import { nowIso } from "@/lib/now";

export type { CredentialProfile };

// ADD_SANDBOX_HINT is defined in lib/setup-credentials.ts, not here: half the
// sentences that name the place are Client Components, and they cannot import
// past this module's "server-only" fence. One definition, both sides.

/**
 * What every caller says when there is nothing to authenticate as. One
 * constant because the token fetch, the sync actions and the MCP mode switch
 * all have to say the same thing — the hint names a specific place, and three
 * paraphrases of it would send the developer looking in three.
 */
export const NO_SANDBOX_CREDENTIALS_MESSAGE = `No sandbox credentials: add a sandbox ${ADD_SANDBOX_HINT}.`;

/**
 * What PayPal refusing the pair means, said in full. Live credentials are the
 * overwhelmingly likely cause of a 401 here — the Sandbox and Live tabs of a
 * PayPal app look identical — so the message names that before anything else.
 */
export const SANDBOX_ONLY_REFUSAL_MESSAGE =
  "Those credentials were refused by PayPal's sandbox. PayPal Emulator is sandbox-only. Check you copied them from the Sandbox tab of your PayPal app, not Live.";

/** What the UI is given: enough to choose a profile, never enough to be one. */
export interface CredentialProfileSummary {
  id: string;
  label: string;
  /** First 6 + last 4 of the client id, or "••••••••" when it is too short. */
  maskedClientId: string;
  active: boolean;
  createdAt: string;
  /** PayPal's `app_id`, from the last exchange that reported one. */
  appId: string | null;
  /** When the pair was last exchanged for a token, pass or fail. */
  lastTestedAt: string | null;
  /** Whether that last exchange succeeded. */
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
 * A stable, readable id for a new profile: the label, slugged, with a numeric
 * suffix so two profiles called "Marketplace" never collide.
 *
 * `taken` must hold every id that OWNS SOMETHING, not just the ids of stored
 * profiles — see `addCredentialProfile` below, which unions the stored ids
 * with the ids of the sandbox database files on disk. Compared lowercased,
 * because the ids name files and macOS and Windows treat `Acme` and `acme` as
 * one name (lib/state-store's `collidingIds` refuses a stored list that does
 * the same thing).
 */
function nextProfileId(label: string, taken: ReadonlySet<string>): string {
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
 * names where that is fixed. Returning an empty pair instead — which is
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

/**
 * One profile's real pair, for Settings' "Show credentials".
 *
 * A developer's own sandbox app is a value they are entitled to read back:
 * PayPal's dashboard shows the client id outright and the secret behind a
 * reveal, and a dev tool that stores the pair and then refuses to show it
 * sends them to another tab to copy what PayPal Emulator already has.
 *
 * `null` for an id nothing answers, so a profile deleted in another tab reads
 * as gone rather than as an empty pair the UI would happily copy.
 */
export async function revealCredentials(
  id: string,
): Promise<{ clientId: string; secret: string } | null> {
  const profile = readCredentialProfiles().find((p) => p.id === id);
  if (!profile) return null;
  return { clientId: profile.clientId, secret: profile.secret };
}

/** A submitted optional field: trimmed, or null when it holds nothing. */
function optionalText(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

/**
 * Add a profile, UNVERIFIED. Returns its id, or a message naming what was
 * wrong — the caller is a Server Action and turns either into an
 * ActionResult.
 *
 * Nothing here records `appId` / `lastTestedAt` / `lastTestOk`, and this
 * function performs no exchange either: its one caller,
 * `saveCredentialProfile`, has just run one, so it reports the result through
 * {@link recordCredentialTest} — the one writer of those three fields.
 * Passing them in here made `saveCredentialProfile` a second writer, which is
 * how the badge came to mean "when the profile was saved" rather than "when
 * it last worked".
 */
export async function addCredentialProfile(input: {
  label: string;
  clientId: string;
  secret: string;
  notes?: string | null;
  accountEmail?: string | null;
}): Promise<{ id: string } | { error: string }> {
  const label = input.label.trim().slice(0, MAX_PROFILE_LABEL);
  const clientId = input.clientId.trim();
  const secret = input.secret.trim();
  if (!label) return { error: "Give the profile a name." };
  if (!clientId || !secret) {
    return { error: "Both a client ID and a secret are required." };
  }

  let profiles: CredentialProfile[];
  try {
    profiles = readCredentialProfilesForWrite();
  } catch {
    // Unreadable stored text: appending to "no profiles" would serialise the
    // new pair over the old ones and delete them. The form has somewhere to
    // put a sentence, so it gets one instead.
    return { error: UNREADABLE_PROFILE_LIST_MESSAGE };
  }
  // Every id with a FILE counts as taken, not just every id with a profile.
  // A delete keeps the database by default, so the stored list alone frees
  // the slug while the data is still there: the next "Marketplace" reused
  // `marketplace`, opened the deleted account's `sandbox.marketplace.db`, and
  // showed one PayPal app another app's subscribers — rows that only arrive
  // by webhook and cannot be re-fetched to tell them apart afterwards.
  const taken = new Set(
    [...profiles.map((p) => p.id), ...listSandboxDbProfileIds()].map((id) =>
      id.toLowerCase(),
    ),
  );
  const id = nextProfileId(label, taken);
  profiles.push({
    id,
    label,
    clientId,
    secret,
    createdAt: nowIso(),
    appId: null,
    lastTestedAt: null,
    lastTestOk: false,
    notes: optionalText(input.notes),
    accountEmail: optionalText(input.accountEmail),
  });
  await setConfig(CREDENTIAL_PROFILES_KEY, JSON.stringify(profiles));
  return { id };
}

/**
 * Record the outcome of a token exchange against a stored profile.
 *
 * The ONE writer of `lastTestedAt` / `lastTestOk` / `appId`. Both the
 * save-time proof and the Settings card's "Test credentials" button come
 * through here, which is what makes those fields mean what the UI says they
 * mean. Written only at save time, they could not change: a profile written
 * into state.json outside the add flow stayed `sandbox ?` and "Verified:
 * Never" however many green tests it passed, while a secret rotated at
 * PayPal kept its green "Verified: yes" as every call 401'd.
 *
 * A FAILURE is recorded too, timestamp and all: `lastTestedAt` set with
 * `lastTestOk: false` is the pair the Settings card renders as "Failed", and
 * recording only successes left that branch unreachable.
 *
 * What is NOT recorded is a failure to ASK. Every call here is a verdict
 * PayPal returned, which is what lets "Failed" mean "refused" on the card
 * and in the sidebar badge; a timeout or a DNS failure teaches us nothing
 * about the pair, so the caller (testCredentials in
 * app/actions/credentials.ts) reports it and writes nothing.
 *
 * `appId: null` leaves a stored app id alone. A refused exchange returns no
 * `app_id`, and forgetting which PayPal app the pair belongs to is not part
 * of the news that it stopped working.
 *
 * An id that names nothing is a no-op: the profile can be deleted between the
 * exchange and the write.
 */
export async function recordCredentialTest(
  profileId: string,
  outcome: { ok: boolean; appId: string | null; testedAt: string },
): Promise<void> {
  const profiles = readCredentialProfilesForWrite();
  const index = profiles.findIndex((p) => p.id === profileId);
  const profile = profiles[index];
  if (!profile) return;
  // Replaced, not mutated in place: the ARRAY is this caller's copy, but the
  // entries are the ones lib/state-store's parse cache is holding, and
  // editing one would publish an uncommitted value to every reader.
  profiles[index] = {
    ...profile,
    lastTestOk: outcome.ok,
    lastTestedAt: outcome.testedAt,
    appId: optionalText(outcome.appId) ?? profile.appId,
  };
  await setConfig(CREDENTIAL_PROFILES_KEY, JSON.stringify(profiles));
}

/**
 * Delete a profile, and RETURN the entry that was removed — or null when the
 * id named nothing. Deleting the ACTIVE one clears the selection, which
 * `activeProfileIdSync` reads as "the first remaining profile" — or as "none"
 * when that was the last one. The data source is deliberately left alone by
 * the caller; see removeCredentialProfile in app/actions/credentials.ts.
 *
 * The return value is what makes the "delete its data too" branch safe. That
 * caller used to pass the id it was GIVEN to `deleteProfileDb`, whether or
 * not it named a profile, and `sandbox.` + `/../offline` + `.db` joins to the
 * offline environment's file: a delete for a profile that did not exist
 * destroyed a database that did. Handing back the stored profile means the
 * only id that can reach a filesystem path is one that passed
 * `PROFILE_ID_SHAPE` on its way into the list.
 *
 * "Was it active?" is asked BEFORE the list is written. Asked after, the
 * answer could never be yes — `activeProfileIdSync` only ever returns an id
 * that is still in the stored list — so the selection was left dangling on
 * disk and this comment described something the code did not do.
 */
export async function deleteCredentialProfile(
  id: string,
): Promise<CredentialProfile | null> {
  const profiles = readCredentialProfilesForWrite();
  const removed = profiles.find((p) => p.id === id) ?? null;
  if (!removed) return null;
  const wasActive = activeProfileIdSync() === id;
  await setConfig(
    CREDENTIAL_PROFILES_KEY,
    JSON.stringify(profiles.filter((p) => p.id !== id)),
  );
  if (wasActive) await setConfig(ACTIVE_PROFILE_KEY, "");
  return removed;
}

/**
 * Switch the active profile. Returns false when the id names nothing — the
 * caller reports that rather than silently selecting something else.
 */
export async function setActiveCredentialProfile(id: string): Promise<boolean> {
  if (!readCredentialProfilesForWrite().some((p) => p.id === id)) return false;
  await setConfig(ACTIVE_PROFILE_KEY, id);
  return true;
}
