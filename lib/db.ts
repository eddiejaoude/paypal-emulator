import "server-only";

import { createClient, type Client, type InStatement } from "@libsql/client";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { RESET_BACKUPS_KEPT, RESET_TABLES } from "@/lib/data-reset";
import { dataDir } from "@/lib/env-flags";
import {
  type DbEnv,
  PROFILE_ID_SHAPE,
  profileListAuthoritative,
  readCredentialProfiles,
  resolveDbEnv,
} from "./state-store";
import { nowIso } from "@/lib/now";
import { extractResourceRefs } from "./request-correlation";
import { toUtcIso } from "./payment-key";

/**
 * LibSQL (SQLite) client for PayPal Emulator — one database file PER
 * environment, where "environment" means offline OR ONE SANDBOX PROFILE.
 *
 * Offline gets `offline.db`; every stored sandbox profile gets its own
 * `sandbox.<profileId>.db`. Switching modes or profiles just switches files
 * and never destroys anything. This matters because subscribers cannot be
 * re-fetched — PayPal has no list-subscribers API; they only accumulate from
 * BILLING.SUBSCRIPTION.* webhook deliveries — so a shared file that got wiped
 * on a mode switch permanently lost real data, and two sandbox ACCOUNTS
 * sharing one file would mix two sets of those unrecoverable rows together
 * with no way to separate them afterwards.
 *
 * Clear one environment any time with: rm .paypal-emulator/offline.db (or
 * .paypal-emulator/sandbox.<profileId>.db)
 *
 * getDb() opens the file for the CURRENT environment (resolved from the shared
 * state file). getDbForEnv() / withDbEnv() open an EXPLICIT one — used by the
 * webhook route so a tunnel delivery is written to the file of the profile
 * whose app registered the webhook, whatever the UI is pointed at.
 */

// Where the data lives is asked of dataDir() on every use, never captured in
// a module constant. This was `const DATA_DIR = dataDir()`, which froze the
// answer at the moment the first static import chain reached this file:
// because ESM hoists imports above every statement, a unit test that
// redirected PAYPAL_EMULATOR_DATA_DIR on its first line had already lost, and the
// suite opened — and wrote — the developer's real .paypal-emulator (#285).
//
// This IS on the query path, and the comment used to claim otherwise:
// openDb() builds the file path BEFORE it looks in the client cache, so
// every getDb() pays one dataDir(). Measured here at ~355ns (process.cwd()
// 9ns, the env read 190ns, resolve() the rest) against the ~1.09µs statSync
// that readState() performs on the same call. The containment check
// envDbPath() now runs (pathInsideDir, #1483) adds ~490ns more, resolve()
// plus relative() against a plain join() (153ns to 641ns, Node 24, 3M
// calls), so there is still nothing to memoise — but a comment that
// misdescribes a hot path is how the next person makes a bad decision about
// it. lib/state-store.ts does memoise its half, keyed on BOTH inputs
// dataDir() reads, so a changed PAYPAL_EMULATOR_DATA_DIR has to miss.

/** The offline environment's file. The one basename with no profile in it. */
const OFFLINE_DB_FILE = "offline.db";

/**
 * A per-profile sandbox file, and the id inside it. The naming rule lives
 * here alone: `envDbFile` writes these names and `listSandboxDbFiles` reads
 * them back, so nothing else needs to know the shape.
 *
 * A bare `sandbox.db` never matches: the id group needs at least one
 * character. Nothing in PayPal Emulator writes, reads or adopts that name — every
 * sandbox's data lives in `sandbox.<profileId>.db`.
 */
const SANDBOX_DB_FILE = /^sandbox\.(.+)\.db$/;

/**
 * Database files an EARLIER PayPal Emulator wrote that this one can never open.
 *
 * `live.db` is the only fixed member: before live mode was removed, a sync
 * against a real account wrote production transaction metadata and subscriber
 * emails into it. No code path may open it again — but that also meant no
 * surface could SEE it, so the file sat on disk holding real-account data
 * with nothing left that could reset or even mention it. Invisible-and-kept
 * is the worse of the two defaults, so the factory reset deletes it
 * (removeOrphanedEnvDbs below).
 *
 * A bare `sandbox.db` is deliberately NOT a member, and is neither swept nor
 * adopted. `live.db` earns its place because a released PayPal Emulator really did
 * write one; the only machines that can hold a `sandbox.db` are pre-release
 * installs whose upgrade path this branch dropped on purpose, so there is no
 * released-PayPal Emulator file to clean up and nothing that could say which profile
 * an unattributed sandbox file belongs to. Deleting a developer's only copy
 * of webhook-only rows on a guess is the one thing worse than leaving a file
 * PayPal Emulator never opens: whoever has one moves or removes it by hand.
 */
const ORPHANED_DB_FILES = ["live.db"];

/**
 * The basename an environment's data lives in.
 *
 * The id is re-checked here, not just where profiles are parsed, because not
 * every id that reaches this function came from the parse: `deleteProfileDb`
 * was handed the id straight off a delete request, and `/../offline` joined
 * between `sandbox.` and `.db` resolves — path.join pops the `sandbox.`
 * component — to the OFFLINE environment's file. Asking to delete a profile
 * that did not exist therefore deleted offline.db, or any *.db a
 * relative path could reach. A refusal here makes that unrepresentable
 * whatever a future call site passes in.
 */
function envDbFile(env: DbEnv): string {
  if (env === "offline") return OFFLINE_DB_FILE;
  if (!PROFILE_ID_SHAPE.test(env.sandbox)) {
    throw new Error(
      `Refusing to name a database file for the profile id ${JSON.stringify(
        env.sandbox,
      )}: it is not a valid stored-profile id.`,
    );
  }
  return `sandbox.${env.sandbox}.db`;
}

/**
 * `name` resolved inside `dir`, or a refusal when it would land anywhere
 * else (#1483).
 *
 * Every name that reaches this was shape-checked by its caller first: a
 * profile id against PROFILE_ID_SHAPE in `envDbFile`, a workflow id against
 * `isWorkflowId` in lib/workflow-store.ts. This is the second line, at the
 * path the file call receives, so a future caller that skips the shape check
 * still cannot reach outside the directory, and so code scanning sees the
 * containment where it flags the path (js/path-injection). Resolved, then
 * made relative to the directory: a parent step, an absolute path, another
 * drive and the directory itself all come back as something other than a
 * plain name below it.
 */
export function pathInsideDir(dir: string, name: string): string {
  const path = resolve(dir, name);
  const rel = relative(dir, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `PayPal Emulator refused the file name ${JSON.stringify(name)}: it does not resolve to a file inside ${dir}, so nothing was read or written. Pass a bare file name with no ".." and no leading "/".`,
    );
  }
  return path;
}

/** Absolute path to an environment's SQLite file. */
export function envDbPath(env: DbEnv): string {
  return pathInsideDir(dataDir(), envDbFile(env));
}

/**
 * True when an environment's database file exists on disk. A pure probe — it
 * never opens (and therefore never creates) the file, so callers can ask
 * "has this environment ever been used?" without side effects.
 */
export function envDbExists(env: DbEnv): boolean {
  return existsSync(envDbPath(env));
}

/**
 * Every per-profile sandbox file in the data dir, by basename, sorted.
 *
 * The enumeration that replaced a fixed environment list: the set of sandbox
 * files is whatever profiles the developer has added, so anything that used
 * to iterate `["offline", "sandbox"]` has to read the directory instead.
 * Returns [] when the data dir does not exist yet — that is a fresh clone,
 * not an error.
 */
export function listSandboxDbFiles(): string[] {
  const dir = dataDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => SANDBOX_DB_FILE.test(name))
    .sort();
}

/**
 * The profile ids that HAVE a database file, the basenames above with the
 * naming rule undone.
 *
 * Minting an id has to count these as taken (`addCredentialProfile` in
 * lib/credential-profiles.ts), not just the ids of stored profiles. Deleting
 * a profile keeps its file by default, which frees the slug while the data
 * stays: re-adding a sandbox called "Marketplace" then minted `marketplace`
 * again and handed the DELETED account's subscribers to a different PayPal
 * app — the cross-account mixing this whole layout exists to prevent,
 * reached through the default branch of the delete strip.
 */
export function listSandboxDbProfileIds(): string[] {
  return listSandboxDbFiles().flatMap(
    (name) => SANDBOX_DB_FILE.exec(name)?.[1] ?? [],
  );
}

/**
 * Delete one profile's database file, WAL sidecars included. Called only when
 * the developer deleting a profile explicitly asks for its data to go too
 * (app/actions/credentials.ts) — the default is to keep the file, because the
 * subscribers in it cannot be re-fetched and a mis-click is not consent.
 *
 * The cached client is CLOSED first, and that is why this is async. Dropping
 * the cache entry alone left the client open: a concurrent render (the
 * deleted profile is usually the active one) kept a descriptor on the
 * unlinked inode and SQLite recreated `-wal`/`-shm` under the old path on its
 * next write, so the file the developer asked to destroy came back holding
 * rows. On Windows the unlink refuses outright with EBUSY while a handle is
 * open, which threw out of the middle of `removeCredentialProfile`.
 */
export async function deleteProfileDb(profileId: string): Promise<void> {
  // Named before anything is closed or unlinked: an id this cannot name is
  // not a file this may delete, and envDbFile (through envDbPath) refuses
  // those outright.
  const path = envDbPath({ sandbox: profileId });
  await closeEnvDb(path);
  removeDbFiles(path);
}

/**
 * Close a cached client and then drop it, so nothing of ours still holds the
 * inode when the file is unlinked.
 *
 * That order is the whole function. Dropping the entry FIRST looks safer —
 * "a getDb() racing this should open the fresh file" — but the entry holds
 * the OPEN PROMISE, and a first open is exactly when a delete is most likely
 * to race it: the profile is being created and destroyed in the same session.
 * With the entry already gone, that caller missed the cache, started a second
 * `bootstrapDb` on the same file (two concurrent migrations, the one thing
 * the promise cache exists to prevent) and kept a live handle across the
 * unlink, so SQLite wrote the `-wal`/`-shm` back under the deleted path and
 * the file the developer asked to destroy came back holding rows.
 *
 * Awaiting first means the racing caller is handed the SAME client, closed,
 * and fails loudly on its next query instead of quietly writing to a file
 * that is about to disappear.
 */
async function closeEnvDb(path: string): Promise<void> {
  const open = clients.get(path);
  if (!open) return;
  try {
    const client = await open;
    liveDbs().delete(client);
    client.close();
  } catch {
    // A bootstrap that never resolved, or a close that failed, holds nothing
    // this function can release. The unlink is still the right next step.
  } finally {
    // Only if it is still the same attempt: openDb's rejection handler drops
    // a failed open on the same terms, and a re-open that happened while the
    // close was in flight is not ours to evict.
    if (clients.get(path) === open) clients.delete(path);
  }
}

/**
 * Unlink a database file, the two sidecars WAL mode keeps beside it, and the
 * reset's backups of it (`backupEnvDb`). The backups go too because every
 * caller is deleting the data for good: "Also delete its data" on a profile,
 * and the orphan sweep of a file nothing can open. A `.bak` left behind
 * would be the same rows under another name.
 */
function removeDbFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    // force: a sidecar only exists while the file is open, and a clean close
    // removes it — its absence is the normal case, not an error.
    rmSync(`${path}${suffix}`, { force: true });
  }
  for (const name of listBackups(path, { partial: true })) {
    rmSync(join(dirname(path), name), { force: true });
  }
}

// ─── Backups ───────────────────────────────────────────────────────────────
//
// "Reset all data" copies the environment's file before it deletes anything
// (#1258), so a reset run by a test suite or an agent against the wrong data
// dir is recoverable by hand (/docs/modes, "Restore a reset from its backup").

/**
 * The stamp in a backup's name: the UTC instant in ISO 8601 basic format, to
 * the millisecond (`20261029T021500.123Z`), plus `-<n>` when a copy with
 * that stamp already exists. The stamp repeats whenever `Date` is pinned,
 * which this repository does on purpose (the frozen e2e evidence clock, the
 * test clock), and a repeat must never replace a copy the developer was
 * promised. Captured: the instant, then the counter.
 */
const BACKUP_STAMP = String.raw`(\d{8}T\d{6}\.\d{3}Z)(?:-(\d+))?`;

/**
 * The basenames of one database file's backups, oldest first.
 * `<file>.<stamp>.bak`, matched whole and anchored on the file's own name, so
 * `sandbox.a.db`'s backups are never confused with another profile's, even
 * one whose id starts the same way. `partial` adds the `.bak.tmp` a crashed
 * backup can leave, which `removeDbFiles` deletes with the file and
 * `backupEnvDb` sweeps before it writes.
 *
 * Ordered by instant, then by counter: a plain string sort would put
 * `…Z-1.bak` before `…Z.bak`, because `-` sorts before `.`.
 */
function listBackups(
  dbPath: string,
  opts: { partial?: boolean } = {},
): string[] {
  const dir = dirname(dbPath);
  if (!existsSync(dir)) return [];
  const file = basename(dbPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^${file}\\.${BACKUP_STAMP}\\.bak${opts.partial ? "(?:\\.tmp)?" : ""}$`,
  );
  return readdirSync(dir)
    .flatMap((name) => {
      const match = pattern.exec(name);
      return match
        ? [{ name, instant: match[1] ?? "", copy: Number(match[2] ?? 0) }]
        : [];
    })
    .sort((a, b) =>
      a.instant === b.instant
        ? a.copy - b.copy
        : a.instant < b.instant
          ? -1
          : 1,
    )
    .map(({ name }) => name);
}

/**
 * Write a consistent copy of an environment's database to
 * `<file>.<stamp>.bak` in the data directory, keep the
 * {@link RESET_BACKUPS_KEPT} newest copies of that one file, and return the
 * new copy's basename. Returns null, writing nothing, when every table the
 * reset empties is already empty: a run of resets on an empty store would
 * otherwise rotate the last copy that held anything out of the directory.
 *
 * `VACUUM INTO` on the open client, never a file copy: rows committed since
 * the last checkpoint live in `<file>-wal`, and a copy of the `.db` alone
 * would miss them (#868, the section on the write-ahead log below). The copy
 * is written under a `.tmp` name and renamed into place, so a crash never
 * leaves a half-written `.bak` that looks like a good one.
 *
 * Throws when the copy fails, and the reset then deletes nothing: a reset
 * that promises a backup must not run without one.
 */
export async function backupEnvDb(env: DbEnv): Promise<string | null> {
  const path = envDbPath(env);
  const client = await openDb(env);
  const probe = await client.execute(
    `SELECT ${Object.keys(RESET_TABLES)
      .map((table) => `EXISTS (SELECT 1 FROM ${table})`)
      .join(" OR ")} AS has_rows`,
  );
  if (Number(probe.rows[0]?.has_rows ?? 0) === 0) return null;

  const dir = dirname(path);
  // A crashed backup's `.tmp`, whatever its stamp: nothing else deletes the
  // leftovers of the offline file, which is never swept.
  for (const leftover of listBackups(path, { partial: true })) {
    if (leftover.endsWith(".tmp")) {
      rmSync(join(dir, leftover), { force: true, recursive: true });
    }
  }

  // nowIso() with the separators dropped: 2026-10-29T02:15:00.123Z becomes
  // 20261029T021500.123Z, the shape BACKUP_STAMP matches. A name already
  // taken gets the next free `-<n>` instead of replacing that copy.
  const stem = `${basename(path)}.${nowIso().replace(/[-:]/g, "")}`;
  let name = `${stem}.bak`;
  for (let copy = 1; existsSync(join(dir, name)); copy++) {
    name = `${stem}-${copy}.bak`;
  }
  const target = join(dir, name);
  const partial = `${target}.tmp`;
  // `recursive` so the cleanup cannot throw over the cause: the `.tmp` name
  // is this function's own, and whatever stands there is a leftover.
  const cleanUp = { force: true, recursive: true };
  try {
    await client.execute({ sql: `VACUUM INTO ?`, args: [partial] });
    renameSync(partial, target);
  } catch (err) {
    rmSync(partial, cleanUp);
    throw new Error(
      `the backup of ${basename(path)} could not be written, so nothing ` +
        `was deleted (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }

  const backups = listBackups(path);
  for (const old of backups.slice(0, -RESET_BACKUPS_KEPT)) {
    rmSync(join(dirname(path), old), { force: true });
  }
  return name;
}

/**
 * Why the sandbox half of the sweep did not run, or null when it did.
 *
 * A discriminant rather than a boolean because the two refusals have
 * different fixes and the developer has to be told which one they are in:
 * `unreadable-list` is a state.json to repair, `unattributed-files` is a set
 * of files to move or delete by hand.
 */
export type UnsweptSandboxDbs = "unreadable-list" | "unattributed-files";

/**
 * Said out loud when the sweep below skips its sandbox half. A reset that
 * deletes nothing has to explain itself, or the developer reads "no files
 * were removed" as "there was nothing to remove". One sentence per refusal:
 * a shared paraphrase would send half the readers to fix a file that is fine.
 */
export const UNSWEPT_SANDBOX_DBS_MESSAGE: Record<UnsweptSandboxDbs, string> = {
  "unreadable-list":
    "[paypal-emulator] Reset left every sandbox database in place: state.json does not say which profiles exist, so PayPal Emulator cannot tell which files are orphaned. Fix or move that file, then reset again.",
  "unattributed-files":
    "[paypal-emulator] Reset left every sandbox database in place: state.json stores no sandbox profiles, yet the data directory holds sandbox database files. PayPal Emulator cannot tell whose they are, so it deleted none of them. Add the profile they belong to, or remove the files by hand.",
};

/**
 * The database files nothing can reach any more, without deleting them.
 *
 * Two kinds: a pre-removal `live.db`, and a `sandbox.<id>.db` whose profile
 * has been deleted. The second is the per-profile layout's own version of the
 * first — deleting a profile keeps its file by default, so a data dir
 * accumulates sandbox data that no page reads and no reset emptied.
 *
 * `unswept` is set when the stored profile list cannot be trusted to say
 * which profiles exist, in which case the sandbox half is not attempted at
 * all. The Settings confirm strip reads both halves so it can NAME what the
 * button will remove instead of promising that other environments are
 * untouched.
 */
export function listOrphanedEnvDbs(): {
  files: string[];
  unswept: UnsweptSandboxDbs | null;
} {
  const sandboxFiles = listSandboxDbFiles();
  // The two states in which "this file's profile is absent" cannot be read as
  // "this file is orphaned". The second is the subtler: an EMPTY list only
  // means "no profiles exist" if nothing was lost on the way to it, and a
  // state.json with zero profiles sitting beside `sandbox.*.db` files is
  // itself the evidence that something was. A state.json moved aside as
  // unreadable is REPLACED by the next writer — `setDataSource` (the
  // wizard's "Start offline instead") or any `setConfig` write — and from
  // that moment the list parses cleanly, the file exists, and the profiles
  // are sitting in a `state.json.corrupt-*` nobody has looked at yet — so the
  // reset would delete every one of their database files.
  //
  // What the rule costs: deleting every profile while keeping its data and
  // then resetting no longer sweeps those files. The log sentence says to
  // remove them by hand, which is a cheap price for rows that arrive only by
  // webhook and that PayPal cannot hand back.
  const unswept: UnsweptSandboxDbs | null = !profileListAuthoritative()
    ? "unreadable-list"
    : sandboxFiles.length > 0 && readCredentialProfiles().length === 0
      ? "unattributed-files"
      : null;
  const files = ORPHANED_DB_FILES.filter((name) =>
    existsSync(join(dataDir(), name)),
  );
  if (!unswept) {
    const stored = new Set(readCredentialProfiles().map((p) => p.id));
    for (const name of sandboxFiles) {
      const id = SANDBOX_DB_FILE.exec(name)?.[1];
      if (id !== undefined && !stored.has(id)) files.push(name);
    }
  }
  return { files, unswept };
}

/**
 * Delete the database files nothing can reach any more, and name the ones
 * that were there. Called by the factory reset (resetAllPayPalEmulatorData in
 * lib/sync-store.ts), whose promise to the developer is "delete everything" —
 * these are the files that promise could not otherwise keep.
 *
 * The sandbox half runs ONLY while the stored profile list is authoritative
 * AND says something PayPal Emulator can act on (`unswept` above), and that gate is
 * the whole reason this function is worth reading twice. It used to derive
 * "orphaned" from `readCredentialProfiles()`, the read-only parser that
 * answers "no profiles" for a hand-broken `credential_profiles`, for a
 * state.json moved aside as unreadable, and for a data dir that has no
 * state.json at all. Every listed sandbox file then failed the
 * `stored.has(id)` test, so ONE stray character in that value turned "Reset
 * all data" into "delete every sandbox account's subscribers" — rows that
 * arrive only by webhook and that no PayPal API can hand back. In that state
 * the mode also resolves to offline, so the confirm strip was promising the
 * other environments were untouched as it happened. A list PayPal Emulator cannot
 * read, or cannot attribute, means it does not know what is orphaned, and the
 * only safe answer to that is to sweep nothing but `live.db` — which needs no
 * list, because no profile can ever claim it.
 *
 * The `-wal` / `-shm` sidecars go with each: every file is opened with
 * journal_mode=WAL, so a delete that took only the database would leave its
 * write-ahead log and shared-memory index behind, still holding rows. The
 * cached client is closed before the unlink for the reason spelled out in
 * `deleteProfileDb` — an open handle survives the unlink and writes the
 * sidecars back.
 */
export async function removeOrphanedEnvDbs(): Promise<string[]> {
  const { files, unswept } = listOrphanedEnvDbs();
  if (unswept) console.warn(UNSWEPT_SANDBOX_DBS_MESSAGE[unswept]);

  const removed: string[] = [];
  for (const name of files) {
    const path = join(dataDir(), name);
    await closeEnvDb(path);
    removeDbFiles(path);
    removed.push(name);
  }
  return removed;
}

// ─── Connection cache ──────────────────────────────────────────────────────
//
// One OPEN PROMISE per DATABASE FILE, cached on globalThis. The promise — not
// a separate "schema ready" flag — is the readiness signal, which is what
// makes the bootstrap safe: a first boot fires many getDb() calls
// concurrently (the layout, the page it wraps, a route handler), and every
// one of them awaits the SAME open, so the schema work inside it runs exactly
// once. A resolved promise is also what survives a Next.js hot reload in dev,
// so an edit doesn't re-run the migrations on every save.
//
// Caching the promise rather than the client is load-bearing for the payments
// rebuild especially: migratePaymentsTable reads PRAGMA table_info and then
// awaits, so two callers racing it would both snapshot the pre-rebuild shape
// and the second would rebuild from a table the first had already dropped.
//
// Keyed by the file's ABSOLUTE PATH, never by a DbEnv value: DbEnv is an
// object for a sandbox, so a Map keyed by it would miss on every
// `{ sandbox: "a" }` built freshly per request and open the same file again
// and again. Keying by what is opened also makes the collision impossible in
// the other direction — two profiles can never share a handle, and therefore
// never a dataset.
//
// The path, not the basename it used to be, because the data dir is resolved
// per call now (see the top of this file) and this Map outlives a change of
// it: it is cached on globalThis, which a Next.js hot reload and a Vitest
// worker running one file after another both keep. Under a basename key,
// `offline.db` opened against one data dir was handed straight back to a
// caller asking for a DIFFERENT one — the frozen-path bug of #285 with the
// freeze moved into the cache.

declare global {
  var __paypalEmulatorDbs: Map<string, Promise<Client>> | undefined;
}

const clients: Map<string, Promise<Client>> = globalThis.__paypalEmulatorDbs ??
new Map();
if (process.env.NODE_ENV !== "production") {
  globalThis.__paypalEmulatorDbs = clients;
}

// ─── Explicit-environment override ─────────────────────────────────────────
//
// AsyncLocalStorage lets a request pin the target environment for the duration
// of a callback without threading it through every store function. getDb()
// prefers the pinned value over the on-screen mode.

const envOverride = new AsyncLocalStorage<DbEnv>();

/** Run fn with every getDb() inside it targeting `env`, regardless of mode. */
export function withDbEnv<T>(env: DbEnv, fn: () => T): T {
  return envOverride.run(env, fn);
}

/**
 * The environment `getDb()` opens right now: an active `withDbEnv` override,
 * else the mode. Exported for the callers that have to name the file as
 * well as query it, such as the reset backing it up first.
 */
export function currentDbEnv(): DbEnv {
  return envOverride.getStore() ?? resolveDbEnv();
}

// ─── Client factory ────────────────────────────────────────────────────────

function openDb(env: DbEnv): Promise<Client> {
  // Resolved ONCE, here, and passed down: a path read again on the other side
  // of an await could cache a client under the OLD dir's key with the NEW
  // dir's file open if PAYPAL_EMULATOR_DATA_DIR moved in between, and every
  // later request for the old file would be answered with the new one. Only a
  // test can move the dir mid-await, and a test is exactly who found #285.
  const path = envDbPath(env);
  let opening = clients.get(path);
  if (!opening) {
    opening = bootstrapDb(path);
    clients.set(path, opening);
    // A failed open must not be cached: every later caller would inherit the
    // rejection forever, turning one transient error into a dead process.
    // Only drop it if it is still the current attempt.
    opening.catch(() => {
      if (clients.get(path) === opening) clients.delete(path);
    });
  }
  return opening;
}

/** How long a connection waits for a held lock before failing, in ms. */
const BUSY_TIMEOUT_MS = 5000;

/** Where journal_size_limit trims a log once a checkpoint resets it: 1 MiB. */
const WAL_SIZE_LIMIT_BYTES = 1024 * 1024;

/**
 * Open one environment's file and bring it fully up to date — connection
 * pragmas first, then the schema and its migrations, then the write-ahead log
 * folded into the file. Called once per environment per process; openDb()
 * above is the gate that guarantees it.
 *
 * Takes the absolute file rather than the DbEnv so the file it opens is by
 * construction the one the cache key names (see openDb).
 */
async function bootstrapDb(path: string): Promise<Client> {
  mkdirSync(dirname(path), { recursive: true });
  const client = createClient({
    url: `file:${path}`,
    concurrency: 1,
    timeout: BUSY_TIMEOUT_MS,
  });

  // @libsql/client 0.18 pools local file connections by default. Pin this
  // client to one connection because busy_timeout and synchronous are
  // connection-scoped; otherwise bootstrap configures only the first pool
  // member. timeout also gives every connection the same lock wait if the
  // pool is widened later.
  //
  // Connection pragmas, set before the first query touches the file:
  //   journal_mode=WAL — readers don't block the writer and vice versa. PayPal Emulator
  //     renders several server components against one file at once while the
  //     webhook route writes to it; on the default rollback journal those
  //     collide as SQLITE_BUSY. WAL is persistent (a property of the file), so
  //     this is a no-op after the first open.
  //   busy_timeout=5000 — wait for a held write lock instead of failing the
  //     request instantly. WAL still serialises writers, and a sync batch plus
  //     a concurrent delivery genuinely overlap.
  //   synchronous=NORMAL — the standard companion to WAL: a crash can lose the
  //     tail of the log, which for a local development mirror of PayPal data
  //     is a fair trade for not fsyncing on every commit.
  //   journal_size_limit=1 MiB — once a checkpoint resets the log, trim the
  //     `-wal` file to this instead of keeping its high-water size (about
  //     4 MB at the default 1000-page auto-checkpoint).
  // Run as individual statements, never in a batch: libSQL wraps a batch in a
  // transaction and journal_mode cannot change inside one.
  await client.execute(`PRAGMA journal_mode = WAL`);
  await client.execute(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  await client.execute(`PRAGMA synchronous = NORMAL`);
  await client.execute(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);

  await ensureSchema(client);
  await foldWalOnOpen(client, path);
  liveDbs().set(client, path);
  return client;
}

// ─── Write-ahead log ───────────────────────────────────────────────────────
//
// WAL mode keeps every commit in `<file>-wal` until a checkpoint copies it
// into the database file. SQLite checkpoints on its own only at 1000 pages
// and when the LAST connection to a file closes, and PayPal Emulator closed a
// connection only before deleting its file. A dev server stopped with Ctrl-C
// therefore left a profile's rows in the sidecar beside a 4 KB `.db`, and a
// copy or backup of the `.db` alone was an empty database (#868). The log is
// folded back in at two points: every open, and the server's shutdown.
//
// Not by closing the clients at exit, which looks like the obvious fix and
// does nothing: the statements @libsql/client prepares keep the native
// connection alive after `close()` until they are garbage collected, so the
// close-time checkpoint never runs in a process that is exiting. Measured on
// @libsql/client 0.18: the `-wal` is still there after `close()`, and gone
// only after a forced `gc()`.

declare global {
  var __paypalEmulatorLiveDbs: Map<Client, string> | undefined;
}

/**
 * Every client this process opened and has not closed, with its file.
 *
 * On globalThis in every mode, not only in dev like the open cache: the
 * shutdown hook is registered from instrumentation.ts, and nothing promises
 * that bundle and the routes share one instance of this module. A map in
 * module scope would checkpoint only the clients of the copy that registered it.
 */
function liveDbs(): Map<Client, string> {
  return (globalThis.__paypalEmulatorLiveDbs ??= new Map());
}

/**
 * Copy the log into the database file, and say so when it did not all go.
 * Maintenance, not a failure: a checkpoint that cannot finish leaves every
 * row readable through the sidecar, so it warns and never throws. Throwing
 * at open would turn "the rows are still in the sidecar" into "PayPal Emulator cannot
 * open the database", because openDb drops a failed open and the next
 * caller fails the same way.
 */
async function checkpointWal(
  client: Client,
  path: string,
  mode: "PASSIVE" | "TRUNCATE",
): Promise<void> {
  let reason: string;
  try {
    const result = await client.execute(`PRAGMA wal_checkpoint(${mode})`);
    const row = result.rows[0];
    if (!row) return;
    // busy is 1 when a blocking mode (TRUNCATE) was held back. PASSIVE never
    // reports busy: a reader on an older snapshot shows up only as fewer
    // frames checkpointed than the log holds.
    if (Number(row.busy) === 0 && Number(row.checkpointed) >= Number(row.log))
      return;
    reason =
      `another connection is using it (${String(row.log)} frames in the ` +
      `log, ${String(row.checkpointed)} copied)`;
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  console.warn(
    `[paypal-emulator] Could not fold the write-ahead log of ${path} into the ` +
      `database file: ${reason}. No rows are lost: they stay readable in ` +
      `${path}-wal, and the next start tries again.`,
  );
}

/**
 * The open half: whatever an earlier process left in the log goes into the
 * file before the first query, and on a new file the schema goes with it.
 *
 * TRUNCATE, so the sidecar ends at 0 bytes rather than at its high-water
 * size. TRUNCATE waits for readers through the busy handler, and this open
 * IS a request (the first one to want this file), so the wait is switched
 * off around it: a reader in another process costs one warning, not five
 * seconds of a page load. Put back in a `finally`, so the connection never
 * serves a request with no lock wait.
 */
async function foldWalOnOpen(client: Client, path: string): Promise<void> {
  await client.execute(`PRAGMA busy_timeout = 0`);
  try {
    await checkpointWal(client, path, "TRUNCATE");
  } finally {
    await client.execute(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

/** What registerDbShutdown listens on: `process`, in the server. */
export type ShutdownEvents = Pick<
  NodeJS.EventEmitter,
  "once" | "listenerCount"
>;

/**
 * The shutdown half, registered once from instrumentation.ts: on SIGINT or
 * SIGTERM, a PASSIVE checkpoint of every open file.
 *
 * PASSIVE never waits on the busy handler, and the clients stay open,
 * because `next start` drains in-flight requests after the signal and those
 * still need them. It runs at the signal, not at exit, for two reasons: an
 * exit listener cannot await a query, and `next dev` gives its server process
 * 100 ms to exit before a SIGKILL (CHILD_EXIT_TIMEOUT_MS in
 * node_modules/next/dist/cli/next-dev.js). The checkpoint is done within the
 * signal's own tick, because the pool hands a free connection over through an
 * already resolved promise, while Next.js's cleanup waits on the server
 * closing first. A write from a request still draining after that lands in
 * the log, and the next open folds it in.
 *
 * Only for a signal something else already handles. A listener of ours
 * replaces Node's default of exiting, so where Next.js does not own the
 * signal (NEXT_MANUAL_SIG_HANDLE) Ctrl-C would otherwise stop ending the
 * process.
 */
export function registerDbShutdown(events: ShutdownEvents): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    if (events.listenerCount(signal) > 0)
      events.once(signal, () => void checkpointLiveDbs());
  }
}

async function checkpointLiveDbs(): Promise<void> {
  await Promise.all(
    [...liveDbs()].map(([client, path]) =>
      checkpointWal(client, path, "PASSIVE"),
    ),
  );
}

/**
 * The client for the current environment (mode, or an active withDbEnv
 * override), schema ensured. This is what almost every store function wants —
 * call it in place of the old `db` singleton + `await ensureSchema()`.
 */
export async function getDb(): Promise<Client> {
  return openDb(currentDbEnv());
}

/** The client for an EXPLICIT environment — for routing by what data IS. */
export async function getDbForEnv(env: DbEnv): Promise<Client> {
  return openDb(env);
}

// ─── Schema ──────────────────────────────────────────────────────────────────

/**
 * The `paypal_emulator_config` key holding the instant the developer last looked at
 * the Activity feed. Lives here, with the schema that creates the row, and
 * is read and written through lib/activity-store.ts.
 */
export const ACTIVITY_SEEN_KEY = "activity_seen_at";

/**
 * Set in the offline file while the developer has asked for an EMPTY offline
 * store (`seed=none` on the reset, #1258). `ensureOfflineSeed()` otherwise
 * refills an empty offline store on the next emulator request, dashboard
 * render or boot, so the choice has to be stored to stick. It is a row of
 * `paypal_emulator_config`, which the reset does not empty, and
 * `seedOfflineData()` deletes it, so "Reload samples" and a plain reset both
 * bring the samples back.
 */
export const OFFLINE_SEED_DECLINED_KEY = "offline_seed_declined";

/**
 * The same, for the API Requests page. Read and written through
 * lib/api-log-store.ts, which owns the `api_logs` table the count is over.
 *
 * A second key rather than a second meaning for the first one: the two feeds
 * are looked at independently, and sharing a mark would mean opening Activity
 * silently swallowed every request recorded since the last visit to the
 * Requests page.
 */
export const REQUESTS_SEEN_KEY = "requests_seen_at";

/**
 * When the developer's handler last fetched the webhook signing certificate
 * over HTTP (`GET /v1/notifications/certs/{id}`, #1268): the evidence that
 * it verifies deliveries itself, by PayPal's self-verification method.
 * Written by handleGetWebhookCert and read through lib/webhook-store.ts.
 * Per database like the watermarks above, and unlike them deleted by the
 * reset, because it is a fact about the data the reset deletes.
 */
export const WEBHOOK_CERT_FETCHED_KEY = "webhook_cert_fetched_at";

/**
 * How far the resource-link recovery pass has read.
 *
 * Not a user-visible watermark like the two above: it exists so the pass that
 * recovers links for rows this build did not write stays bounded when a
 * directory is merely opened again. It holds the `created_at` of the newest
 * row that pass has looked at, so an older build writing rows afterwards
 * leaves them on the other side of it (see backfillApiLogResources).
 */
const API_LOG_LINKS_KEY = "api_log_links_read_to";

/**
 * The `synced_transactions` column list, in one place.
 *
 * Two statements create this table — the CREATE TABLE below and the rebuild
 * in migratePaymentsTable — and they must agree exactly: the rebuild is a
 * create-copy-drop-rename, so any column present only in the CREATE TABLE is
 * silently DROPPED the next time an older file is upgraded. Sharing the text
 * makes that class of bug impossible rather than merely unlikely.
 */
const SYNCED_TRANSACTIONS_COLUMNS = `
        row_key                  TEXT PRIMARY KEY,
        transaction_id           TEXT,
        kind                     TEXT NOT NULL DEFAULT 'transaction',
        event_code               TEXT,
        status                   TEXT NOT NULL,
        amount                   REAL NOT NULL,
        currency                 TEXT NOT NULL,
        fee                      REAL,
        paypal_reference_id      TEXT,
        paypal_reference_id_type TEXT,
        refunded_amount          REAL NOT NULL DEFAULT 0,
        customer                 TEXT NOT NULL DEFAULT '',
        customer_name            TEXT NOT NULL DEFAULT '',
        created_at               TEXT NOT NULL,
        updated_at               TEXT,
        intent                   TEXT,
        raw                      TEXT NOT NULL DEFAULT '{}',
        -- WHERE this row came from, which is not the same question as
        -- kind (WHICH PayPal object it is). See PaymentSource in
        -- types/index.ts. 'reporting' is the default because every row
        -- written before this column existed came from a sync or a seed,
        -- and treating those as the ledger keeps existing files behaving
        -- exactly as they did.
        source                   TEXT NOT NULL DEFAULT 'reporting',
        -- When PAYPAL EMULATOR first stored this row, as opposed to when PayPal says
        -- the transaction began. created_at is PayPal's clock (a reporting
        -- row's transaction_initiation_date), so a sync of a month of
        -- history writes 300 rows all dated in the past, and the sample
        -- re-base moves it forward wholesale (lib/sample-freshness.ts).
        -- Neither answers the question the Activity badge asks, which is
        -- "what has arrived since I last looked". NULL only on a row
        -- migrated in from before this column existed, where reads fall
        -- back to created_at.
        first_seen_at            TEXT`;

/**
 * Creates tables and indexes on a client. Called once per environment file the
 * first time it's opened.
 */
export async function ensureSchema(db: Client): Promise<void> {
  await db.batch(
    [
      // Received webhook events + forward attempt log
      `CREATE TABLE IF NOT EXISTS webhook_events (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        received_at  TEXT NOT NULL,
        headers      TEXT NOT NULL DEFAULT '{}',
        raw_body     TEXT NOT NULL DEFAULT '',
        forwarded    INTEGER NOT NULL DEFAULT 0,
        attempts     TEXT NOT NULL DEFAULT '[]',
        verification TEXT NOT NULL DEFAULT 'unverified',
        -- Why the forward policy refused to relay this delivery (NULL = it
        -- was allowed). Independent of the forwarded flag: a refused
        -- delivery is still received and inspectable (lib/webhook-policy.ts).
        forward_block_reason TEXT,
        -- 'tunnel' | 'local'. NULL means the row predates origin tracking,
        -- which the policy reads as the strict 'unknown' origin: the retry
        -- decision is recomputed from verification + origin, never from a
        -- stored verdict alone.
        delivery_origin TEXT,
        -- Whether PayPal Emulator applied this event to its own tables: 1 applied,
        -- 0 not applied, NULL unknown (the row predates this column, and the
        -- code that wrote it swallowed processing errors: success cannot be
        -- proven retroactively, so it is never claimed).
        processed_state INTEGER,
        -- Why a row reads "not applied" (lib/webhook-policy.ts,
        -- ProcessedReason), NULL when nobody said: an applied row, a row
        -- PayPal Emulator never tried to apply, or one written before #876. Never
        -- backfilled, and never the error text itself.
        processed_reason TEXT,
        -- The webhook endpoint id PayPal delivered to, kept so a delivery
        -- awaiting verification can be re-checked against the SAME endpoint.
        -- PayPal's signature covers the webhook id, so re-verifying against a
        -- newer tunnel's id would answer FAILURE for a delivery that is fine.
        verification_webhook_id TEXT,
        -- The stored profile whose PayPal app owns that endpoint, so a
        -- re-verify asks PayPal with the owner's token rather than the
        -- active profile's (#837). NULL when no owner was recorded: the
        -- seeded PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID, a local delivery, or a row
        -- written before this column existed.
        verification_profile_id TEXT,
        -- PayPal's own event id, read out of the body at insert time. This is
        -- the identifier PayPal documents for deduplication and the only one
        -- stable across delivery attempts (the id above is the per-attempt
        -- PayPal-Transmission-Id). NULL when the body carries no id: a
        -- malformed delivery, or a legacy row written before this column
        -- existed. SQLite treats NULLs as DISTINCT in a UNIQUE index, so
        -- such rows never dedupe against each other, which is exactly right:
        -- an unidentifiable delivery must not silence the next one.
        payload_event_id TEXT,
        -- The cross-referencing ids, read out of the body ONCE at insert
        -- time (lib/event-mapping.ts, extractEventRefs). Every list, feed,
        -- stat and timeline read matches on these, so storing them is what
        -- lets those reads skip raw_body entirely instead of JSON.parse-ing
        -- every body on every render. NULL when the body carries no such
        -- field, or is not JSON at all.
        --   resource_id/_type:      resource.id / resource_type
        --   related_order_id:       resource.supplementary_data
        --                              .related_ids.order_id, the only way a
        --                              capture event ties back to its order
        --   related_subscription_id: resource.billing_agreement_id, the same
        --                              for a subscription payment
        resource_id TEXT,
        resource_type TEXT,
        related_order_id TEXT,
        related_subscription_id TEXT,
        -- When PayPal Emulator first stored this delivery. received_at is the instant
        -- the delivery claims, which the sample re-base rewrites for the
        -- whole seeded set; this column is written once, at insert, and the
        -- upsert's SET list excludes it. NULL only on a row migrated in from
        -- before it existed, where reads fall back to received_at.
        first_seen_at TEXT,
        -- The Test Lab fault case this delivery was deliberately made to
        -- exercise (FaultCase in lib/webhook-policy.ts, #359). NULL for every
        -- ordinary delivery, which is every row stored before it existed.
        fault_case TEXT,
        -- What the developer's handler answered on each forward attempt
        -- (ForwardAttemptResponse, #1220), as a JSON object keyed by the
        -- attempt's index in attempts ("0", "1", ...). Its own column, not
        -- a field of each attempt, so the list, feed and stat reads, which
        -- all read attempts, never load a handler's body. An attempt with no
        -- key (a transport error, or one recorded before this column) has
        -- no answer to show.
        attempt_responses TEXT NOT NULL DEFAULT '{}',
        -- What the developer's HANDLER did about this delivery's signature
        -- (HandlerVerificationState in lib/webhook-policy.ts, #1268):
        -- 'verified' or 'failed' from its verify-webhook-signature call,
        -- 'self-verified' from a certificate fetch while the delivery was
        -- in flight. NULL when nothing was seen. Never written by the
        -- insert paths, so a re-upsert leaves it alone. _at is when PayPal
        -- Emulator saw it; _reason is the VerificationFailureReason of a
        -- 'failed' the emulator could explain, NULL otherwise.
        handler_verification TEXT,
        handler_verification_at TEXT,
        handler_verification_reason TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_we_received_at ON webhook_events (received_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_we_type        ON webhook_events (type)`,

      // Sync metadata — one row per data type, tracks last sync time + count
      `CREATE TABLE IF NOT EXISTS sync_meta (
        data_type    TEXT PRIMARY KEY,
        last_synced  TEXT,
        record_count INTEGER NOT NULL DEFAULT 0
      )`,

      // Payment rows shown on the Payments page. Holds BOTH models, told
      // apart by `kind` (see types/index.ts):
      //   'transaction' — a Transaction Search reporting row. `intent` is
      //                   NULL: the reporting API reports no intent, and
      //                   storing a made-up one would be fabricated data.
      //                   Its tie to an order is paypal_reference_id +
      //                   paypal_reference_id_type ('ODR' = an order).
      //   'order'       — an Orders v2 resource created by the emulator,
      //                   whose `intent` is genuine and NOT NULL in practice.
      //
      // IDENTITY: the primary key is `row_key`, PAYPAL EMULATOR's key for one row —
      // NOT PayPal's transaction_id. PayPal states outright that a
      // transaction ID "is not unique in the reporting system" and that a
      // response can list two rows with the same one, each carrying its own
      // transaction_event_code; while transaction_id WAS the primary key,
      // any two rows sharing one silently replaced each other. `row_key` is
      // derived from the reporting fields PayPal documents as fixed —
      // transaction_id, transaction_event_code, transaction_initiation_date
      // and the reference pair (lib/payment-key.ts). The mutable ones, above
      // all transaction_updated_date, are excluded on purpose: a row whose
      // status advances must keep the key (and the URL) it already had.
      // An order's row_key is its Orders v2 id.
      //
      // `transaction_id` keeps PayPal's own id for search and display
      // (indexed); NULL on an order, which has none.
      // customer = payer email (identity/join key); customer_name = display name.
      // Table name kept for continuity with existing databases.
      `CREATE TABLE IF NOT EXISTS synced_transactions (${SYNCED_TRANSACTIONS_COLUMNS}
      )`,
      `CREATE INDEX IF NOT EXISTS idx_st_created_at ON synced_transactions (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_st_customer   ON synced_transactions (customer)`,

      // Synced billing plans (used by Subscriptions page)
      `CREATE TABLE IF NOT EXISTS synced_plans (
        id             TEXT PRIMARY KEY,
        product_id     TEXT,
        name           TEXT NOT NULL,
        description    TEXT NOT NULL DEFAULT '',
        price          REAL NOT NULL,
        currency       TEXT NOT NULL,
        -- 0 when the plan states no fixed price (a tiered or volume plan):
        -- price and currency above then hold 0 and '' and mean nothing. A
        -- flag rather than NULLs because SQLite cannot drop the NOT NULL on
        -- the two columns above with ALTER (issue #890).
        price_known    INTEGER NOT NULL DEFAULT 1,
        interval_unit  TEXT NOT NULL DEFAULT 'MONTH',
        interval_count INTEGER NOT NULL DEFAULT 1,
        subscribers    INTEGER NOT NULL DEFAULT 0,
        status         TEXT NOT NULL DEFAULT 'ACTIVE',
        trial_price    REAL,
        trial_days     INTEGER,
        created_at     TEXT NOT NULL,
        -- The billing_cycles[] a plan create declared, as JSON. NULL for a
        -- synced or seeded plan, which declared none: that row still reads
        -- through buildBillingCycles (issue #370).
        billing_cycles TEXT,
        raw            TEXT NOT NULL DEFAULT '{}'
      )`,

      // Catalog products — parents of billing plans. Populated by
      // catalog-as-code apply (and the emulator's create-product endpoint).
      `CREATE TABLE IF NOT EXISTS synced_products (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        type        TEXT NOT NULL DEFAULT 'SERVICE',
        category    TEXT NOT NULL DEFAULT 'SOFTWARE',
        created_at  TEXT NOT NULL,
        raw         TEXT NOT NULL DEFAULT '{}'
      )`,

      // Synced registered PayPal webhook endpoints
      `CREATE TABLE IF NOT EXISTS synced_webhook_endpoints (
        id         TEXT PRIMARY KEY,
        url        TEXT NOT NULL,
        events     TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        raw        TEXT NOT NULL DEFAULT '{}'
      )`,

      // Subscribers — populated in real time from BILLING.SUBSCRIPTION.* webhook events.
      // PayPal has no list-all-subscribers endpoint; this table is the only source of truth.
      `CREATE TABLE IF NOT EXISTS subscribers (
        id                TEXT PRIMARY KEY,
        plan_id           TEXT NOT NULL DEFAULT '',
        plan_name         TEXT NOT NULL DEFAULT '',
        email             TEXT NOT NULL DEFAULT '',
        status            TEXT NOT NULL DEFAULT 'ACTIVE',
        -- NEXT_BILLING_UNSET (lib/subscription-status.ts), not a dash, so a
        -- fresh database cannot mint the sentinel the producers retired.
        -- Dormant in practice on both counts, and worth saying so rather than
        -- overstating it: subscriberUpsert always lists this column, so the
        -- default never fires there, and CREATE TABLE IF NOT EXISTS does not
        -- alter an existing table, so a database created before #337 keeps
        -- the em dash DEFAULT until the table is rebuilt. Neither matters, because
        -- nextBillingLabel treats any unparseable value as absence and the
        -- legacy em dash value is covered by its own boundary test.
        next_billing_date TEXT NOT NULL DEFAULT '',
        amount            REAL NOT NULL DEFAULT 0,
        currency          TEXT NOT NULL DEFAULT 'USD',
        -- 0 when nothing PayPal sent states this subscription's price (no
        -- last payment, and no plan price PayPal Emulator could read): amount and
        -- currency above then hold 0 and '' and mean nothing. A flag rather
        -- than NULLs because SQLite cannot drop the NOT NULL on the two
        -- columns above with ALTER (issue #881).
        price_known       INTEGER NOT NULL DEFAULT 1,
        trial_ends_at     TEXT,
        -- The reason PayPal requires on suspend and cancel, kept because it
        -- is the only record of WHY a subscription is in its current status
        -- (PayPal reports it back as the subscription's status_change_note).
        status_reason     TEXT,
        -- billing_info.outstanding_balance: what a failed cycle left unpaid,
        -- and what POST /v1/billing/subscriptions/{id}/capture charges.
        outstanding_balance REAL NOT NULL DEFAULT 0,
        -- The subscription-level values a PATCH overrode (quantity,
        -- shipping_amount, custom_id, subscriber.shipping_address) as JSON.
        -- One column rather than four: PayPal's own framing is "override plan
        -- level default attributes", the set is sparse, and nothing queries
        -- across them.
        overrides         TEXT NOT NULL DEFAULT '{}',
        created_at        TEXT NOT NULL,
        raw               TEXT NOT NULL DEFAULT '{}',
        -- When PayPal Emulator first stored this subscriber. created_at comes off the
        -- webhook resource (PayPal's clock again) and a status change
        -- re-upserts the row, so neither is "when this arrived". The
        -- upsert's SET list excludes this column, so it survives every later
        -- update. NULL only on a row migrated in from before it existed.
        first_seen_at     TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sub_plan_id    ON subscribers (plan_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sub_created_at ON subscribers (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_sub_email      ON subscribers (email)`,

      // Disputes — offline-simulated Customer Disputes v1 records
      `CREATE TABLE IF NOT EXISTS disputes (
        id               TEXT PRIMARY KEY,
        transaction_id   TEXT NOT NULL,
        order_id         TEXT NOT NULL,
        reason           TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'WAITING_FOR_SELLER_RESPONSE',
        life_cycle_stage TEXT NOT NULL DEFAULT 'INQUIRY',
        outcome          TEXT,
        amount           REAL NOT NULL DEFAULT 0,
        currency         TEXT NOT NULL DEFAULT 'USD',
        customer         TEXT NOT NULL DEFAULT '',
        -- What a resolution refunded (dispute_outcome.amount_refunded).
        -- NULL until the dispute resolves, and on a seller-favor outcome,
        -- where no money moves.
        refunded_amount  REAL,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_disp_updated_at ON disputes (updated_at DESC)`,

      // Invoices — offline-emulated Invoicing v2 records. `items` and
      // `payments` are JSON arrays rather than child tables: nothing queries
      // inside them (the list pages read the invoice's own columns, and the
      // detail page reads one row), so a join table would buy nothing and
      // cost the ordering guarantee PayPal's arrays carry.
      `CREATE TABLE IF NOT EXISTS invoices (
        id             TEXT PRIMARY KEY,
        number         TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'DRAFT',
        currency       TEXT NOT NULL DEFAULT 'USD',
        recipient      TEXT NOT NULL DEFAULT '',
        recipient_name TEXT,
        items          TEXT NOT NULL DEFAULT '[]',
        amount         REAL NOT NULL DEFAULT 0,
        paid_amount    REAL NOT NULL DEFAULT 0,
        payments       TEXT NOT NULL DEFAULT '[]',
        note           TEXT,
        invoice_date   TEXT NOT NULL,
        due_date       TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_inv_created_at ON invoices (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_inv_recipient  ON invoices (recipient)`,

      // Payout batches — offline-emulated Payouts v1 batch headers.
      `CREATE TABLE IF NOT EXISTS payout_batches (
        id              TEXT PRIMARY KEY,
        status          TEXT NOT NULL DEFAULT 'PENDING',
        sender_batch_id TEXT NOT NULL,
        email_subject   TEXT,
        amount          REAL NOT NULL DEFAULT 0,
        currency        TEXT NOT NULL DEFAULT 'USD',
        fees            REAL NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        completed_at    TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_pob_created_at ON payout_batches (created_at DESC)`,

      // Payout items — a table of their own, not a JSON column on the batch:
      // PayPal addresses one item directly (GET /v1/payments/payouts-item/{id}
      // and its cancel), so an item has to be findable without its batch.
      `CREATE TABLE IF NOT EXISTS payout_items (
        id             TEXT PRIMARY KEY,
        batch_id       TEXT NOT NULL,
        status         TEXT NOT NULL DEFAULT 'PENDING',
        amount         REAL NOT NULL DEFAULT 0,
        currency       TEXT NOT NULL DEFAULT 'USD',
        receiver       TEXT NOT NULL DEFAULT '',
        recipient_type TEXT NOT NULL DEFAULT 'EMAIL',
        sender_item_id TEXT NOT NULL DEFAULT '',
        note           TEXT,
        transaction_id TEXT,
        error_name     TEXT,
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_poi_batch_id ON payout_items (batch_id)`,

      // Recorded API requests — everything proxied through /api/paypal
      `CREATE TABLE IF NOT EXISTS api_logs (
        id               TEXT PRIMARY KEY,
        method           TEXT NOT NULL,
        path             TEXT NOT NULL,
        status           INTEGER NOT NULL,
        duration_ms      INTEGER NOT NULL,
        target           TEXT NOT NULL DEFAULT 'emulator',
        debug_id         TEXT,
        -- The PayPal-Request-Id the caller sent, when it sent one. Added by
        -- ALTER below as well, for a file created before it existed.
        request_id       TEXT,
        -- The PayPal Emulator-local recording session that was open when the proxy
        -- recorded this call, never sent to PayPal (#444). Added by ALTER
        -- below as well, for a file created before it existed.
        session_id       TEXT,
        -- The API Explorer test scenario the request was sent under, a
        -- PayPal Emulator-local id never sent to PayPal (#351). Added by ALTER below
        -- as well, for a file created before it existed.
        scenario_id      TEXT,
        -- Which sender inside PayPal Emulator made the call (x-paypal-emulator-origin,
        -- lib/proxy-headers.ts, #1052); NULL is the developer's app. Added
        -- by ALTER below as well, for a file created before it existed.
        origin           TEXT,
        -- What kind of client id the developer's app sent on a token
        -- exchange (classifyClientId, lib/setup-credentials.ts, #1192),
        -- never the id or the secret; NULL on every other row. Added by
        -- ALTER below as well, for a file created before it existed.
        credential_kind  TEXT,
        -- The caller's User-Agent, masked and cut at 256 characters
        -- (redactUserAgent, lib/redact.ts, #1243). Recorded, never
        -- forwarded. Added by ALTER below as well, for a file created
        -- before it existed.
        user_agent       TEXT,
        -- The named claims of the caller's PayPal-Auth-Assertion as JSON
        -- (readAuthAssertion, lib/redact.ts, #1243). The token itself is
        -- never stored, and the header is never forwarded. Added by ALTER
        -- below as well, for a file created before it existed.
        auth_assertion   TEXT,
        request_headers  TEXT NOT NULL DEFAULT '{}',
        -- The answer's headers the proxy records (RECORDED_RESPONSE_HEADERS,
        -- lib/proxy-headers.ts, #1220), as a JSON object. Nullable on
        -- purpose: NULL is "not recorded" (a row from before this column,
        -- or a writer that never saw the answer's headers), while '{}' is
        -- "recorded, none of the listed headers were sent". Added by ALTER
        -- below as well, for a file created before it existed.
        response_headers TEXT,
        request_body     TEXT NOT NULL DEFAULT '',
        response_body    TEXT NOT NULL DEFAULT '',
        created_at       TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_al_created_at ON api_logs (created_at DESC)`,
      // "Which call did PayPal give this debug_id to" — the Requests page's
      // debug id filter (#354), an equality on a value one call carries. The
      // only new index that filter set needed: see the note above
      // getApiLogPage in lib/api-log-store.ts for why method, target and
      // status have none. NULLs (a call PayPal gave no debug id) never match
      // `= ?`, so they cost the lookup nothing.
      `CREATE INDEX IF NOT EXISTS idx_al_debug_id ON api_logs (debug_id)`,

      // The explicit resource ids each recorded call names: what links a log
      // row to an order's, a subscription's or a reported transaction's
      // timeline, and back (issue #283 item 14).
      //
      // A table of its own rather than columns on api_logs, for the reason
      // payout_items is: one call names SEVERAL resources (an Orders capture
      // answers with the order and the capture it minted), and the lookup
      // runs the other way round — "which calls named this id" — which a
      // JSON column could only answer with a LIKE over every row.
      //
      // `created_at` is the log row's own, copied. That duplication IS the
      // index: with it, "the newest calls naming this id" is one range scan
      // of idx_alr_resource that the LIMIT stops early, instead of sorting
      // every matching log row. `source` is the evidence for the link, so a
      // reader can see whether the id was addressed or merely echoed.
      `CREATE TABLE IF NOT EXISTS api_log_resources (
        log_id        TEXT NOT NULL,
        resource_id   TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        source        TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        -- The order the ids were found in: the addressed resource first,
        -- then what the answer named. Stored because the alternative is
        -- ordering a display list BY an opaque id, and an id says nothing
        -- about order.
        position      INTEGER NOT NULL,
        -- One id per call, so a join back to api_logs can never return the
        -- same call twice: an id has one kind here, and which one is settled
        -- where it was read (lib/request-correlation.ts).
        PRIMARY KEY (log_id, resource_id)
      )`,
      // Id AND kind, because an id string is only unique within a kind: a
      // reporting row's transaction_id can equal an order id, and a timeline
      // asks for one of the two. The first version of this index covered
      // (resource_id, created_at DESC) and the lookups matched on the id
      // alone, which put one capture call on both timelines (found in
      // review). The DROP retires that index; it only ever existed on a
      // machine that ran this branch before the fix, and dropping a missing
      // index is a no-op.
      `DROP INDEX IF EXISTS idx_alr_resource`,
      `CREATE INDEX IF NOT EXISTS idx_alr_resource_kind
         ON api_log_resources (resource_id, resource_kind, created_at DESC)`,

      // One row per recorded journey (#444). `recording_id` is the id the
      // proxy stamps onto api_logs.session_id while this row's status is
      // 'recording', so a journey's evidence is found by asking for the
      // calls that session captured rather than by guessing at a window of
      // time. It is a column of its own rather than the primary key because
      // one session can yield SIBLING journeys: a second unrelated checkout
      // the developer chose to preserve rather than merge into the
      // recording gets a journey of its own, and both read the same
      // captured calls.
      //
      // `focus_order_id` is which order a journey is ABOUT when its session
      // saw more than one, and NULL until that question is asked: a
      // single-order recording never needs an answer.
      //
      // The four summary columns are Decision B (#444 review): a saved
      // journey is immutable, so its title, outcome and step counts are
      // stamped ONCE at save (saveRecording in lib/journey-store.ts) and the
      // list page reads them straight from this row rather than projecting
      // fifty journeys on every render. Nullable, and never backfilled: a
      // row saved before this build has them NULL and the list falls back to
      // building that one journey live (lib/journey-store.ts).
      `CREATE TABLE IF NOT EXISTS journeys (
        id              TEXT PRIMARY KEY,
        recording_id    TEXT NOT NULL,
        source          TEXT NOT NULL,
        mode            TEXT NOT NULL,
        status          TEXT NOT NULL,
        started_at      TEXT NOT NULL,
        ended_at        TEXT,
        saved_at        TEXT,
        focus_order_id  TEXT,
        title           TEXT,
        outcome         TEXT,
        completed_steps INTEGER,
        total_steps     INTEGER,
        failed_position INTEGER
      )`,
      // "Is a recording open", and the saved list newest-first: a status
      // plus its sort, which is the pair every journey read asks for.
      `CREATE INDEX IF NOT EXISTS idx_j_status ON journeys (status, started_at DESC)`,
      // The other direction: which journeys a captured session belongs to.
      // That is how a stamped call finds its recording, and it is what the
      // prune exemption in lib/api-log-store.ts asks on every trim.
      `CREATE INDEX IF NOT EXISTS idx_j_recording ON journeys (recording_id)`,

      // Saved API workflow runs (#361, lib/workflow-store.ts). The workflow
      // DEFINITIONS are files beside state.json, shared by every
      // environment; a RUN belongs here, in the environment it ran against,
      // because its steps link to this file's api_logs rows and its answers
      // came from this environment's target. `run` is the whole run record
      // as JSON (lib/workflow-runner.ts WorkflowRun): it is read and written
      // whole, and the three columns beside it are what the lists sort and
      // filter on without parsing it.
      `CREATE TABLE IF NOT EXISTS workflow_runs (
        id          TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        status      TEXT NOT NULL,
        started_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        run         TEXT NOT NULL
      )`,
      // One workflow's runs newest first: the history list, the latest-run
      // lookup and the prune all read this order.
      `CREATE INDEX IF NOT EXISTS idx_wr_workflow ON workflow_runs (workflow_id, started_at DESC)`,

      // Sync run history — one row per syncAll() / seed call, shown on the Sync History page.
      // `trigger` is who started the run, 'manual' or 'auto' (lib/sync-data-types.ts).
      `CREATE TABLE IF NOT EXISTS sync_runs (
        id          TEXT PRIMARY KEY,
        started_at  TEXT NOT NULL,
        finished_at TEXT,
        success     INTEGER NOT NULL DEFAULT 1,
        error       TEXT,
        counts      TEXT NOT NULL DEFAULT '{}',
        kind        TEXT NOT NULL DEFAULT 'sync',
        trigger     TEXT NOT NULL DEFAULT 'manual'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sr_started_at ON sync_runs (started_at DESC)`,

      // A dispute's history: the messages, the evidence and the offer
      // events, append-only and read in order. One table rather than three
      // because the three share a shape (actor, time, lifecycle stage,
      // payload) and are always read together — a dispute response carries
      // `messages`, `evidences` and `offer.history` in one body.
      // `payload` is the kind-specific JSON (lib/dispute-store.ts).
      `CREATE TABLE IF NOT EXISTS dispute_activity (
        id          TEXT PRIMARY KEY,
        dispute_id  TEXT NOT NULL,
        kind        TEXT NOT NULL,
        actor       TEXT NOT NULL,
        stage       TEXT NOT NULL DEFAULT 'INQUIRY',
        created_at  TEXT NOT NULL,
        payload     TEXT NOT NULL DEFAULT '{}'
      )`,
      `CREATE INDEX IF NOT EXISTS idx_da_dispute ON dispute_activity (dispute_id, created_at)`,

      // Shipment trackers added to captured orders. PayPal's idempotency for
      // POST /v2/checkout/orders/{id}/track is the capture_id +
      // tracking_number pair, and the tracker id it mints is exactly that
      // pair — so the pair IS the primary key here.
      `CREATE TABLE IF NOT EXISTS order_trackers (
        id                 TEXT PRIMARY KEY,
        order_id           TEXT NOT NULL,
        capture_id         TEXT NOT NULL,
        tracking_number    TEXT NOT NULL,
        carrier            TEXT NOT NULL,
        carrier_name_other TEXT,
        status             TEXT NOT NULL DEFAULT 'SHIPPED',
        notify_payer       INTEGER NOT NULL DEFAULT 0,
        items              TEXT NOT NULL DEFAULT '[]',
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ot_order ON order_trackers (order_id)`,

      // Per-database settings, as key/value rows. Deliberately NOT in the
      // state file (lib/state-store.ts): that one is shared across
      // environments by design, so a value stored there would measure
      // offline data against a mark set in sandbox. A row here belongs to
      // one environment's data because it lives in that environment's file.
      // The keys are the two feed watermarks: activity_seen_at, the instant
      // the developer last looked at the Activity feed (lib/activity-store.ts),
      // and requests_seen_at, the same for the API Requests page
      // (lib/api-log-store.ts). Each is what its unseen badge counts arrivals
      // after.
      `CREATE TABLE IF NOT EXISTS paypal_emulator_config (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,

      // Vaulted payment methods — Payment Method Tokens v3, both resources
      // (`kind`): a temporary SETUP token and the PAYMENT token it is
      // exchanged for. One table because they are one instrument at two
      // points in its life, and the payment token is minted from the setup
      // token's own stored source (lib/vault-store.ts).
      //
      // No column holds a card number or a security code: PayPal returns the
      // brand, the last four digits and the expiry, and a vault that stored
      // more than it hands back would be a worse thing than no vault.
      `CREATE TABLE IF NOT EXISTS vault_tokens (
        id                   TEXT PRIMARY KEY,
        kind                 TEXT NOT NULL DEFAULT 'PAYMENT',
        status               TEXT NOT NULL DEFAULT 'VAULTED',
        source_type          TEXT NOT NULL DEFAULT 'CARD',
        customer_id          TEXT NOT NULL,
        merchant_customer_id TEXT,
        email                TEXT,
        card_brand           TEXT,
        card_last_digits     TEXT,
        card_expiry          TEXT,
        card_name            TEXT,
        usage_type           TEXT,
        usage_pattern        TEXT,
        description          TEXT,
        order_id             TEXT,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_vt_customer ON vault_tokens (customer_id)`,
      `CREATE INDEX IF NOT EXISTS idx_vt_email    ON vault_tokens (email)`,

      // Integration health over time (#353): counts per outcome per
      // ten-minute bucket, written as calls and deliveries happen and kept
      // for HEALTH_RETENTION_DAYS (lib/health-history.ts). The primary key
      // leads with the bucket, so a window read and the retention delete are
      // both one range scan of it. Per file, like everything here, so the
      // emulator and each sandbox profile never share a history.
      `CREATE TABLE IF NOT EXISTS health_buckets (
        bucket_start TEXT NOT NULL,
        metric       TEXT NOT NULL,
        outcome      TEXT NOT NULL,
        count        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket_start, metric, outcome)
      )`,
    ],
    "write",
  );

  // Column migrations — no-ops on a freshly-created file (the CREATE TABLEs
  // above already have every column), but they upgrade a file an earlier
  // release created before these columns existed.
  // Returns true when the column was genuinely just added, so a caller can
  // run a one-shot backfill for it and only for it.
  //
  // Only an already-present column is a no-op, and it is identified by the
  // message alone: SQLite reports it as
  // `SQLITE_ERROR: duplicate column name: <col>`, reusing the same
  // SQLITE_ERROR code it gives a typo'd table or bad DDL, so the code cannot
  // discriminate. Everything else — SQLITE_BUSY on a file another process
  // holds, an I/O error, a mistake in the statement — propagates. Absorbing
  // those used to report "column already there" and skip the one-shot
  // backfills below (`addedResourceId`, `addedFirstSeen`), leaving
  // resource_id / first_seen_at NULL forever: the schema pass runs once per
  // environment per process and there is no user_version to notice the gap
  // on a later open. Failing the open is recoverable — openDb() drops the
  // rejected attempt, so the next caller retries.
  //
  // `backfill`, when given, runs in the same write batch as the ALTER, so
  // the two land together or not at all: a backfill that failed after its
  // ALTER succeeded would otherwise never run again, because the next open
  // sees the column as already there (#881).
  const addColumn = async (
    sql: string,
    backfill?: string,
  ): Promise<boolean> => {
    try {
      if (backfill) await db.batch([sql, backfill], "write");
      else await db.execute(sql);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/duplicate column name/i.test(message)) return false;
      throw err;
    }
  };
  await addColumn(
    `ALTER TABLE sync_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'sync'`,
  );
  // No backfill: every run before the column existed was started by someone
  // pressing Sync or by the seed, and history is disposable (#334). The
  // column itself is still added, because an existing file without it would
  // refuse every new run's INSERT.
  await addColumn(
    `ALTER TABLE sync_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'manual'`,
  );
  // Provenance on a payment row. 'reporting' is not where every old row came
  // from: the emulator's order handlers and the approval return both wrote
  // here through insertPayment before this column existed. It is the value
  // that leaves each of them behaving exactly as it did under the old
  // unscoped swap, counted in the figures and replaced by the next sync.
  await addColumn(
    `ALTER TABLE synced_transactions ADD COLUMN source TEXT NOT NULL DEFAULT 'reporting'`,
  );
  await addColumn(`ALTER TABLE disputes ADD COLUMN refunded_amount REAL`);
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN verification TEXT NOT NULL DEFAULT 'unverified'`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN forward_block_reason TEXT`,
  );
  await addColumn(`ALTER TABLE webhook_events ADD COLUMN delivery_origin TEXT`);
  // Nullable on purpose, and deliberately NOT the earlier `processed
  // INTEGER NOT NULL DEFAULT 0`: that column cannot represent "unknown", and
  // SQLite cannot drop a NOT NULL constraint with ALTER. Every row that
  // existed before this column was added stays NULL — honest for a legacy
  // database, and equally honest for one written by the pre-release draft
  // schema, where the old flag defaulted to 0 for rows nobody ever tracked.
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN processed_state INTEGER`,
  );
  // Nullable and never backfilled: a row written before #876 has no reason,
  // and the drawer keeps its own copy for that case.
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN processed_reason TEXT`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN verification_webhook_id TEXT`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN verification_profile_id TEXT`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN payload_event_id TEXT`,
  );
  await addColumn(`ALTER TABLE synced_plans ADD COLUMN trial_price REAL`);
  await addColumn(`ALTER TABLE synced_plans ADD COLUMN trial_days INTEGER`);
  await addColumn(`ALTER TABLE synced_plans ADD COLUMN product_id TEXT`);
  // Nullable, and never backfilled. A synced or seeded row declared no
  // cycles at all, and a plan created on a build older than this column did
  // declare them but nothing kept them: the flattened price, interval and
  // trial are all that survive of it either way, so NULL is what there is to
  // say and the read rebuilds from those columns (issue #370).
  await addColumn(`ALTER TABLE synced_plans ADD COLUMN billing_cycles TEXT`);
  // Whether the stored price is one PayPal stated (#890), the plan-side twin
  // of subscribers.price_known. Never backfilled: unlike a subscriber, every
  // synced plan row is rewritten whole by the next plan sync (replacePlans),
  // which a manual sync and a tab returning to view both run, and a 0 USD row
  // cannot be told from an emulator plan created at a genuine 0 USD.
  await addColumn(
    `ALTER TABLE synced_plans ADD COLUMN price_known INTEGER NOT NULL DEFAULT 1`,
  );
  await addColumn(`ALTER TABLE subscribers ADD COLUMN trial_ends_at TEXT`);
  await addColumn(`ALTER TABLE subscribers ADD COLUMN status_reason TEXT`);
  await addColumn(
    `ALTER TABLE subscribers ADD COLUMN outstanding_balance REAL NOT NULL DEFAULT 0`,
  );
  await addColumn(
    `ALTER TABLE subscribers ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}'`,
  );
  // The cross-referencing ids every read now matches on. Backfilled from the
  // stored bodies ONCE — the same parse those reads used to repeat on every
  // render — and only when the ALTER just succeeded, so a file that already
  // carries the columns never pays for the scan. The json_extract paths are
  // the ones extractEventRefs reads in JS (lib/event-mapping.ts).
  const addedResourceId = await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN resource_id TEXT`,
  );
  await addColumn(`ALTER TABLE webhook_events ADD COLUMN resource_type TEXT`);
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN related_order_id TEXT`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN related_subscription_id TEXT`,
  );
  if (addedResourceId) {
    // COALESCE on the dispute key for the same reason extractEventRefs does:
    // a dispute resource has no `id`, only `dispute_id`.
    await db.execute(
      `UPDATE webhook_events
          SET resource_id             = COALESCE(
                json_extract(raw_body, '$.resource.id'),
                json_extract(raw_body, '$.resource.dispute_id')
              ),
              resource_type           = json_extract(raw_body, '$.resource_type'),
              related_order_id        = json_extract(raw_body, '$.resource.supplementary_data.related_ids.order_id'),
              related_subscription_id = json_extract(raw_body, '$.resource.billing_agreement_id')
        WHERE json_valid(raw_body)`,
    );
  }

  // The PayPal-Request-Id a recorded call carried, and the resource ids it
  // named. Both are RECOVERED from the row itself, because both are already
  // in it: `request_headers` has always stored the interesting request
  // headers, `paypal-request-id` among them, and the response body is the
  // same body the extractor reads at insert time.
  //
  // The first version of this migration recovered neither and said the
  // header "is not recoverable from anything else in the row", which was
  // simply wrong. What it cost was not theoretical: a row recorded by an
  // older build displayed "Sent with no PayPal-Request-Id" directly above
  // its own stored `paypal-request-id` header, and a capture of an order
  // read "no order id appears in this call" while the path in the same panel
  // carried one (found in review).
  //
  // It runs on EVERY open rather than only when the ALTER fires, because two
  // builds share one data directory on a developer's machine: an older build
  // opened after the migration writes rows with the column present and empty,
  // and gating on the ALTER left exactly those rows lying about themselves
  // (found in the second review). Both halves are bounded and idempotent: the
  // UPDATE touches only rows whose stored headers hold an id the column does
  // not, and the link pass reads only rows newer than the watermark it then
  // advances, over a table capped at MAX_LOGS (500 rows,
  // lib/api-log-store.ts).
  //
  // A row that genuinely carried no header still lands NULL, and that is the
  // honest answer rather than a placeholder a later reader could match on.
  //
  // On a file created by THIS build the column is already in the CREATE
  // TABLE above, where it reads beside debug_id; ALTER appends it last
  // instead, and nothing depends on a column's position.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN request_id TEXT`);
  await db.execute(
    `UPDATE api_logs
        SET request_id = json_extract(request_headers, '$."paypal-request-id"')
      WHERE request_id IS NULL
        AND json_valid(request_headers)
        AND json_extract(request_headers, '$."paypal-request-id"') IS NOT NULL`,
  );
  await backfillApiLogResources(db);

  // The recording session a call belonged to (#444). Nothing is backfilled
  // and nothing can be: an existing file holds calls that predate every
  // session, so they stay NULL rather than being adopted by a recording
  // that never saw them. A journey is evidence, and a journey built from
  // calls it did not capture is a fabricated one.
  //
  // Same shape as request_id above: on a file created by THIS build the
  // column is already in the CREATE TABLE, and ALTER appends it last on an
  // older one.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN session_id TEXT`);

  // The test scenario a call was sent under (#351). Never backfilled: an
  // older call was sent under none, and a scenario is only ever the one the
  // developer picked, never one inferred from the values a body happens to
  // carry. Same shape as session_id above.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN scenario_id TEXT`);

  // Which sender inside PayPal Emulator made a call (#1052). Never backfilled, and
  // nothing could be: an older row carries no trace of who sent it (the
  // header was never recorded), so it stays NULL and every "your app"
  // reader counts it exactly as it did before this column existed. Guessing
  // from a path or a body would move a developer's own call out of their
  // counts. Same shape as session_id above.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN origin TEXT`);

  // The answer's recorded headers (#1220). Never backfilled: the proxy
  // passed them back to the caller and kept none, so an older row stays
  // NULL and the Requests page says they were not recorded.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN response_headers TEXT`);

  // The client id kind a developer's token exchange sent (#1192). Never
  // backfilled, and nothing could be: the stored Authorization value is
  // masked, so an older exchange stays NULL and shows no hint. Same shape as
  // session_id above.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN credential_kind TEXT`);

  // The caller's User-Agent and the claims of its PayPal-Auth-Assertion
  // (#1243). Never backfilled: the proxy kept neither header, so an older
  // row stays NULL and its drawer shows neither line.
  await addColumn(`ALTER TABLE api_logs ADD COLUMN user_agent TEXT`);
  await addColumn(`ALTER TABLE api_logs ADD COLUMN auth_assertion TEXT`);

  // The journey summary columns (Decision B, #444 review). Nullable and
  // never backfilled: a journey saved before this build has them NULL, and
  // the list read falls back to building that one journey live rather than
  // re-projecting all fifty (listJourneySummaries in lib/journey-store.ts).
  // Same shape as session_id above: already in the CREATE TABLE on a file
  // this build made, appended last by ALTER on an older one.
  await addColumn(`ALTER TABLE journeys ADD COLUMN title TEXT`);
  await addColumn(`ALTER TABLE journeys ADD COLUMN outcome TEXT`);
  await addColumn(`ALTER TABLE journeys ADD COLUMN completed_steps INTEGER`);
  await addColumn(`ALTER TABLE journeys ADD COLUMN total_steps INTEGER`);
  await addColumn(`ALTER TABLE journeys ADD COLUMN failed_position INTEGER`);

  // Ingest time for the three tables the activity feed reads. Backfilled
  // from each table's business-time column, and only when the ALTER just
  // succeeded: a row that was already stored arrived at some unrecorded
  // point in the past, and its own creation/receipt instant is the closest
  // honest answer — never "now", which would announce a whole existing
  // database as brand-new activity.
  //
  // Reads COALESCE to the same fallback anyway (lib/activity-store.ts), so a
  // row that reaches here with first_seen_at still NULL — one written by a
  // build between these two migrations — is counted as old rather than new.
  const addedFirstSeen = {
    payments: await addColumn(
      `ALTER TABLE synced_transactions ADD COLUMN first_seen_at TEXT`,
    ),
    events: await addColumn(
      `ALTER TABLE webhook_events ADD COLUMN first_seen_at TEXT`,
    ),
    subscribers: await addColumn(
      `ALTER TABLE subscribers ADD COLUMN first_seen_at TEXT`,
    ),
  };
  if (addedFirstSeen.payments) {
    await db.execute(
      `UPDATE synced_transactions SET first_seen_at = created_at
        WHERE first_seen_at IS NULL`,
    );
  }
  if (addedFirstSeen.events) {
    await db.execute(
      `UPDATE webhook_events SET first_seen_at = received_at
        WHERE first_seen_at IS NULL`,
    );
  }
  if (addedFirstSeen.subscribers) {
    await db.execute(
      `UPDATE subscribers SET first_seen_at = created_at
        WHERE first_seen_at IS NULL`,
    );
  }
  // Whether the stored price is one PayPal stated (#881). Backfilled once,
  // only when the ALTER just succeeded, for the rows stored at exactly 0 USD:
  // that is the price the approval return and, until the fix for #840, the
  // webhook path wrote when nothing stated one, and a stored row keeps no
  // PayPal resource that could tell it from a real zero. Only the new flag is
  // written, so the stored amount and currency survive untouched. A genuine
  // zero priced before this build reads "Unknown" until an event states its
  // price again, which understates what PayPal Emulator knows but never states a
  // false price.
  //
  // In one write batch with its ALTER (see addColumn): no read falls back the
  // way first_seen_at's COALESCE does, so a lost backfill would leave every
  // invented 0 USD row printing $0.00 for good.
  await addColumn(
    `ALTER TABLE subscribers ADD COLUMN price_known INTEGER NOT NULL DEFAULT 1`,
    `UPDATE subscribers SET price_known = 0
      WHERE amount = 0 AND currency = 'USD'`,
  );
  // Nullable and never backfilled: nothing stored before this build was a
  // fault case, so NULL is the true answer for every existing row (#359).
  await addColumn(`ALTER TABLE webhook_events ADD COLUMN fault_case TEXT`);
  // Never backfilled: an answer nobody read cannot be recovered, so every
  // existing row reads `{}` and its attempts show no response (#1220).
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN attempt_responses TEXT NOT NULL DEFAULT '{}'`,
  );
  // Never backfilled: what a handler did before this build was not watched,
  // so every existing row reads "nothing seen" (#1268).
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN handler_verification TEXT`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN handler_verification_at TEXT`,
  );
  await addColumn(
    `ALTER TABLE webhook_events ADD COLUMN handler_verification_reason TEXT`,
  );

  // The activity watermark starts at the moment this file first opens under
  // a build that has the column, so nothing already stored counts as unseen:
  // a file an earlier release created has no news in it, only history.
  // INSERT OR IGNORE, so every later open leaves the developer's own mark
  // alone.
  //
  // A fresh offline install then seeds the sample dataset milliseconds after
  // this, which WOULD count — so the seeder marks itself seen when it
  // finishes (lib/emulator/seed.ts). A real sync deliberately does not: 300
  // rows PayPal Emulator has never held before are exactly what the badge is for.
  await db.execute({
    sql: `INSERT OR IGNORE INTO paypal_emulator_config (key, value) VALUES (?, ?)`,
    args: [ACTIVITY_SEEN_KEY, nowIso()],
  });
  // The requests watermark is seeded on the same terms and for the same
  // reason: the 500 recorded exchanges a file an earlier release created may
  // already hold are history. The sample requests the offline seeder writes
  // need no mark of their own — the count excludes them by id prefix
  // (lib/api-log-store.ts), because lib/sample-freshness.ts re-dates them on
  // every staleness check and they would otherwise re-announce themselves
  // forever.
  await db.execute({
    sql: `INSERT OR IGNORE INTO paypal_emulator_config (key, value) VALUES (?, ?)`,
    args: [REQUESTS_SEEN_KEY, nowIso()],
  });

  await migratePaymentsTable(db);

  // After the rebuild, so the payments table is on its current shape and
  // its primary key is row_key whichever shape the file arrived in.
  await normalizeStoredTimestamps(db);

  // Only safe once migratePaymentsTable has run: an un-upgraded file has no
  // transaction_id column yet, and CREATE INDEX on a missing column fails the
  // whole batch. By here the table is either brand new or rebuilt, so the
  // column is guaranteed to exist.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_st_txn_id ON synced_transactions (transaction_id)`,
  );

  // "Which reporting rows name this order as their reference" — the journey
  // inspector's later-match read (getReportedTransactionsForOrder in
  // lib/sync-store.ts), run on every journey render with a focus order.
  // (paypal_reference_id, paypal_reference_id_type) answers both equality
  // predicates in one lookup rather than the sequential scan the unindexed
  // pair was. Created out here after migratePaymentsTable for the same
  // reason as idx_st_txn_id: a legacy file has neither column until then.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_st_reference
       ON synced_transactions (paypal_reference_id, paypal_reference_id_type)`,
  );

  // The dedupe gate for received deliveries: one stored row per PayPal event
  // id, enforced by the database rather than by a read-then-write check that
  // two concurrent redeliveries can both pass. Created after the ALTER above
  // for the same reason as idx_st_txn_id — a legacy file has no column yet.
  // Legacy rows migrate in with payload_event_id NULL, and SQLite counts
  // NULLs as distinct, so no pre-existing file can fail this index.
  await db.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_we_payload_event_id
       ON webhook_events (payload_event_id)`,
  );

  // Timelines and the customer page look events up BY resource id, so that
  // lookup gets an index. Created out here, after the ALTER, for the same
  // reason as the two above.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_we_resource_id
       ON webhook_events (resource_id)`,
  );

  // A journey asks "which deliveries name this order" through BOTH the
  // resource id and the Payments v2 related_ids order id — a capture
  // delivery names the order only in the second of those
  // (getEventsForResources in lib/webhook-store.ts) — so the second
  // predicate gets the same index the first one has (#444). Without it half
  // the lookup is a scan of the stored deliveries.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_we_related_order_id
       ON webhook_events (related_order_id)`,
  );

  // The payment and customer timelines ask "which deliveries name these
  // ids" through all three id columns (getEventSummariesForResources in
  // lib/webhook-store.ts), and a subscription sale names its subscription
  // only in related_subscription_id (#841). With the other two columns
  // indexed and this one not, SQLite cannot answer the OR as a union of
  // index searches and scans every stored delivery instead. Created out
  // here, after the ALTER that adds the column to a legacy file.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_we_related_subscription_id
       ON webhook_events (related_subscription_id)`,
  );

  // "Which calls carried this PayPal-Request-Id" — the retry and the attempt
  // it repeats, which is the pair a developer is looking for. Created out
  // here, after the ALTER, for the same reason as the four above. NULLs are
  // distinct to SQLite and `= ?` never matches one, so the rows with no
  // header cost the index nothing and are unreachable through it.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_al_request_id ON api_logs (request_id)`,
  );

  // "Which calls this recording captured", in the order they happened:
  // (session_id, created_at) answers the filter and the sort in one range
  // scan, which is what a journey page reads on every render. Created out
  // here, after the ALTER, for the same reason as the five above. A call
  // recorded outside any recording is NULL and unreachable through it,
  // which is the honest answer rather than a placeholder session.
  await db.execute(
    `CREATE INDEX IF NOT EXISTS idx_al_session ON api_logs (session_id, created_at)`,
  );

  // At most one open recording, enforced by the database rather than by the
  // check-then-insert in startRecording that two concurrent starts (two
  // tabs, a double submit) can both pass (#444 review). A second row left
  // 'recording' is unreachable from every surface and its stamped calls are
  // exempt from the prune forever, so make it unrepresentable.
  //
  // An existing file may already hold two such rows from before this index.
  // Reconcile them FIRST or the CREATE below fails the open: keep the newest
  // by started_at (its id breaks a tie) and discard the rest, which is the
  // same "newest wins" getRecordingJourney already applied at read time.
  // Created out here rather than in the batch above for exactly this reason.
  await db.execute(
    `UPDATE journeys SET status = 'discarded'
      WHERE status = 'recording'
        AND id NOT IN (
          SELECT id FROM journeys
           WHERE status = 'recording'
           ORDER BY started_at DESC, id
           LIMIT 1
        )`,
  );
  await db.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_j_one_recording
       ON journeys (status) WHERE status = 'recording'`,
  );
}

/**
 * The resource links for rows this build did not write.
 *
 * Every open, not only the one that ran the ALTER: an older build sharing the
 * data directory writes rows with the column present and empty and no links
 * at all, and gating on the ALTER left those rows denying ids they carry
 * (found in review). The extractor is the same pure function the insert path
 * uses (lib/request-correlation.ts), so a recovered row is linked by exactly
 * the rule a fresh one is: an id genuinely in the request path or the
 * response body, never inferred from an amount or a time.
 *
 * Bounded twice over. The table itself is capped at MAX_LOGS (500 rows,
 * lib/api-log-store.ts), and the pass parses only rows the watermark has not
 * read past, plus any row whose links do not carry the row's own timestamp.
 * The second half is not redundant: `created_at` is not monotonic here,
 * because the sample seeder re-dates its rows on every staleness check
 * (lib/sample-freshness.ts), so a row can land BEHIND the mark. Keying on the
 * timestamp rather than on the mere absence of links covers both shapes a
 * re-dated row comes in: one an older build wrote with no links at all, and
 * one whose links an older build left holding the instant before the shift
 * (both found in review). Three columns, not the whole row.
 *
 * A stored body that was truncated at ingest yields no ids, which is the same
 * answer the row got when it was written and the reason the proxy now
 * extracts before it truncates. Such a row has no links to match, so it is
 * re-read on every open: a parse of a body already in memory, which is what
 * the re-dated cases above cost.
 */
async function backfillApiLogResources(db: Client): Promise<void> {
  const mark = await db.execute({
    sql: `SELECT value FROM paypal_emulator_config WHERE key = ?`,
    args: [API_LOG_LINKS_KEY],
  });
  const since = String(mark.rows[0]?.value ?? "");
  const rows = await db.execute({
    sql: `SELECT id, path, response_body, created_at FROM api_logs
           WHERE created_at >= ?
              OR NOT EXISTS (SELECT 1 FROM api_log_resources r
                              WHERE r.log_id = api_logs.id
                                AND r.created_at = api_logs.created_at)`,
    args: [since],
  });
  if (rows.rows.length === 0) return;

  let newest = since;
  const statements = rows.rows.flatMap((row) => {
    const id = String(row.id);
    const createdAt = String(row.created_at);
    if (createdAt > newest) newest = createdAt;
    return extractResourceRefs({
      path: String(row.path),
      responseBody: String(row.response_body ?? ""),
    }).map((ref, position) => ({
      sql: `INSERT OR REPLACE INTO api_log_resources
              (log_id, resource_id, resource_kind, source, created_at,
               position)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [id, ref.id, ref.kind, ref.source, createdAt, position],
    }));
  });
  // The watermark moves even when nothing linked: a row with no ids in it is
  // a row already answered, and re-parsing its body on every open would be
  // the same work for the same nothing.
  statements.push({
    sql: `INSERT INTO paypal_emulator_config (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [API_LOG_LINKS_KEY, newest],
  });
  await db.batch(statements, "write");
}

/**
 * The tables whose `created_at` is a PayPal `create_time` or a Transaction
 * Search date, each with the column that names one row and every column
 * normalizeStoredTimestamps rewrites.
 *
 * `first_seen_at` is in the list because the one-shot backfill above copies
 * `created_at` into it on a file that predates the column, and copies it
 * BEFORE this pass runs, so it carries the old form too. The activity count
 * compares it as TEXT against a `nowIso()` watermark
 * (countActivityIngestedSince, lib/activity-store.ts), the same comparison
 * #862 fixes for `created_at`.
 */
const TIMESTAMP_TABLES = [
  {
    table: "synced_transactions",
    key: "row_key",
    columns: ["created_at", "first_seen_at"],
  },
  { table: "subscribers", key: "id", columns: ["created_at", "first_seen_at"] },
  { table: "synced_plans", key: "id", columns: ["created_at"] },
  // Products and webhook endpoints joined in #911: both lists order by
  // `created_at` as TEXT too.
  { table: "synced_products", key: "id", columns: ["created_at"] },
  { table: "synced_webhook_endpoints", key: "id", columns: ["created_at"] },
] as const;

/**
 * The fixed-width form toUtcIso writes (`2026-08-01T10:00:37.000Z`), as a
 * GLOB. A row that already matches is never read, let alone rewritten.
 */
const UTC_ISO_GLOB =
  "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";

/**
 * Rewrite every stored timestamp in TIMESTAMP_TABLES that is not yet in the
 * one fixed-width UTC form, by the same toUtcIso rule the writers in
 * lib/sync-store.ts now apply (#862).
 *
 * Lists, page cursors and MIN/MAX compare `created_at` as TEXT. Order rows
 * and subscribers used to keep PayPal's `create_time` as sent (`…:37Z`, or an
 * offset), beside reporting rows normalised to `…:37.500Z`, and `Z` sorts
 * after `.`, so rows within one second listed out of order and an offset
 * misordered by hours.
 *
 * Every open, not once, for the reason backfillApiLogResources gives: an
 * older build sharing the data directory keeps writing the old form after
 * this build has migrated the file. It is bounded by the GLOB, so a file
 * already in the fixed-width form costs one scan per column and no writes.
 * A NULL (a `first_seen_at` nobody backfilled) never matches `NOT GLOB`, so
 * it is skipped too. A value Date cannot parse is left exactly as it is (the
 * toUtcIso rule) and is read again on the next open, which is the same
 * nothing for the same answer.
 *
 * Each UPDATE also matches the value it read, so a row another process
 * rewrote between the read and the write keeps that newer value.
 */
async function normalizeStoredTimestamps(db: Client): Promise<void> {
  const statements: InStatement[] = [];
  for (const { table, key, columns } of TIMESTAMP_TABLES) {
    for (const column of columns) {
      const rows = await db.execute({
        sql: `SELECT ${key} AS row_id, ${column} AS stored FROM ${table}
               WHERE ${column} NOT GLOB ?`,
        args: [UTC_ISO_GLOB],
      });
      for (const row of rows.rows) {
        const stored = String(row.stored);
        const normalized = toUtcIso(stored);
        if (normalized === stored) continue;
        statements.push({
          sql: `UPDATE ${table} SET ${column} = ?
                 WHERE ${key} = ? AND ${column} = ?`,
          args: [normalized, String(row.row_id), stored],
        });
      }
    }
  }
  if (statements.length > 0) await db.batch(statements, "write");
}

/**
 * Bring a pre-existing synced_transactions table onto the CURRENT shape:
 * the two-model split (`kind` + nullable `intent`) and the row-key identity
 * (`row_key` primary key + PayPal's `transaction_id` alongside it).
 *
 * Two older shapes exist in the wild and both land here:
 *
 *   1. Pre-split. Every row was stored as an order: one NOT NULL `intent`
 *      column defaulting to 'CAPTURE', so every synced Transaction Search row
 *      carried an intent PayPal never sent, and an ODR reference was
 *      flattened into a bare `paypal_order_id`.
 *   2. Pre-row-key. `id` (PayPal's transaction_id) was the primary key, so a
 *      second reporting row for the same transaction — a fee, a reversal —
 *      replaced the first instead of being stored beside it.
 *
 * Both fixes need a table rebuild (SQLite cannot drop a NOT NULL constraint
 * or repoint a primary key in place), so this is the standard
 * create-copy-drop-rename, run as ONE write batch (a transaction) so a crash
 * mid-way leaves the old table intact.
 *
 * How rows are classified: `kind` when the file already has it, otherwise by
 * id prefix — the local emulator is the only writer of Orders v2 rows and
 * always mints `ORD-<suffix>` ids, while Transaction Search ids are PayPal's
 * own (never prefixed). The codebase already relied on exactly this
 * distinction to decide which timeline to render, so it reclassifies existing
 * data without guessing at anything new.
 *
 * No data is dropped, and no row is re-keyed: each existing row keeps its
 * current id AS its row_key. That is what makes the upgrade safe — the old
 * primary key was unique, so the new one is too — and it keeps every
 * bookmarked `/dashboard/payments/<id>` URL working. Existing reporting rows
 * therefore keep a transaction-id-shaped row key until the next sync rewrites
 * the table with derived ones; both forms resolve (see getPaymentById).
 * `transaction_id` is backfilled from that same id for reporting rows, and
 * left NULL for orders, which have none.
 *
 * `paypal_order_id` was only ever written when PayPal reported
 * `paypal_reference_id_type: "ODR"`, so it moves into the reference pair it
 * came from.
 *
 * The `raw` column needs the same treatment as the `intent` column: pre-split
 * rows archived PayPal Emulator's own mapped object, so a reporting row's raw JSON
 * carries the invented `"intent": "CAPTURE"` too. It is stripped with
 * json_remove for reporting rows only — an order's raw keeps its genuine
 * intent, and raw that isn't valid JSON is copied untouched rather than
 * failing the migration.
 *
 * Idempotent — a table already on the current shape is left alone, so this is
 * safe to call on every open.
 */
async function migratePaymentsTable(db: Client): Promise<void> {
  const info = await db.execute(`PRAGMA table_info(synced_transactions)`);
  if (info.rows.length === 0) return; // No table yet — nothing to migrate.

  const columns = new Map(info.rows.map((r) => [String(r.name), r]));
  const intentIsNotNull = Number(columns.get("intent")?.notnull ?? 0) === 1;
  const hasKind = columns.has("kind");
  const hasRowKey = columns.has("row_key");
  /* The reference pair is part of "current" too. It is only ever written by
     a CREATE TABLE or by this rebuild (there is no ALTER that adds it), so a
     file that reached kind + row_key by some other route can still be
     missing it, and then every read of it fails: getReportedTransactionsForOrder
     in lib/sync-store.ts, and the CREATE INDEX for idx_st_reference in
     ensureSchema, which takes the whole open down with it. The rebuild below
     already recovers the pair from paypal_order_id, so letting such a file
     through this gate was the bug. */
  const hasReferencePair =
    columns.has("paypal_reference_id") &&
    columns.has("paypal_reference_id_type");
  if (hasKind && hasRowKey && hasReferencePair && !intentIsNotNull) return;

  // Whatever the file calls its primary key today becomes row_key.
  const keyCol = hasRowKey ? "row_key" : "id";
  // Trust a stored `kind`; fall back to the id prefix on a pre-split file.
  const isOrderRow = hasKind ? `kind = 'order'` : `${keyCol} LIKE 'ORD-%'`;
  // A row the emulator created keeps its genuine intent; a reporting row gets
  // NULL. `intent` has existed since the table was first created, but fall
  // back to Orders v2's own default rather than failing on an exotic file.
  const intentExpr = columns.has("intent")
    ? `CASE WHEN ${isOrderRow} THEN intent ELSE NULL END`
    : `CASE WHEN ${isOrderRow} THEN 'CAPTURE' ELSE NULL END`;
  // Columns added by earlier migrations may be absent on a very old file.
  const col = (name: string, fallback: string) =>
    columns.has(name) ? name : fallback;
  const legacyOrderId = columns.has("paypal_order_id")
    ? "paypal_order_id"
    : "NULL";
  // PayPal's own id: already stored on a newer file, otherwise recovered from
  // the primary key it used to be. An order has no transaction_id at all.
  const transactionIdExpr = columns.has("transaction_id")
    ? "transaction_id"
    : `CASE WHEN ${isOrderRow} THEN NULL ELSE ${keyCol} END`;
  // Reporting rows lose the fabricated intent from their archived JSON as
  // well; json_valid guards malformed archives (copied verbatim instead).
  const rawExpr = columns.has("raw")
    ? `CASE
         WHEN ${isOrderRow} THEN raw
         WHEN json_valid(raw) THEN json_remove(raw, '$.intent')
         ELSE raw
       END`
    : `'{}'`;

  await db.batch(
    [
      `CREATE TABLE synced_transactions_migrated (${SYNCED_TRANSACTIONS_COLUMNS}
      )`,
      `INSERT INTO synced_transactions_migrated
         (row_key, transaction_id, kind, event_code, status, amount, currency,
          fee, paypal_reference_id, paypal_reference_id_type, refunded_amount,
          customer, customer_name, created_at, updated_at, intent, raw,
          source, first_seen_at)
       SELECT
         ${keyCol},
         ${transactionIdExpr},
         CASE WHEN ${isOrderRow} THEN 'order' ELSE 'transaction' END,
         ${col("event_code", "NULL")},
         status,
         amount,
         currency,
         ${col("fee", "NULL")},
         ${columns.has("paypal_reference_id") ? "paypal_reference_id" : legacyOrderId},
         ${
           columns.has("paypal_reference_id_type")
             ? "paypal_reference_id_type"
             : `CASE WHEN ${legacyOrderId} IS NOT NULL THEN 'ODR' ELSE NULL END`
         },
         ${col("refunded_amount", "0")},
         customer,
         ${col("customer_name", "''")},
         created_at,
         ${col("updated_at", "NULL")},
         ${intentExpr},
         ${rawExpr},
         -- Provenance survives the rebuild. A file old enough to land here
         -- predates the column, so this is the same backfill the ALTER in
         -- ensureSchema applies, for the same reason: 'reporting' is the
         -- value that leaves an old row counted and replaced exactly as the
         -- unscoped swap left it.
         ${col("source", "'reporting'")},
         -- Ingest time survives the rebuild. A file old enough to land here
         -- may not have the column yet (the ALTER in ensureSchema runs
         -- first, so in practice it does), and created_at is the same
         -- fallback that migration backfills with.
         ${col("first_seen_at", "created_at")}
       FROM synced_transactions`,
      `DROP TABLE synced_transactions`,
      `ALTER TABLE synced_transactions_migrated RENAME TO synced_transactions`,
      // Dropping the old table dropped its indexes with it.
      `CREATE INDEX IF NOT EXISTS idx_st_created_at ON synced_transactions (created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_st_customer   ON synced_transactions (customer)`,
      `CREATE INDEX IF NOT EXISTS idx_st_txn_id     ON synced_transactions (transaction_id)`,
      `CREATE INDEX IF NOT EXISTS idx_st_reference  ON synced_transactions (paypal_reference_id, paypal_reference_id_type)`,
    ],
    "write",
  );
}
