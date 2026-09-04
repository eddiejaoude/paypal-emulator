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
import { dataDir, forcedOfflineByEnv, isLiveEnv } from "@/lib/env-flags";

/**
 * Shared, cross-environment state — the one thing that must live OUTSIDE the
 * per-environment SQLite files.
 *
 * Two reasons it can't live in a database:
 *   1. The active data source decides WHICH database file to open, so it can't
 *      itself be read from that file (chicken-and-egg).
 *   2. Settings like the sync window are shared across offline / sandbox / live
 *      — a developer sets "14 days" once, not once per environment.
 *
 * It's a tiny JSON file (.studio/state.json). Reads/writes are synchronous so a
 * setConfig never interleaves with a concurrent one across an await boundary.
 * The functions stay async to preserve their previous (DB-backed) signatures.
 */

const DATA_DIR = dataDir();
const STATE_FILE = join(DATA_DIR, "state.json");

/** Which environment's data a database file holds. Also the DB file basename. */
export type DbEnv = "offline" | "sandbox" | "live";

/**
 * Which dataset the dashboard + emulator are pointed at. "mock" forces offline
 * behaviour even when credentials are present (so loading sample data never
 * fires real API calls); "real" means use the live PayPal credentials. Unset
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
// cycle). Both read the same env vars, and now through the same zero-import
// leaf (lib/env-flags), so "the two must agree" is enforced by sharing one
// implementation rather than by keeping two copies in step.

/**
 * The environment (hence database file) a given data source maps to. Extracted
 * so live resolution and legacy-file adoption share one mapping.
 */
export function envForDataSource(ds: DataSource | null): DbEnv {
  if (forcedOfflineByEnv()) return "offline";
  if (ds === "mock") return "offline";
  return isLiveEnv() ? "live" : "sandbox";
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
