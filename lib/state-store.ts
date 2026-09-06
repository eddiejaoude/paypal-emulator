import "server-only";

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { dataDir, pinnedOfflineByEnv } from "@/lib/env-flags";

/**
 * Shared, cross-environment state — the one thing that must live OUTSIDE the
 * per-environment SQLite files.
 *
 * Two reasons it can't live in a database:
 *   1. The active data source decides WHICH database file to open, so it can't
 *      itself be read from that file (chicken-and-egg).
 *   2. Settings like the sync window are shared across offline / sandbox — a
 *      developer sets "14 days" once, not once per environment.
 *
 * It's a tiny JSON file (.studio/state.json). Reads/writes are synchronous so a
 * setConfig never interleaves with a concurrent one across an await boundary.
 * The functions stay async to preserve their previous (DB-backed) signatures.
 */

const DATA_DIR = dataDir();
const STATE_FILE = join(DATA_DIR, "state.json");

/** Which environment's data a database file holds. Also the DB file basename. */
export type DbEnv = "offline" | "sandbox";

/**
 * Which dataset the dashboard + emulator are pointed at. "mock" forces offline
 * behaviour even when credentials are present (so loading sample data never
 * fires real API calls); "real" means use the PayPal credentials. Unset
 * falls back to credential-based detection.
 */
export type DataSource = "mock" | "real";

interface StudioState {
  dataSource: DataSource | null;
  /** Shared key/value settings (sync_days, owned tunnel webhook ids, …). */
  config: Record<string, string>;
}

// Parsed-state cache keyed by the file's mtime: readState runs on every
// getDb() call (i.e. every query), so skip the parse when the file hasn't
// changed. Callers get a copy — the cached object is never handed out to be
// mutated in place.
let cache: { mtimeMs: number; state: StudioState } | null = null;

function copyOf(state: StudioState): StudioState {
  return { dataSource: state.dataSource, config: { ...state.config } };
}

function readState(): StudioState {
  try {
    const mtimeMs = statSync(STATE_FILE).mtimeMs;
    if (cache && cache.mtimeMs === mtimeMs) return copyOf(cache.state);
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8")) as
      Partial<StudioState> | undefined;
    const ds = parsed?.dataSource;
    const state: StudioState = {
      dataSource: ds === "mock" || ds === "real" ? ds : null,
      config:
        parsed?.config && typeof parsed.config === "object"
          ? (parsed.config as Record<string, string>)
          : {},
    };
    cache = { mtimeMs, state };
    return copyOf(state);
  } catch {
    // Missing or corrupt file — first boot, or a fresh checkout.
    return { dataSource: null, config: {} };
  }
}

function writeState(state: StudioState): void {
  mkdirSync(DATA_DIR, { recursive: true });
  // Write-then-rename so a crash mid-write can't leave a truncated state.json
  // (which would silently reset the mode on the next boot).
  //
  // 0600, set at CREATE time: this file holds credential-profile secrets in
  // plain text (lib/credential-profiles.ts), and the umask default left it
  // world-readable. Creating it narrow means there is never a window in which
  // a freshly written secret is readable by other accounts on the machine —
  // the same choice lib/emulator/cert.ts makes for the signing key.
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
  // `mode` above only applies when writeFileSync CREATES the file, so it
  // cannot fix a leftover .tmp from a crashed write, nor a state.json written
  // by a Studio that predates this line (observed at 0644). Narrowing after
  // the rename makes the first write of any install the one that fixes it.
  chmodSync(STATE_FILE, 0o600);
  cache = { mtimeMs: statSync(STATE_FILE).mtimeMs, state: copyOf(state) };
}

// ─── Environment resolution ────────────────────────────────────────────────
//
// This mirrors lib/env.ts's getMode()/isOffline(), but resolves synchronously:
// lib/db.ts imports this module to decide which file to open, and lib/env.ts
// imports it too — so this file must not import lib/env.ts (that would be a
// cycle).
//
// The "can Studio go online at all?" half of that decision USED to be a
// synchronous process.env read in lib/env-flags (hasCredentials()). It moved
// up here when credentials became stored profiles: the answer now lives in
// state.json, env-flags may not import this module (this module imports IT,
// for dataDir()), and lib/credential-profiles.ts cannot be imported from here
// either for the same one-way reason. The read is still synchronous — that is
// the property db.ts depends on — because readState() is mtime-cached, so
// asking "are there profiles?" on every query costs a stat.

/**
 * The environment (hence database file) a given data source maps to.
 * Extracted so mode resolution and legacy-file adoption share one mapping.
 *
 * Offline with no stored profiles is not a preference, it is the only thing
 * Studio can do: there is nothing to authenticate as. Keeping that rule here
 * rather than in the callers is what stops a sandbox database file being
 * opened for a Studio that can never fill it.
 */
export function envForDataSource(ds: DataSource | null): DbEnv {
  if (pinnedOfflineByEnv()) return "offline";
  if (ds === "mock") return "offline";
  if (!hasStoredCredentials()) return "offline";
  return "sandbox";
}

/** The database file the current process should be reading and writing. */
export function resolveDbEnv(): DbEnv {
  return envForDataSource(readState().dataSource);
}

// ─── Data source ────────────────────────────────────────────────────────────

/** Returns the persisted data source, or null if it has never been set. */
export async function getDataSource(): Promise<DataSource | null> {
  return readState().dataSource;
}

/** Persist the active data source — this is what a mode switch changes. */
export async function setDataSource(value: DataSource): Promise<void> {
  const state = readState();
  state.dataSource = value;
  writeState(state);
}

// ─── Shared config ─────────────────────────────────────────────────────────

/** Read a shared config value, returning defaultValue if not set. */
export async function getConfig(
  key: string,
  defaultValue: string,
): Promise<string> {
  const v = readState().config[key];
  return v ?? defaultValue;
}

/** Upsert a shared config key/value pair. */
export async function setConfig(key: string, value: string): Promise<void> {
  const state = readState();
  state.config[key] = value;
  writeState(state);
}

// ─── Credential profiles ───────────────────────────────────────────────────
//
// Adding, deleting, masking and resolving profiles is lib/credential-profiles.ts's
// business. What lives HERE is the persisted SHAPE, the one parser, and the
// three synchronous questions the rest of Studio asks about it.
//
// It has to be this way round. Two modules read these keys, and only one of
// them may do the importing: lib/credential-profiles.ts imports this file, so
// this file can never import it back. A second parser on this side is exactly
// how "there is a profile" and "there is a USABLE profile" would drift apart,
// and that drift is silent in the worst direction — the first-run gate would
// stand down while every PayPal call refused for want of a credential. One
// parser, one definition of a valid entry, both answers derived from it.

/** The state-store key holding the profile list, as JSON. */
export const CREDENTIAL_PROFILES_KEY = "credential_profiles";

/** The state-store key holding the active profile's id. */
export const ACTIVE_PROFILE_KEY = "active_credential_profile";

/**
 * A stored profile, secret included. Server-side only — the client is handed
 * `CredentialProfileSummary` (lib/credential-profiles.ts) instead.
 *
 * The secret is stored in plain text, exactly as `.env.local` held it: this
 * is a local developer tool with a local-only HTTP surface, and reversible
 * obfuscation would only make the storage look safer than it is. The file it
 * lands in is created 0600 (see writeState above).
 */
export interface CredentialProfile {
  id: string;
  label: string;
  clientId: string;
  secret: string;
  createdAt: string;
  /** PayPal's `app_id` from the token exchange that authorised the save. */
  appId: string | null;
  /** ISO timestamp of the last successful sandbox token exchange. */
  lastTestedAt: string | null;
  lastTestOk: boolean;
  /** Free text the developer types to tell two sandbox apps apart. */
  notes: string | null;
  /** The sandbox account email, for the same reason. */
  accountEmail: string | null;
}

/** A stored string field, or null for anything else — including absent. */
function storedText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * One entry of the stored list, or null when it cannot be a profile.
 *
 * An entry without BOTH a client id and a secret is dropped rather than
 * repaired: it cannot authenticate, and counting it would tell the first-run
 * gate Studio is configured when it is not.
 *
 * The five fields after `createdAt` arrived with Phase 2, so every profile
 * written by an older Studio is missing them. They are normalised here rather
 * than trusted from the JSON — a `lastTestOk` that reads `undefined` renders
 * as neither "tested" nor "failed", and `notes` as `undefined` breaks the
 * `notes ?? ""` the form fills itself from.
 */
function normaliseProfile(entry: unknown): CredentialProfile | null {
  if (!entry || typeof entry !== "object") return null;
  const raw = entry as Record<string, unknown>;
  const id = storedText(raw.id);
  const clientId = storedText(raw.clientId);
  const secret = storedText(raw.secret);
  if (!id || !clientId || !secret) return null;
  return {
    id,
    label: storedText(raw.label) ?? id,
    clientId,
    secret,
    createdAt: storedText(raw.createdAt) ?? "",
    appId: storedText(raw.appId),
    lastTestedAt: storedText(raw.lastTestedAt),
    lastTestOk: raw.lastTestOk === true,
    notes: storedText(raw.notes),
    accountEmail: storedText(raw.accountEmail),
  };
}

// Parsed-profile cache keyed by the raw JSON string. `envForDataSource` asks
// "are there profiles?" on the path readState() was already made cheap for —
// every getDb() call, i.e. every query — so the parse is skipped while the
// stored text is unchanged, and the three questions below answer from the
// shared array without copying it.
let profileCache: { raw: string; profiles: CredentialProfile[] } | null = null;

/**
 * The parsed list, shared and READ-ONLY. Malformed, partial or truncated
 * state degrades to "no profiles" — this runs on the boot path and inside the
 * database-file resolver, where a throw would take the whole app down over a
 * hand-edited JSON file.
 */
function parsedProfiles(): readonly CredentialProfile[] {
  const raw = readState().config[CREDENTIAL_PROFILES_KEY];
  if (!raw) return [];
  if (profileCache?.raw === raw) return profileCache.profiles;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const profiles = parsed
    .map(normaliseProfile)
    .filter((p): p is CredentialProfile => p !== null);
  profileCache = { raw, profiles };
  return profiles;
}

/**
 * Every stored profile. A fresh array for the same reason readState hands out
 * a copy of its state: `addCredentialProfile` pushes onto what it is given,
 * and a shared array would grow the cache from underneath.
 */
export function readCredentialProfiles(): CredentialProfile[] {
  return [...parsedProfiles()];
}

/**
 * The active profile's id, or null when nothing is stored.
 *
 * A selection naming a profile that has since been deleted falls back to the
 * FIRST stored profile rather than to nothing. A dangling id used to resolve
 * to `.env.local`, and that fallback is gone — without this, deleting the
 * active profile while another remained would leave Studio unable to
 * authenticate despite having a perfectly good credential on disk.
 */
export function activeProfileIdSync(): string | null {
  const profiles = parsedProfiles();
  const first = profiles[0];
  if (!first) return null;
  const selected = readState().config[ACTIVE_PROFILE_KEY];
  if (!selected) return first.id;
  return profiles.some((p) => p.id === selected) ? selected : first.id;
}

/**
 * True when a stored credential profile exists and is selectable. The
 * question `hasCredentials()` used to answer from process.env, asked of state
 * instead — used by the first-run gate and by mode resolution above.
 */
export function hasStoredCredentials(): boolean {
  return parsedProfiles().length > 0;
}

/** Number of stored profiles, read synchronously. */
export function storedProfileCount(): number {
  return parsedProfiles().length;
}

/**
 * True when the developer has not yet answered the first-run question: no
 * stored sandbox to authenticate as, no data source on record, and nothing
 * in the environment pinning offline. That triple is what sends a fresh
 * clone to the wizard (app/dashboard/layout.tsx).
 *
 * It lives here, next to the two reads it is made of, because a SECOND place
 * has to ask it — and ask it the same way. `seedOfflineData()` records
 * `dataSource: "mock"` as provenance for the rows it writes, and the
 * emulator seeds on its first request whether or not the dashboard was ever
 * opened. On a fresh clone the two met: the Overview's balance card fetches
 * the emulator, App Router renders a page in parallel with the layout that
 * is redirecting it away, and so the one request that bounced the developer
 * to the wizard also recorded "offline, sample data" on their behalf. The
 * gate fired exactly once ever; a reload opened the dashboard and the wizard
 * was gone. Two callers, one definition, so they cannot drift.
 */
export function firstRunUnanswered(): boolean {
  if (pinnedOfflineByEnv()) return false;
  if (parsedProfiles().length > 0) return false;
  return readState().dataSource === null;
}

// ─── Studio-owned tunnel webhooks ─────────────────────────────────────────────
//
// Ids of the PayPal webhook endpoints Studio itself registered for its
// Quick Tunnel, persisted so cleanup across restarts can prove ownership.
// Cleanup must NEVER key off the URL shape (*.trycloudflare.com) alone —
// teammates and other tools use Quick Tunnels against the same PayPal app,
// and deleting their endpoints breaks them silently. Shared, not per-env: the
// endpoints live in the real PayPal account regardless of on-screen mode.

const TUNNEL_WEBHOOKS_KEY = "studio_tunnel_webhook_ids";

export async function getOwnedTunnelWebhookIds(): Promise<string[]> {
  const v = await getConfig(TUNNEL_WEBHOOKS_KEY, "[]");
  try {
    const arr: unknown = JSON.parse(v);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export async function addOwnedTunnelWebhookId(id: string): Promise<void> {
  const ids = await getOwnedTunnelWebhookIds();
  if (!ids.includes(id)) ids.push(id);
  await setConfig(TUNNEL_WEBHOOKS_KEY, JSON.stringify(ids));
}

export async function removeOwnedTunnelWebhookId(id: string): Promise<void> {
  const ids = await getOwnedTunnelWebhookIds();
  await setConfig(
    TUNNEL_WEBHOOKS_KEY,
    JSON.stringify(ids.filter((x) => x !== id)),
  );
}

// ─── Legacy adoption ───────────────────────────────────────────────────────

/**
 * Seed the state file from a legacy events.db's studio_config rows during
 * migration. Carries the data source and every shared setting across, dropping
 * only the moved data_source key from the generic config bag.
 */
export function adoptLegacyState(
  dataSource: DataSource | null,
  legacyConfig: Record<string, string>,
): void {
  const state = readState();
  if (dataSource) state.dataSource = dataSource;
  for (const [k, v] of Object.entries(legacyConfig)) {
    if (k === "data_source") continue;
    state.config[k] = v;
  }
  writeState(state);
}
