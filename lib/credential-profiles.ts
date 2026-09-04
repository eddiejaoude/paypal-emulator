import "server-only";

/**
 * Credential profiles — several PayPal sandbox apps, switchable from
 * Settings, without editing `.env.local` and restarting.
 *
 * `.env.local` stays the DEFAULT profile and keeps its job of deciding
 * whether Studio can go online at all: `hasCredentials()` (lib/env-flags.ts)
 * is a synchronous read of `process.env`, and lib/db.ts resolves which SQLite
 * file to open from it before any await is possible. A profile therefore
 * overrides WHICH app Studio authenticates as; it never turns an offline
 * Studio online. That split is documented in the README and stated on the
 * Settings card, because a switch that silently did nothing would be worse
 * than no switch at all.
 *
 * Profiles live in the shared state file (the data dir's `state.json`, via
 * lib/state-store.ts) rather than in `.env.local`:
 *
 *   • `.env.local` is the developer's file. Studio writing to it — reordering
 *     it, dropping a comment, clobbering an edit made while the server ran —
 *     is not a trade a dev tool gets to make.
 *   • The data dir is already where Studio's own state lives, is already
 *     gitignored, and is already wiped by "Reset all data".
 *
 * The secret is stored in plain text, exactly as `.env.local` holds it: this
 * is a local developer tool with a local-only HTTP surface, and pretending
 * otherwise with reversible obfuscation would only make the storage look
 * safer than it is. Nothing in this module hands a secret to the client —
 * {@link CredentialProfileSummary} is what the UI receives.
 */

import { paypalClientId, paypalClientSecret } from "@/lib/env-flags";
import { getConfig, setConfig } from "@/lib/state-store";
import { nowIso } from "@/lib/now";

/** The state-store key holding the profile list, as JSON. */
const PROFILES_KEY = "credential_profiles";

/** The state-store key holding the active profile's id. */
const ACTIVE_KEY = "active_credential_profile";

/**
 * The id of the implicit `.env.local` profile. Never stored in the list — it
 * IS the environment, and it is what an unset (or dangling) active id falls
 * back to.
 */
export const ENV_PROFILE_ID = "env";

/** How the `.env.local` profile is labelled everywhere it is shown. */
export const ENV_PROFILE_LABEL = ".env.local";

/** Longest label a profile may carry — a name for a sandbox app, not prose. */
export const MAX_PROFILE_LABEL = 40;

/** A stored profile, secret included. Server-side only. */
export interface CredentialProfile {
  id: string;
  label: string;
  clientId: string;
  secret: string;
  createdAt: string;
}

/** What the UI is given: enough to choose a profile, never enough to be one. */
export interface CredentialProfileSummary {
  id: string;
  label: string;
  /** First 6 + last 4 of the client id, or "••••••••" when it is too short. */
  maskedClientId: string;
  active: boolean;
  /** True for the implicit `.env.local` profile, which cannot be deleted. */
  isEnv: boolean;
  /** ISO timestamp, or null for the `.env.local` profile. */
  createdAt: string | null;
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
 * implementation — lib/env.ts's `getMaskedClientId()` is this function
 * applied to `process.env.PAYPAL_CLIENT_ID`, so a profile's id and the
 * environment's are masked identically on the same card.
 */
export function maskClientId(clientId: string): string {
  if (clientId.length < 8) return "••••••••";
  return `${clientId.slice(0, 6)}••••••••${clientId.slice(-4)}`;
}

/**
 * A stable, readable id for a new profile: the label, slugged, with a short
 * suffix so two profiles called "Marketplace" never collide. Never `env`,
 * which belongs to `.env.local`.
 */
function profileId(label: string, taken: ReadonlySet<string>): string {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 24) || "profile";
  const base = slug === ENV_PROFILE_ID ? `${slug}-profile` : slug;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Every stored profile. Malformed state is treated as no profiles at all. */
export async function listCredentialProfiles(): Promise<CredentialProfile[]> {
  const raw = await getConfig(PROFILES_KEY, "[]");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is CredentialProfile =>
      !!entry &&
      typeof entry === "object" &&
      typeof (entry as CredentialProfile).id === "string" &&
      typeof (entry as CredentialProfile).label === "string" &&
      typeof (entry as CredentialProfile).clientId === "string" &&
      typeof (entry as CredentialProfile).secret === "string",
  );
}

/**
 * The active profile's id. Falls back to `.env.local` when nothing is
 * selected, or when the selection names a profile that has since been
 * deleted — a dangling id must never leave Studio unable to authenticate.
 */
export async function getActiveProfileId(): Promise<string> {
  const active = await getConfig(ACTIVE_KEY, ENV_PROFILE_ID);
  if (active === ENV_PROFILE_ID) return ENV_PROFILE_ID;
  const profiles = await listCredentialProfiles();
  return profiles.some((p) => p.id === active) ? active : ENV_PROFILE_ID;
}

/**
 * The credentials every PayPal call should use: the active profile's, or
 * `.env.local`'s when that is the active one. Missing values come back as
 * empty strings — the caller (getPayPalToken) owns the "not configured yet"
 * message, because what that means depends on the mode.
 */
export async function resolveCredentials(): Promise<ResolvedCredentials> {
  const activeId = await getActiveProfileId();
  if (activeId !== ENV_PROFILE_ID) {
    const profile = (await listCredentialProfiles()).find(
      (p) => p.id === activeId,
    );
    if (profile) {
      return {
        clientId: profile.clientId,
        secret: profile.secret,
        profileId: profile.id,
        label: profile.label,
      };
    }
  }
  return {
    clientId: paypalClientId() ?? "",
    secret: paypalClientSecret() ?? "",
    profileId: ENV_PROFILE_ID,
    label: ENV_PROFILE_LABEL,
  };
}

/**
 * The profile list as the Settings card renders it: `.env.local` first (it is
 * the default and cannot be removed), then the stored profiles in the order
 * they were added.
 */
export async function listProfileSummaries(): Promise<
  CredentialProfileSummary[]
> {
  const [profiles, activeId] = await Promise.all([
    listCredentialProfiles(),
    getActiveProfileId(),
  ]);
  return [
    {
      id: ENV_PROFILE_ID,
      label: ENV_PROFILE_LABEL,
      maskedClientId: maskClientId(paypalClientId() ?? ""),
      active: activeId === ENV_PROFILE_ID,
      isEnv: true,
      createdAt: null,
    },
    ...profiles.map((p) => ({
      id: p.id,
      label: p.label,
      maskedClientId: maskClientId(p.clientId),
      active: activeId === p.id,
      isEnv: false,
      createdAt: p.createdAt,
    })),
  ];
}

/**
 * Add a profile. Returns its id, or a message naming what was wrong — the
 * caller is a Server Action and turns either into an ActionResult.
 */
export async function addCredentialProfile(input: {
  label: string;
  clientId: string;
  secret: string;
}): Promise<{ id: string } | { error: string }> {
  const label = input.label.trim().slice(0, MAX_PROFILE_LABEL);
  const clientId = input.clientId.trim();
  const secret = input.secret.trim();
  if (!label) return { error: "Give the profile a name." };
  if (!clientId || !secret) {
    return { error: "Both a client ID and a secret are required." };
  }

  const profiles = await listCredentialProfiles();
  const id = profileId(label, new Set(profiles.map((p) => p.id)));
  profiles.push({
    id,
    label,
    clientId,
    secret,
    createdAt: nowIso(),
  });
  await setConfig(PROFILES_KEY, JSON.stringify(profiles));
  return { id };
}

/**
 * Delete a profile. Deleting the ACTIVE one falls back to `.env.local` rather
 * than leaving the selection dangling.
 */
export async function deleteCredentialProfile(id: string): Promise<void> {
  if (id === ENV_PROFILE_ID) return;
  const profiles = await listCredentialProfiles();
  const remaining = profiles.filter((p) => p.id !== id);
  if (remaining.length === profiles.length) return;
  await setConfig(PROFILES_KEY, JSON.stringify(remaining));
  if ((await getConfig(ACTIVE_KEY, ENV_PROFILE_ID)) === id) {
    await setConfig(ACTIVE_KEY, ENV_PROFILE_ID);
  }
}

/**
 * Switch the active profile. Returns false when the id names nothing — the
 * caller reports that rather than silently selecting the environment.
 */
export async function setActiveCredentialProfile(id: string): Promise<boolean> {
  if (id !== ENV_PROFILE_ID) {
    const profiles = await listCredentialProfiles();
    if (!profiles.some((p) => p.id === id)) return false;
  }
  await setConfig(ACTIVE_KEY, id);
  return true;
}
