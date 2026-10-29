import "server-only";

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
 * It's a tiny JSON file (.paypal-emulator/state.json). Reads/writes are synchronous so a
 * setConfig never interleaves with a concurrent one across an await boundary.
 * The functions stay async to preserve their previous (DB-backed) signatures.
 */

/**
 * The state file's basename, and the prefix every preserved copy of it starts
 * with. Both derived from ONE name so the writer and the reader below cannot
 * describe two different sets of files. Names only — a DIRECTORY may never be
 * frozen here; see paths() below.
 */
const STATE_FILE_NAME = "state.json";
const PRESERVED_PREFIX = `${STATE_FILE_NAME}.corrupt-`;

// Where the state file IS, answered on every use rather than once at import.
//
// This was `const DATA_DIR = dataDir()`, and that froze the answer at the
// instant the first static import chain reached this module. ESM hoists
// imports above every statement, so a unit test whose FIRST line redirected
// PAYPAL_EMULATOR_DATA_DIR was already too late if anything it imported reached this
// file — and the whole suite then read, and WROTE, the developer's real
// .paypal-emulator: unrecoverable webhook-only rows, deleted by tests that DELETE
// (#285). The import that armed it was three modules away and added for an
// unrelated reason, which is the point: nothing must capture a data-dir path
// at module scope again, here or in lib/db.ts.
//
// Memoised because readState() runs on every getDb() call, i.e. every query,
// and keyed on BOTH inputs dataDir() reads: a changed PAYPAL_EMULATOR_DATA_DIR has to
// MISS, or this is the frozen constant again with extra steps. The two
// fields are compared as they are read rather than folded into one string —
// same answer, no allocation per call: 213ns against the 1.09µs statSync
// readState() performs on that same path regardless.
let pathCache: {
  cwd: string;
  env: string | undefined;
  dir: string;
  file: string;
} | null = null;

function paths(): { dir: string; file: string } {
  const cwd = process.cwd();
  const env = process.env.PAYPAL_EMULATOR_DATA_DIR;
  if (pathCache && pathCache.cwd === cwd && pathCache.env === env) {
    return pathCache;
  }
  const dir = dataDir();
  pathCache = { cwd, env, dir, file: join(dir, STATE_FILE_NAME) };
  return pathCache;
}

/**
 * Which database file the current process reads and writes.
 *
 * Offline is one file for the whole machine; a sandbox is one file PER
 * STORED PROFILE, named by its id. Two sandbox apps sharing a file was the
 * bug the per-profile layout exists to prevent: subscribers arrive only as
 * BILLING.SUBSCRIPTION.* webhook deliveries and PayPal has no
 * list-subscribers API, so once two accounts' rows are mixed into one file
 * neither set can be re-fetched to separate them again.
 *
 * An object rather than a `"sandbox:<id>"` string so no caller can build one
 * by concatenation and mis-parse it back — lib/db.ts turns it into the file
 * basename, and that is the only place the naming rule lives.
 */
export type DbEnv = "offline" | { sandbox: string };

/**
 * Which dataset the dashboard + emulator are pointed at. "mock" forces offline
 * behaviour even when credentials are present (so loading sample data never
 * fires real API calls); "real" means use the PayPal credentials. Unset
 * falls back to credential-based detection.
 *
 * "snapshot" is the sandbox snapshot (#292): the active profile's
 * `sandbox.<id>.db`, read exactly as "real" reads it, with every PayPal call
 * and every write to that file refused. It resolves to the SAME database file
 * as "real" (see envForDataSource), which is the point: the rows on screen
 * are the last ones a sync wrote, and nothing else may join them.
 */
export type DataSource = "mock" | "real" | "snapshot";

interface PayPalEmulatorState {
  dataSource: DataSource | null;
  /** Shared key/value settings (sync_days, owned tunnel webhook ids, …). */
  config: Record<string, string>;
}

// Parsed-state cache keyed by the file's PATH and mtime: readState runs on
// every getDb() call (i.e. every query), so skip the parse when the file
// hasn't changed. Callers get a copy — the cached object is never handed out
// to be mutated in place.
//
// The path is half the key because the data dir is resolved per call (see
// paths() above): two state files in two directories can share an mtime to
// the millisecond, and an mtime-only key would then serve one directory's
// state for the other's — the frozen-path bug (#285) rebuilt inside the
// cache.
let cache: {
  file: string;
  mtimeMs: number;
  state: PayPalEmulatorState;
} | null = null;

function copyOf(state: PayPalEmulatorState): PayPalEmulatorState {
  return { dataSource: state.dataSource, config: { ...state.config } };
}

// Set when a corrupt file could NOT be moved aside. readState runs on every
// getDb() call, i.e. every query, so without this one unmovable file (a
// read-only data dir) would print its warning on all of them; cleared by the
// next successful read, so a later corruption is still reported.
let unmovableStateReported = false;

/**
 * The newest `state.json.corrupt-<timestamp>` sitting in the data dir, or
 * null when there is none.
 *
 * The rename is announced on the server console; the developer is looking at
 * a BROWSER, which shows them a first-run wizard and nothing else. This is
 * what components/layout/preserved-state-notice.tsx renders, so that the two
 * readings of that screen — "PayPal Emulator ate my credentials" and "PayPal Emulator told me
 * where they went" — cannot be confused.
 *
 * Read off the DIRECTORY rather than remembered in a module variable, which
 * is what this was first written as and does not work: Next gives
 * instrumentation, proxy.ts, Server Actions and the RSC render separate
 * module graphs, and the rename happens on the boot path (instrumentation
 * seeds, which reads state) — so the flag was set in a copy of this module
 * the render cannot see, and the notice never appeared. The directory is the
 * one thing all of them share. It also means the notice survives a restart,
 * which is correct: the file is still there and the profiles are still only
 * in it, and it stops the moment the developer renames it back.
 *
 * Costs one readdirSync per layout render — NOT on the query path readState()
 * sits on.
 */
export function preservedStateFile(): string | null {
  const dir = paths().dir;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    // No data dir yet (or unreadable): nothing was preserved into it.
    return null;
  }
  // The names carry an ISO timestamp, so they sort chronologically. Two
  // corruptions inside one millisecond differ by the `-2` suffix below,
  // which sorts right after its base — either is the same state.
  const newest = entries
    .filter((entry) => entry.startsWith(PRESERVED_PREFIX))
    .sort()
    .at(-1);
  return newest ? join(dir, newest) : null;
}

/**
 * Move an unreadable state file aside, under a name nothing writes, and say
 * so on the console.
 *
 * NEVER deleted and never overwritten: this file holds credential-profile
 * secrets in plain text, and the developer who broke the JSON by hand — the
 * docs name the file, so they do — is the only person who can recover them.
 * Renaming it also disarms the sequence this whole function exists for: an
 * unreadable file read as the empty state sends the dashboard to the
 * first-run wizard, and "Start offline instead" writes
 * `{ dataSource: "mock", config: {} }` straight over it. After the rename
 * that write creates a new file and destroys nothing.
 */
function preserveUnreadableState(reason: string): void {
  const { dir, file } = paths();
  const base = join(
    dir,
    `${PRESERVED_PREFIX}${new Date().toISOString().replace(/[:.]/g, "-")}`,
  );
  // Two corruptions inside the same millisecond share a timestamp, and
  // renaming the second over the first would destroy a preserved copy —
  // which is this function's whole job, done backwards.
  let preserved = base;
  for (let n = 2; existsSync(preserved); n++) preserved = `${base}-${n}`;
  try {
    renameSync(file, preserved);
  } catch (err) {
    if (unmovableStateReported) return;
    unmovableStateReported = true;
    console.error(
      `[paypal-emulator] ${file} could not be read as JSON: ${reason}. Moving it ` +
        `aside failed too (${err instanceof Error ? err.message : String(err)}), ` +
        "so PayPal Emulator is starting from an empty state and the next write may " +
        "replace it. Copy the file somewhere safe before using the dashboard.",
    );
    return;
  }
  console.error(
    `[paypal-emulator] ${file} could not be read as JSON: ${reason}. It has been ` +
      `preserved as ${preserved} and PayPal Emulator is starting from an empty state. ` +
      "Fix the JSON and rename it back to keep your sandbox profiles.",
  );
}

function readState(): PayPalEmulatorState {
  const file = paths().file;
  let raw: string;
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
    if (cache && cache.file === file && cache.mtimeMs === mtimeMs) {
      return copyOf(cache.state);
    }
    raw = readFileSync(file, "utf8");
  } catch (err) {
    // Three failures, and telling them apart is the whole job of this catch.
    //
    // MISSING is the only one that is a fresh install: firstRunUnanswered()
    // turns the empty state into the first-run wizard, whose escape hatch
    // writes `{ dataSource: "mock", config: {} }` over this file. Nothing
    // else may take that branch.
    if ((err as { code?: string } | null)?.code === "ENOENT") {
      return { dataSource: null, config: {} };
    }
    // COULD NOT READ IT AT ALL, which is where we are now. readFileSync
    // needs a file descriptor; statSync, existsSync and renameSync do not.
    // So EACCES after a permission change, EMFILE under fd exhaustion (the
    // familiar `next dev` watcher condition) or EBUSY from a Windows lock
    // all arrive here having never seen a byte of the file — and calling
    // that "corrupt" renamed a perfectly VALID state.json to
    // state.json.corrupt-<ts> and presented the wizard, which is the exact
    // symptom preserveUnreadableState exists to prevent, reproduced from a
    // transient error.
    //
    // Returning the empty state instead is not safe either: writeState
    // renames a fresh tmp file over this name, and neither the create nor
    // the rename needs to open the target, so an EACCES state.json would be
    // clobbered by the wizard's escape hatch exactly as before.
    //
    // So refuse, loudly. Every writer reads through here first (setConfig,
    // setDataSource), which makes this throw the write fence as well, and
    // app/error.tsx renders the message. Unreadable bytes we HAVE seen are a
    // different answer, below: those are corruption, and they go aside.
    throw new Error(
      `PayPal Emulator could not read ${file}: ` +
        `${err instanceof Error ? err.message : String(err)}. The file has ` +
        "not been changed, so your sandbox profiles are still in it. Fix " +
        "what is blocking the read (file permissions, or too many open " +
        "files) and reload. PayPal Emulator will not start from an empty state here, " +
        "because the first thing it writes would replace the file.",
      { cause: err },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    preserveUnreadableState(err instanceof Error ? err.message : String(err));
    return { dataSource: null, config: {} };
  }
  // A scalar or an array parses fine and carries no state. Reading it as the
  // empty state is the same silent data loss as a trailing comma, so it takes
  // the same route.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    preserveUnreadableState("the file does not hold a JSON object");
    return { dataSource: null, config: {} };
  }

  const shape = parsed as Partial<PayPalEmulatorState>;
  const ds = shape.dataSource;
  const state: PayPalEmulatorState = {
    dataSource: ds === "mock" || ds === "real" || ds === "snapshot" ? ds : null,
    config:
      shape.config && typeof shape.config === "object"
        ? (shape.config as Record<string, string>)
        : {},
  };
  cache = { file, mtimeMs, state };
  unmovableStateReported = false;
  return copyOf(state);
}

/**
 * Write `contents` to `file` so it is owner-only (0600) before it is reachable
 * under that name, and never half-written there. Write-then-rename, so a
 * crash mid-write can't leave a truncated file in place.
 *
 * Shared by everything PayPal Emulator writes that is a secret on disk: state.json,
 * which holds credential-profile secrets in plain text
 * (lib/credential-profiles.ts), and the emulator's signing key
 * (lib/emulator/cert.ts). Both used to write through a fixed tmp name with
 * only `mode: 0o600`, and three details close the holes that left:
 *
 *   Unique tmp name. A fixed name (`state.json.tmp`) let two PayPal Emulator instances sharing
 *   a data dir — two `next dev` on one checkout — truncate each other's
 *   half-written file and rename the fragment into place.
 *
 *   flag: "wx". `mode` is applied by open(2) only when it CREATES the file.
 *   A leftover tmp at 0644 (the crash-between-write-and-rename case) was
 *   therefore REUSED at its old mode: the secret was written into a
 *   world-readable file and renamed into place that way. "wx" refuses an
 *   existing file instead of adopting its permissions.
 *
 *   chmod BEFORE the rename. Narrowing the file afterwards left a real
 *   window, however short, in which the freshly written secret was readable
 *   by other accounts on the machine. There is none now, and the chmod also
 *   pins the mode exactly rather than leaving it to `mode` minus the process
 *   umask.
 *
 * The rename replaces the old inode outright, so a file left at 0644 by a
 * PayPal Emulator that predates this becomes 0600 on its first write without a chmod
 * of its own.
 *
 * Returns the mtime of the bytes THIS call wrote, read off the tmp path
 * after its handle is closed and before the rename. A rename keeps the
 * inode's mtime, so this is what `statSync(file)` reports for as long as
 * our bytes are the ones at that name. Stat'ing `file` after the rename is
 * not the same question: a second writer renaming over it in between
 * answers with ITS mtime (#955).
 */
export function writeSecretFileAtomic(file: string, contents: string): number {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  // Set once open(2) has created the tmp, and not after the write: a write
  // that fails part-way (ENOSPC) leaves a fragment that is ours to remove,
  // while an EEXIST from "wx" means the file at this name belongs to another
  // writer, and removing it would fail that writer's rename.
  let created = false;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    // Stat the tmp by path once its handle is closed, not fstat the open
    // one: Windows only guarantees the last-write time is current after
    // the handle that wrote is closed, and a stale value here would key the
    // cache on a time the renamed file never reports, so every readState
    // would re-parse. The tmp's name is unique to this call (pid + random
    // suffix, "wx"), so nothing else can have replaced it. The chmod below
    // changes ctime only, and the rename keeps the inode's mtime.
    const { mtimeMs } = statSync(tmp);
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    return mtimeMs;
  } catch (err) {
    // Never leave our fragment behind: it carries the secret, and a leftover
    // tmp is exactly what the fixed name turned into a mode hole.
    if (created) rmSync(tmp, { force: true });
    throw err;
  }
}

function writeState(state: PayPalEmulatorState): void {
  const { dir, file } = paths();
  mkdirSync(dir, { recursive: true });
  // A torn state.json reads as corrupt: readState sets it aside as
  // state.json.corrupt-<ts> (preserveUnreadableState) and the next boot
  // presents the first-run wizard with no data source.
  const mtimeMs = writeSecretFileAtomic(
    file,
    `${JSON.stringify(state, null, 2)}\n`,
  );
  // Keyed on the mtime of the bytes this call wrote, not on a stat of the
  // path after the rename: another writer sharing the data dir (two
  // `next dev` on one checkout, see writeSecretFileAtomic) can rename over
  // the path between the two, and that stat would file OUR state under
  // THEIR mtime. Every later readState here would then hit the cache and
  // serve state missing their change, and the next setConfig would write
  // it back over them (#955). With this key their file is a cache miss.
  cache = { file, mtimeMs, state: copyOf(state) };
}

// ─── Environment resolution ────────────────────────────────────────────────
//
// This mirrors lib/env.ts's getMode()/isOffline(), but resolves synchronously:
// lib/db.ts imports this module to decide which file to open, and lib/env.ts
// imports it too — so this file must not import lib/env.ts (that would be a
// cycle).
//
// The "can PayPal Emulator go online at all?" half of that decision USED to be a
// synchronous process.env read in lib/env-flags (hasCredentials()). It moved
// up here when credentials became stored profiles: the answer now lives in
// state.json, env-flags may not import this module (this module imports IT,
// for dataDir()), and lib/credential-profiles.ts cannot be imported from here
// either for the same one-way reason. The read is still synchronous — that is
// the property db.ts depends on — because readState() is mtime-cached, so
// asking "are there profiles?" on every query costs a stat.

/**
 * The environment (hence database file) a given data source maps to.
 * Mode resolution (`resolveDbEnv`) reads it, and `sandboxSnapshotActive`
 * below answers from the same inputs, so the two cannot disagree.
 *
 * Offline with no stored profiles is not a preference, it is the only thing
 * PayPal Emulator can do: there is nothing to authenticate as. Keeping that rule here
 * rather than in the callers is what stops a sandbox database file being
 * opened for a PayPal Emulator that can never fill it.
 *
 * The sandbox answer names the ACTIVE PROFILE, so it is the one place that
 * decides which of several sandbox files is the current one. Reading it from
 * `activeProfileIdSync` (rather than from the raw stored selection) is what
 * keeps a dangling selection — a deleted profile still named in state.json —
 * pointing at the same file the credential resolver authenticates as.
 *
 * "snapshot" takes the same branch as "real" on purpose: the sandbox snapshot
 * shows that profile's file, and the emulator keeps offline.db to itself.
 * Which calls and writes the snapshot refuses is decided by
 * `sandboxSnapshotActive` below, not by pointing it at a third file.
 */
export function envForDataSource(ds: DataSource | null): DbEnv {
  if (pinnedOfflineByEnv()) return "offline";
  if (ds === "mock") return "offline";
  const profileId = activeProfileIdSync();
  return profileId ? { sandbox: profileId } : "offline";
}

/** The database file the current process should be reading and writing. */
export function resolveDbEnv(): DbEnv {
  return envForDataSource(readState().dataSource);
}

/**
 * True while PayPal Emulator is showing the sandbox snapshot (#292): the active
 * profile's last-synced data, with no PayPal call and no write to that file.
 *
 * Answered from the same three inputs as `envForDataSource`, so the snapshot
 * can only be "on" while the resolver really is pointing at a sandbox file:
 * the pin and an empty profile list both resolve to the emulator, and then
 * there is no snapshot to protect. Synchronous for the same reason the
 * resolver is: lib/paypal-http.ts asks it before every outbound request.
 */
export function sandboxSnapshotActive(): boolean {
  if (pinnedOfflineByEnv()) return false;
  if (readState().dataSource !== "snapshot") return false;
  return activeProfileIdSync() !== null;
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

// ─── Webhook forward target ────────────────────────────────────────────────

/**
 * The state-store key holding the forward target set from Settings (#1015).
 * Cleared by storing "", the way a removed active profile is. PAYPAL_EMULATOR_FORWARD_URL
 * outranks it whenever that is set: `forwardUrlSetting` (lib/env.ts) is the
 * one place that chooses between the two.
 */
export const FORWARD_URL_KEY = "forward_url";

/**
 * The forward target stored from Settings, or "" when there is none.
 * Synchronous because `getForwardUrl` is: it is asked per delivery and per
 * render, and readState() already skips the parse while the file's mtime is
 * unchanged, so a value saved in Settings is read by the very next delivery
 * with no restart.
 */
export function storedForwardUrlSync(): string {
  return readState().config[FORWARD_URL_KEY] ?? "";
}

// ─── Credential profiles ───────────────────────────────────────────────────
//
// Adding, deleting, masking and resolving profiles is lib/credential-profiles.ts's
// business. What lives HERE is the persisted SHAPE, the one parser, and the
// three synchronous questions the rest of PayPal Emulator asks about it.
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
  /**
   * PayPal's `app_id`, from the last exchange that reported one. A refused
   * exchange reports none and leaves this alone: which app the pair belongs
   * to is still true after the secret stops working.
   */
  appId: string | null;
  /**
   * ISO timestamp of the last sandbox token exchange run for this profile,
   * whether it passed or failed, with `lastTestOk` saying which. Both are
   * written by one function (`recordCredentialTest` in
   * lib/credential-profiles.ts) so the pair cannot disagree.
   */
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
 * The characters a profile id may use, because the id NAMES A FILE:
 * lib/db.ts derives `sandbox.<id>.db` from it. Generated ids are already
 * slugs (`profileId` in lib/credential-profiles.ts), so this only ever bites
 * a hand-edited state.json — where an id of `../../evil` or a leading dot
 * would point PayPal Emulator's SQLite client outside the data directory, and an id
 * carrying a separator would silently create a file nothing can enumerate.
 * An entry that cannot name a file is not a profile.
 *
 * Exported because the parse is no longer the only gate: `envDbFile` in
 * lib/db.ts tests it too. It has to, because the ids that reach it do not all
 * come from the parse — `removeCredentialProfile` took an id straight off the
 * request, and `/../offline` joined onto `sandbox.` + `.db` resolved to
 * `offline.db`, so asking to delete a profile that did not exist deleted the
 * offline environment's database instead.
 */
export const PROFILE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * One entry of the stored list, or null when it cannot be a profile.
 *
 * An entry without BOTH a client id and a secret is dropped rather than
 * repaired: it cannot authenticate, and counting it would tell the first-run
 * gate PayPal Emulator is configured when it is not.
 *
 * The five fields after `createdAt` arrived with Phase 2, so every profile
 * written by an older PayPal Emulator is missing them. They are normalised here rather
 * than trusted from the JSON — a `lastTestOk` that reads `undefined` renders
 * as neither "tested" nor "failed", and `notes` as `undefined` breaks the
 * `notes ?? ""` the form fills itself from.
 *
 * The id is checked against `PROFILE_ID_SHAPE` for the reason above it: the
 * id names the profile's database file.
 */
function normaliseProfile(entry: unknown): CredentialProfile | null {
  if (!entry || typeof entry !== "object") return null;
  const raw = entry as Record<string, unknown>;
  const id = storedText(raw.id);
  const clientId = storedText(raw.clientId);
  const secret = storedText(raw.secret);
  if (!id || !PROFILE_ID_SHAPE.test(id) || !clientId || !secret) return null;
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
//
// `dropped` rides along because it is a property of the PARSE, not of the
// list: the entries that failed are gone by the time a cache hit answers, so
// recomputing it there is impossible — and answering `false` would let the
// sweep gate below trust on its second call a list it refused on its first.
let profileCache: {
  raw: string;
  profiles: CredentialProfile[];
  dropped: boolean;
} | null = null;

// Set by the parse below when the stored text cannot be acted on: not JSON,
// not an array, or a list whose ids name one file (`collidingIds`). The
// read-only questions answer "no profiles" from that, because they run inside
// the database-file resolver where a throw takes the whole app down; the
// WRITERS must not, which is what readCredentialProfilesForWrite is for, and
// neither may anything that reads an ABSENT profile as permission to delete
// its file — see profileListAuthoritative.
let profilesUnreadable = false;

// Set when the text parsed as an array but at least one ENTRY could not be
// read as a profile (`normaliseProfile` returned null). Deliberately NOT the
// same flag as `profilesUnreadable`: the entries that did parse are usable,
// so reads and writes carry on with them. What must not carry on is anything
// that reads an id's ABSENCE as permission to destroy — a profile PayPal Emulator
// cannot read is not a profile that does not exist, and one blanked
// `"secret": ""` in a hand edit was enough to have the next reset classify
// that profile's `sandbox.<id>.db` as orphaned and unlink it.
let profilesDropped = false;

// The stored text an id collision was already reported for. parsedProfiles
// runs on every query and does not cache an unreadable list, so without this
// one hand-edited file would print its sentence on every database call;
// keying it on the text means a later, different collision is still reported.
let idCollisionReported: string | null = null;

/**
 * Two ids that name ONE file, or null when every id is distinct.
 *
 * Compared lowercased, not literally: macOS and Windows filesystems are
 * case-insensitive, so `Acme` and `acme` are one `sandbox.<id>.db` inode
 * while lib/db.ts's connection cache — keyed by the path it was asked for,
 * character for character — holds a separate client for each. Two clients
 * writing one file is the shared-database case the per-profile layout exists
 * to make unrepresentable, arrived at from the other end.
 */
function collidingIds(
  profiles: readonly CredentialProfile[],
): [string, string] | null {
  const seen = new Map<string, string>();
  for (const profile of profiles) {
    const key = profile.id.toLowerCase();
    const first = seen.get(key);
    if (first !== undefined) return [first, profile.id];
    seen.set(key, profile.id);
  }
  return null;
}

/**
 * The parsed list, shared and READ-ONLY. Malformed, partial or truncated
 * state degrades to "no profiles" — this runs on the boot path and inside the
 * database-file resolver, where a throw would take the whole app down over a
 * hand-edited JSON file.
 *
 * A list whose ids collide case-insensitively is treated as unreadable rather
 * than as the profiles it lists: acting on it would open one database file
 * through two clients (see `collidingIds`). Unreadable is the right state for
 * it — the read-only questions fall back to offline, and every writer refuses
 * instead of serialising a list PayPal Emulator cannot act on.
 *
 * A SINGLE unreadable entry among good ones is different again: the good ones
 * are still profiles, so they are returned, but the fact that something was
 * dropped is recorded in `profilesDropped` for `profileListAuthoritative`.
 * Silently narrowing the list is what made the orphan sweep delete the
 * dropped profile's database file, one level below the empty-list case the
 * gate was written for.
 */
function parsedProfiles(): readonly CredentialProfile[] {
  const raw = readState().config[CREDENTIAL_PROFILES_KEY];
  profilesUnreadable = false;
  profilesDropped = false;
  if (!raw) return [];
  if (profileCache?.raw === raw) {
    profilesDropped = profileCache.dropped;
    return profileCache.profiles;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    profilesUnreadable = true;
    return [];
  }
  if (!Array.isArray(parsed)) {
    profilesUnreadable = true;
    return [];
  }
  const normalised = parsed.map(normaliseProfile);
  const profiles = normalised.filter((p): p is CredentialProfile => p !== null);
  profilesDropped = profiles.length !== normalised.length;
  const collision = collidingIds(profiles);
  if (collision) {
    profilesUnreadable = true;
    if (idCollisionReported !== raw) {
      idCollisionReported = raw;
      console.error(
        `[paypal-emulator] ${paths().file} lists two sandbox profiles whose ids differ ` +
          `only by case ("${collision[0]}" and "${collision[1]}"). On a ` +
          "case-insensitive filesystem both name one sandbox database file, " +
          "so two connections would overwrite each other's rows. PayPal Emulator is " +
          "treating the list as unreadable. Rename one id in state.json to " +
          "fix it.",
      );
    }
    return [];
  }
  // Said once per stored text, not once per query: the cache hit above
  // returns before this line, so the sentence lands on the boot that first
  // read the broken entry rather than on every database call.
  if (profilesDropped) {
    console.error(
      `[paypal-emulator] ${paths().file} lists ${normalised.length} sandbox profiles ` +
        `but ${normalised.length - profiles.length} of them could not be ` +
        "read. An entry needs an id PayPal Emulator can name a file with, a client " +
        "id and a secret. PayPal Emulator is carrying on with the " +
        `${profiles.length} it could read, and will not delete any sandbox ` +
        "database file until the rest are fixed or removed: a profile it " +
        "cannot read is not a profile that does not exist.",
    );
  }
  profileCache = { raw, profiles, dropped: profilesDropped };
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
 * Exact sentence a refused profile write reports. Tests and the Settings form
 * quote it, so it is a constant rather than an inline string.
 */
export const UNREADABLE_PROFILE_LIST_MESSAGE =
  "Your stored sandbox profiles could not be read from state.json, so writing would overwrite them. Fix or move that file, then reload.";

/**
 * The list for a caller that is about to write it back — same profiles as
 * `readCredentialProfiles`, except that unreadable stored text THROWS instead
 * of reading as "no profiles".
 *
 * Every writer serialises this array over `credential_profiles`, so degrading
 * to `[]` here is a delete: one bad character in the stored JSON and adding a
 * sandbox would replace every profile with the single new one, destroying
 * pairs that fixing that character would have brought back. The read-only
 * questions keep degrading for the reason above them; a write has a caller
 * that can be told no.
 */
export function readCredentialProfilesForWrite(): CredentialProfile[] {
  const profiles = [...parsedProfiles()];
  if (profilesUnreadable) throw new Error(UNREADABLE_PROFILE_LIST_MESSAGE);
  return profiles;
}

/**
 * True when state.json can be TRUSTED to say which profiles exist — every
 * entry parsed cleanly AND the file it came from is there.
 *
 * For callers that act on the ABSENCE of a profile, where "no profiles" and
 * "the list could not be read" are opposite instructions. The orphan sweep
 * (`removeOrphanedEnvDbs` in lib/db.ts) is the one that matters: it deletes
 * every `sandbox.<id>.db` whose id is not in the list, so reading a
 * hand-broken `credential_profiles` as "no profiles" made "Reset all data"
 * delete every sandbox account's subscribers — rows no PayPal API can hand
 * back — while the confirm strip promised the other environments were
 * untouched.
 *
 * Three separate questions, because each of them was reached by a different
 * hand edit and only the first was covered at first:
 *
 *   • `profilesUnreadable` — the whole value is unusable (not JSON, not an
 *     array, or ids that name one file).
 *   • `profilesDropped` — ONE entry among good ones failed the parse. The
 *     list still reads "clean", and that profile is simply missing from it,
 *     so its file looked exactly like the file of a profile the developer had
 *     deleted. A blanked `"secret": ""` mid-rotation is all it takes.
 *   • `existsSync(paths().file)` — a data dir with no state.json at all
 *     (PAYPAL_EMULATOR_DATA_DIR pointed at a restored or foreign directory) parses to
 *     the empty state with nothing malformed about it, and the database files
 *     sitting next to it are exactly the ones that must not be swept.
 *
 * `readCredentialProfilesForWrite` stays the guard for callers that REPLACE
 * the list; this is the guard for callers that read absence as permission to
 * destroy.
 */
export function profileListAuthoritative(): boolean {
  // parsedProfiles() is what sets the two flags, so it has to run first.
  parsedProfiles();
  return !profilesUnreadable && !profilesDropped && existsSync(paths().file);
}

/**
 * The active profile's id, or null when nothing is stored.
 *
 * A selection naming a profile that has since been deleted falls back to the
 * FIRST stored profile rather than to nothing. A dangling id used to resolve
 * to `.env.local`, and that fallback is gone — without this, deleting the
 * active profile while another remained would leave PayPal Emulator unable to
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

// ─── PayPal Emulator-owned tunnel webhooks ─────────────────────────────────────────────
//
// The PayPal webhook endpoints PayPal Emulator itself registered for its Quick Tunnel,
// persisted so cleanup across restarts can prove ownership.
// Cleanup must NEVER key off the URL shape (*.trycloudflare.com) alone —
// teammates and other tools use Quick Tunnels against the same PayPal app,
// and deleting their endpoints breaks them silently. Shared, not per-env: the
// endpoints live in the real PayPal account regardless of on-screen mode.
//
// Each entry carries the profile it was registered UNDER. An endpoint lives
// inside one PayPal app, so only that app's token can see or delete it: with
// several profiles, a sweep that judged every owned id against the endpoint
// list of whichever app happens to be active would find another app's
// endpoint missing, conclude PayPal had forgotten it, and drop the only
// record that it is PayPal Emulator's to delete — leaking it against that app's
// ten-webhook cap forever.

const TUNNEL_WEBHOOKS_KEY = "paypal_emulator_tunnel_webhook_ids";

/** One endpoint PayPal Emulator registered, and the profile whose app holds it. */
export interface OwnedTunnelWebhook {
  id: string;
  /**
   * null for an entry written before per-profile databases, when PayPal Emulator had
   * one credential pair and the owner was never in question.
   */
  profileId: string | null;
}

export async function getOwnedTunnelWebhooks(): Promise<OwnedTunnelWebhook[]> {
  const v = await getConfig(TUNNEL_WEBHOOKS_KEY, "[]");
  try {
    const arr: unknown = JSON.parse(v);
    if (!Array.isArray(arr)) return [];
    return arr.flatMap((entry) => {
      if (typeof entry === "string") return [{ id: entry, profileId: null }];
      if (!entry || typeof entry !== "object") return [];
      const raw = entry as Record<string, unknown>;
      if (typeof raw.id !== "string" || !raw.id) return [];
      return [
        {
          id: raw.id,
          profileId: typeof raw.profileId === "string" ? raw.profileId : null,
        },
      ];
    });
  } catch {
    return [];
  }
}

export async function addOwnedTunnelWebhook(
  id: string,
  profileId: string | null,
): Promise<void> {
  const owned = await getOwnedTunnelWebhooks();
  const known = owned.find((entry) => entry.id === id);
  if (known) known.profileId = profileId;
  else owned.push({ id, profileId });
  await setConfig(TUNNEL_WEBHOOKS_KEY, JSON.stringify(owned));
}

export async function removeOwnedTunnelWebhook(id: string): Promise<void> {
  const owned = await getOwnedTunnelWebhooks();
  await setConfig(
    TUNNEL_WEBHOOKS_KEY,
    JSON.stringify(owned.filter((entry) => entry.id !== id)),
  );
}

// ─── Tunnel webhook registrations with no known outcome ──────────────────────
//
// A create whose answer was lost may still have registered an endpoint, and
// when the follow-up lookup fails too, or runs before PayPal has committed
// it, nothing records the id. The owned list above cannot hold it, so the
// callback URL is held here instead, under the profile whose app was asked,
// until a later registration under that profile can look for it (#925).
//
// Keyed by URL because the URL is all PayPal Emulator knows: an exact match
// is the only proof an endpoint is the one this registration asked for.

const PENDING_TUNNEL_WEBHOOKS_KEY = "paypal_emulator_pending_tunnel_webhooks";

/**
 * Pending entries kept per profile. PayPal holds at most ten endpoints per
 * app (WEBHOOK_NUMBER_LIMIT_EXCEEDED, lib/paypal-errors.ts), so more than ten
 * unresolved creates cannot all have registered one; past that the oldest is
 * dropped and a run of failures cannot grow the list without limit.
 */
export const PENDING_TUNNEL_WEBHOOK_LIMIT = 10;

/** A callback URL a create was sent for, under the profile whose app holds it. */
export interface PendingTunnelWebhook {
  profileId: string;
  url: string;
  /**
   * Set when one successful list has already come back without an endpoint
   * at `url`. The next list that misses it too clears the entry (see
   * reconcileTunnelWebhooks in lib/tunnel-webhook.ts).
   */
  missed?: true;
}

export async function getPendingTunnelWebhooks(): Promise<
  PendingTunnelWebhook[]
> {
  const v = await getConfig(PENDING_TUNNEL_WEBHOOKS_KEY, "[]");
  try {
    const arr: unknown = JSON.parse(v);
    if (!Array.isArray(arr)) return [];
    return arr.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const raw = entry as Record<string, unknown>;
      if (typeof raw.profileId !== "string" || !raw.profileId) return [];
      if (typeof raw.url !== "string" || !raw.url) return [];
      const parsed: PendingTunnelWebhook = {
        profileId: raw.profileId,
        url: raw.url,
      };
      if (raw.missed === true) parsed.missed = true;
      return [parsed];
    });
  } catch {
    return [];
  }
}

/**
 * Record `entry` as the newest pending registration for its profile. Adding
 * one already held moves it to newest rather than storing it twice, and
 * clears any miss: a new create for the URL starts its lists over.
 */
export async function addPendingTunnelWebhook(
  entry: PendingTunnelWebhook,
): Promise<void> {
  const held = await getPendingTunnelWebhooks();
  const others = held.filter((e) => e.profileId !== entry.profileId);
  const mine = held.filter(
    (e) => e.profileId === entry.profileId && e.url !== entry.url,
  );
  mine.push({ profileId: entry.profileId, url: entry.url });
  await setConfig(
    PENDING_TUNNEL_WEBHOOKS_KEY,
    JSON.stringify([...others, ...mine.slice(-PENDING_TUNNEL_WEBHOOK_LIMIT)]),
  );
}

/** Record that a list came back without an endpoint at `entry`'s URL. */
export async function markPendingTunnelWebhookMissed(
  entry: PendingTunnelWebhook,
): Promise<void> {
  const held = await getPendingTunnelWebhooks();
  await setConfig(
    PENDING_TUNNEL_WEBHOOKS_KEY,
    JSON.stringify(
      held.map((e) =>
        e.profileId === entry.profileId && e.url === entry.url
          ? { ...e, missed: true }
          : e,
      ),
    ),
  );
}

export async function removePendingTunnelWebhook(
  entry: PendingTunnelWebhook,
): Promise<void> {
  const held = await getPendingTunnelWebhooks();
  await setConfig(
    PENDING_TUNNEL_WEBHOOKS_KEY,
    JSON.stringify(
      held.filter(
        (e) => e.profileId !== entry.profileId || e.url !== entry.url,
      ),
    ),
  );
}
