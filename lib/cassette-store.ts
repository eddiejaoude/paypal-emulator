import "server-only";

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { redactForStorage } from "@/lib/redact";
import {
  CASSETTE_VERSION,
  type CassetteEntry,
  type CassetteFile,
  type CassetteMode,
  type CassetteTakes,
  cassetteKey,
  freeCassetteFileName,
  indexEntries,
  isCassetteFileName,
  isCassetteMode,
  mediaTypeOf,
  normaliseBody,
} from "@/lib/cassette";
import { dataDir } from "@/lib/env-flags";
import { getConfig, setConfig } from "@/lib/state-store";
import { nowIso } from "@/lib/now";

/**
 * Cassette files on disk, and the four config keys that drive them.
 *
 * One file per recording SESSION — a session being the stretch between
 * switching record on and switching it off, not one process lifetime: the file
 * name is persisted, so restarting the dev server mid-recording keeps appending
 * to the same cassette instead of orphaning it. One file per session also
 * holds when two sessions open in the same millisecond: the name is resolved
 * against what is already taken, not just against the clock.
 *
 * Bodies are put through the proxy's own redactForStorage() BEFORE anything is
 * written, and the match key is computed from those redacted bytes on both
 * sides — so a cassette can never hold a token, and record and replay still
 * agree on what a request is. Redaction is idempotent, so replaying an
 * already-masked body keys identically.
 */

/** off | record | replay. */
const MODE_KEY = "cassette_mode";
/** "true" answers an unmatched request instead of falling through. */
const STRICT_KEY = "cassette_strict";
/** File name the current recording session appends to. */
const SESSION_KEY = "cassette_session_file";
/**
 * File name the last session opened, kept after that session closed. A session
 * that recorded nothing leaves no file, so disk alone cannot tell the next
 * session in the same millisecond that the name is spoken for.
 */
const LAST_SESSION_KEY = "cassette_last_session_file";

/**
 * Bodies above this are not recorded: a cassette exists to replay bytes
 * exactly, and the proxy already refuses request bodies over the same ceiling
 * (MAX_REQUEST_BODY_BYTES). A skipped exchange is reported to the caller, which
 * surfaces it on the response as `x-paypal-emulator-cassette: skipped-too-large`.
 */
export const MAX_CASSETTE_BODY_BYTES = 1_000_000;

/** Where cassettes live — beside state.json and the SQLite files. */
export function cassetteDir(): string {
  return join(dataDir(), "cassettes");
}

export async function getCassetteMode(): Promise<CassetteMode> {
  const raw = await getConfig(MODE_KEY, "off");
  return isCassetteMode(raw) ? raw : "off";
}

export async function isStrictReplay(): Promise<boolean> {
  return (await getConfig(STRICT_KEY, "false")) === "true";
}

export async function setStrictReplay(on: boolean): Promise<void> {
  await setConfig(STRICT_KEY, String(on));
}

/**
 * Open a session on a cassette no other session has: neither a file already on
 * disk nor the name the previous session took. Without that check two sessions
 * a millisecond apart share one name, and the second appends to the first
 * one's file instead of opening its own (#206).
 *
 * One remembered name is enough. Only one session is open at a time — record
 * has to go off before it can open another — so a name comes free again only
 * once its session is closed AND wrote nothing, and nothing can write to a
 * closed session.
 */
async function openSession(): Promise<string> {
  const previous = await getConfig(LAST_SESSION_KEY, "");
  const onDisk = new Set(cassetteNames());
  const name = freeCassetteFileName(
    (candidate) => candidate === previous || onDisk.has(candidate),
  );
  await setConfig(SESSION_KEY, name);
  await setConfig(LAST_SESSION_KEY, name);
  return name;
}

/**
 * Switch mode. Entering `record` opens a new session file (nothing is written
 * until the first exchange); leaving it closes the session, so the next
 * recording starts a fresh cassette rather than growing the last one.
 *
 * The session is resolved BEFORE the mode is persisted. openSession can throw
 * (no free name for this instant), and a stored `record` with no session would
 * leave the proxy trying to record into nothing on every call: mode and
 * session move together or not at all.
 *
 * Setting the mode also rewinds every replay cursor (#283 item 3). Picking a
 * mode is how a developer says the previous run is over, so the next replay of
 * a polled call starts at its first take rather than wherever the last one
 * stopped. The cursors live on globalThis precisely so this call reaches the
 * map the proxy route reads: a production build loads this module twice.
 */
export async function setCassetteMode(
  mode: CassetteMode,
): Promise<{ session: string | null }> {
  cursors().clear();
  const previous = await getCassetteMode();
  if (mode === "record" && previous !== "record") {
    const session = await openSession();
    await setConfig(MODE_KEY, mode);
    return { session };
  }
  await setConfig(MODE_KEY, mode);
  if (mode !== "record") {
    await setConfig(SESSION_KEY, "");
    return { session: null };
  }
  return { session: (await getConfig(SESSION_KEY, "")) || null };
}

/** The cassette the current session is appending to, if recording. */
export async function currentSession(): Promise<string | null> {
  return (await getConfig(SESSION_KEY, "")) || null;
}

// ─── Files ───────────────────────────────────────────────────────────────────

/** What the Settings list shows for one cassette on disk. */
export interface CassetteSummary {
  /** Discriminates a cassette PayPal Emulator can read from an entry it cannot. */
  status: "readable";
  name: string;
  entries: number;
  bytes: number;
  createdAt: string;
  environment: string;
}

/**
 * An entry the store cannot turn into a cassette: one `statSync` cannot read
 * at all (a copied-in cassette whose source has moved, a symlink into a
 * deleted checkout), or one that reads back but is not a regular file (a
 * directory someone named `*.json`).
 *
 * The first kind is what #254 is about: before the fix it threw out of the
 * signature and took every replay-mode request to a 500, and it was invisible
 * in Settings, so the one surface that could delete it was the surface that
 * hid it. The second kind never 500'd (a directory does not throw on `stat`),
 * but it was equally invisible. Both are listed here so the panel can name
 * them and offer the same Delete control a healthy cassette has.
 */
export interface UnreadableCassette {
  status: "unreadable";
  name: string;
  /**
   * What the filesystem said, as the fragment the panel reads out after "this
   * entry": no errno, because the reader is looking at a file name and
   * `ENOENT` is not what tells them to delete it. The code goes to the log.
   */
  reason: string;
}

/**
 * One row of the cassette list. A union rather than a summary carrying
 * optional fields, so `entries` cannot be read off an entry that has none.
 */
export type CassetteListing = CassetteSummary | UnreadableCassette;

function filesystemErrorCode(error: unknown): string | null {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : null;
}

/**
 * Cassette file names, oldest first: the name STARTS with the recording
 * instant, and a second session in that same instant carries a `_NNN` suffix
 * that sorts after the unsuffixed name — so a plain sort is still chronological.
 * ENOENT means nothing has been recorded yet. Every other failure intentionally
 * reaches the replay route unhandled and rejects Settings because no entry
 * exists to skip or delete, and an empty list would hide a directory-wide outage.
 */
function cassetteNames(): string[] {
  const dir = cassetteDir();
  try {
    return readdirSync(dir).filter(isCassetteFileName).sort();
  } catch (error) {
    if (filesystemErrorCode(error) === "ENOENT") {
      // No directory yet: nothing has ever been recorded.
      return [];
    }
    throw new Error(
      `PayPal Emulator could not read cassette directory ${dir}.`,
      {
        cause: error,
      },
    );
  }
}

type CassetteReadResult =
  | { kind: "file"; file: CassetteFile }
  | { kind: "absent" }
  | { kind: "malformed"; cause?: unknown }
  | { kind: "unreadable"; code: string | null; cause: unknown };

export class MalformedCassetteError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MalformedCassetteError";
  }
}

/**
 * Reads one cassette as a file, an expected absence race, malformed content,
 * or an unreadable filesystem entry whose errno and cause callers can surface.
 */
function readCassette(name: string): CassetteReadResult {
  const path = join(cassetteDir(), name);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const code = filesystemErrorCode(error);
    return code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unreadable", code, cause: error };
  }

  try {
    const parsed = JSON.parse(raw) as CassetteFile;
    if (parsed.version !== CASSETTE_VERSION || !Array.isArray(parsed.entries)) {
      return { kind: "malformed" };
    }
    return { kind: "file", file: parsed };
  } catch (error) {
    // Half-written or hand-edited — a broken cassette must not take the
    // dashboard down with it.
    return { kind: "malformed", cause: error };
  }
}

/** Errnos the cassette directory throws that name a deletable entry, not a bug. */
const KNOWN_UNREADABLE_CODES: Record<string, true> = {
  ENOENT: true,
  ELOOP: true,
  EACCES: true,
  EPERM: true,
};

/**
 * Why an entry could not be read, in the words the Settings panel prints.
 *
 * Prose rather than the errno: the developer's next step is deleting a named
 * file, and `ENOENT` is not what says so. The code still reaches the log,
 * where the detail belongs. An errno outside the set above lands on `default`,
 * and `reportUnreadable` logs that case at error rather than warn.
 */
function unreadableReason(code: string | null): string {
  switch (code) {
    case "ENOENT":
      return "it points at a file that is not there";
    case "ELOOP":
      return "its links point in a circle";
    case "EACCES":
    case "EPERM":
      return "its permissions do not allow a read";
    default:
      return "PayPal Emulator could not read it";
  }
}

/**
 * How the filesystem answers for each cassette name: a regular file with the
 * size, mtime and ctime the index signature is built from, or an entry this
 * module cannot read.
 *
 * One pass, shared by the Settings list AND the index signature, because the
 * two have to agree about what counts as a cassette. Before #254 they did
 * not: the entry the signature threw on was the entry the list dropped.
 */
type CassetteEntryStat =
  | {
      readable: true;
      name: string;
      size: number;
      mtimeMs: number;
      ctimeMs: number;
    }
  | {
      readable: false;
      name: string;
      reason: string;
      /** The errno, when the entry threw; null when it stat'd as a non-file. */
      code: string | null;
      cause: unknown;
    };

type UnreadableCassetteEntry = Extract<CassetteEntryStat, { readable: false }>;
type UnreadableCassetteRead = Extract<
  CassetteReadResult,
  { kind: "unreadable" }
>;

function unreadableReadEntry(
  name: string,
  read: UnreadableCassetteRead,
): UnreadableCassetteEntry {
  return {
    readable: false,
    name,
    reason: unreadableReason(read.code),
    code: read.code,
    cause: read.cause,
  };
}

function statCassettes(): CassetteEntryStat[] {
  const dir = cassetteDir();
  return cassetteNames().map((name) => {
    try {
      const stat = statSync(join(dir, name));
      if (!stat.isFile()) {
        return {
          readable: false,
          name,
          reason: stat.isDirectory()
            ? "it is a directory, not a file"
            : "it is not a regular file",
          code: null,
          cause: null,
        };
      }
      return {
        readable: true,
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      };
    } catch (error) {
      // Handled rather than swallowed: this name and reason become a row in
      // Settings and the header the proxy answers with, and the error itself
      // reaches the log (reportUnreadable) at warn for a recognized errno and
      // at error for one we do not (#254 review).
      const code = filesystemErrorCode(error);
      return {
        readable: false,
        name,
        reason: unreadableReason(code),
        code,
        cause: error,
      };
    }
  });
}

export async function listCassettes(): Promise<CassetteListing[]> {
  const listings: CassetteListing[] = [];
  for (const entry of statCassettes()) {
    if (!entry.readable) {
      listings.push({
        status: "unreadable",
        name: entry.name,
        reason: entry.reason,
      });
      continue;
    }
    const read = readCassette(entry.name);
    if (read.kind === "unreadable") {
      listings.push({
        status: "unreadable",
        name: entry.name,
        reason: unreadableReason(read.code),
      });
      continue;
    }
    // A deletion race or malformed content has no readable row. Unlike a
    // filesystem fault, neither one needs a Delete control surfaced by #254.
    if (read.kind !== "file") continue;
    listings.push({
      status: "readable",
      name: entry.name,
      entries: read.file.entries.length,
      bytes: entry.size,
      createdAt: read.file.createdAt,
      environment: read.file.environment,
    });
  }
  return listings.reverse();
}

/**
 * Delete one cassette. The name must be one this module writes — a path is
 * never trusted from the client, so `../../state.json` is refused rather than
 * resolved.
 */
export async function deleteCassette(name: string): Promise<boolean> {
  if (!isCassetteFileName(name)) return false;
  if (!cassetteNames().includes(name)) return false;
  rmSync(join(cassetteDir(), name), { force: true });
  index = null;
  return true;
}

// ─── Keys ────────────────────────────────────────────────────────────────────

/** A request as the proxy has it in hand: bytes, method, path, content type. */
export interface Exchange {
  method: string;
  /** Path + query string, e.g. "/v2/checkout/orders?page=1". */
  path: string;
  requestBytes: Uint8Array;
  contentType: string | null;
}

/**
 * A textual media type — decoded for the key and stored as text, so the
 * cassette holds the target's bytes. Everything else is hashed for the key
 * and stored base64. Same list the proxy's own log decode uses. A replayed
 * JSON answer is not byte-identical to the file: the proxy rebases its API
 * links on the way out (lib/proxy-links.ts, #1133), as it did when recording.
 */
function isTextual(contentType: string | null): boolean {
  const type = mediaTypeOf(contentType);
  return (
    type === "application/json" ||
    type === "application/x-www-form-urlencoded" ||
    type.endsWith("+json") ||
    type.startsWith("text/")
  );
}

/**
 * The match key for a request. Textual bodies are redacted and normalised;
 * anything else is keyed by digest, because two evidence uploads of the same
 * length are not the same request.
 */
export function keyFor(exchange: Exchange): string {
  const { method, path, requestBytes, contentType } = exchange;
  if (requestBytes.byteLength === 0) return cassetteKey({ method, path });
  if (!isTextual(contentType)) {
    return cassetteKey({
      method,
      path,
      bodyKey: `sha256:${createHash("sha256").update(requestBytes).digest("hex")}`,
    });
  }
  const { requestBody } = redactForStorage({
    path,
    requestBody: new TextDecoder().decode(requestBytes),
    responseBody: "",
  });
  return cassetteKey({
    method,
    path,
    bodyKey: normaliseBody(requestBody, contentType),
  });
}

// ─── Replay ──────────────────────────────────────────────────────────────────

/**
 * The loaded index, and the directory state it was built from. Replay runs on
 * every proxied request, and re-reading and re-parsing every cassette each time
 * would put the whole session's JSON through the parser per call. The signature
 * is name + size + mtime + ctime of every file, so an edit, permissions change,
 * added recording or delete all invalidate it.
 *
 * Each key holds the TAKES recorded under it, and `cursors` says how many of
 * each key's takes replay has already served (#283 item 3).
 */
let index: {
  signature: string;
  entries: Map<string, CassetteTakes>;
  /** Names `statCassettes` could not read, for the header and the log. */
  unreadable: string[];
} | null = null;

const globalForCursors = globalThis as unknown as {
  __paypalEmulatorCassetteCursors?: Map<string, number>;
};

/**
 * key → how many of its takes replay has already served.
 *
 * On globalThis, not in a module-level const, because a production build loads
 * this file TWICE: the proxy route resolves it through
 * `chunks/[turbopack]_runtime.js` and the Settings page (where
 * `updateCassetteMode` runs) through `chunks/ssr/[turbopack]_runtime.js`. A
 * per-module map means picking a mode in Settings clears the copy the route
 * never reads, so replay keeps serving the take it stopped on. Same reason
 * lib/emulator/auth.ts and lib/emulator/failures.ts hang their state here.
 * Unlike those, this map does NOT carry positions across a dev-server hot
 * reload: `index` above is a module-level let, so the re-evaluated instance
 * rebuilds the index on the first lookup and rewinds every key with it. That
 * is the right answer anyway, because a code change is a new run.
 *
 * Two moments rewind every key, and both call `cursors().clear()` directly:
 * the index reloading (a cassette was added, edited or deleted, so the cursor
 * no longer points at what it counted), and cassette mode being set, which is
 * how a developer or a test says the previous replay is over.
 *
 * Deliberately not persisted: a cassette is a recording of one session, and a
 * test run that restarts PayPal Emulator expects the poll to start at PENDING again
 * rather than resuming wherever the last run stopped.
 */
function cursors(): Map<string, number> {
  return (globalForCursors.__paypalEmulatorCassetteCursors ??= new Map());
}

/**
 * name + size + mtime + ctime of every readable cassette, and the name plus an
 * `unreadable` marker for every entry that could not be read. ctime catches a
 * permissions repair, which changes neither the file's size nor its mtime.
 *
 * #254: this used to `statSync` each entry with no catch, so one dangling
 * symlink threw ENOENT out of `findRecording` and every replay-mode request
 * answered 500. The fix does NOT drop the unreadable entry from the
 * signature: its NAME still goes in, and only its size, mtime and ctime, which
 * cannot be read, are left out, replaced by the literal `unreadable`. That is
 * the decision #254 asked to be stated, and the reason is the principle the
 * issue gave rather than a mechanical effect: the signature exists to detect
 * CHANGE, and an entry that cannot be read should not silently drop out of
 * it. One effect IS measured and tested, a link appearing beside an
 * already-loaded index (see the test of that name): under a dropped-name
 * signature nothing would change, so the stale index would never notice it.
 * No wider claim is made here; a fixed link, for instance, reloads under
 * either design, because the newly readable name enters the signature on its
 * own.
 * What the entry does NOT do is decide whether the readable recordings load:
 * it contributes no takes, so the others replay regardless. The name is
 * surfaced where a developer meets it: `unreadableCassettes` feeds the
 * proxy's `x-paypal-emulator-cassette-unreadable` header and `reportUnreadable` logs
 * the path to delete. Full decision record on issue #254.
 */
function directorySignature(entries: CassetteEntryStat[]): string {
  return entries
    .map((entry) =>
      entry.readable
        ? `${entry.name}:${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`
        : `${entry.name}:unreadable`,
    )
    .join("|");
}

/**
 * The log half of naming an unreadable entry. Level depends on the cause: a
 * recognized errno, or a stat that succeeded but was not a regular file,
 * `console.warn` because replay is degraded and handled; an errno this module
 * does not recognize goes to `console.error`, since an unknown filesystem
 * fault is not a benign "delete this file" case.
 *
 * Once per index LOAD, not once per request: the signature only changes when
 * the directory does, so a dangling symlink left in place says this once
 * rather than on every proxied call.
 */
function reportUnreadable(entries: CassetteEntryStat[]): void {
  for (const entry of entries) {
    if (entry.readable) continue;
    const message =
      `[paypal-emulator] cassette entry ${entry.name} could not be read: ` +
      `${entry.reason}. Replay is skipping it, so the recorded answers still ` +
      `serve. Delete it on Settings > Testing, or remove ` +
      `${join(cassetteDir(), entry.name)}.`;
    // A stat that SUCCEEDED but was not a regular file (cause null), or one
    // that threw a recognized errno, names a deletable entry: warn. An errno
    // we do not recognize is not that, so it goes to error for a human to
    // look at, still without failing the request (#254 review).
    if (entry.cause === null) {
      console.warn(message);
    } else if (entry.code !== null && KNOWN_UNREADABLE_CODES[entry.code]) {
      console.warn("%s", message, entry.cause);
    } else {
      console.error("%s", message, entry.cause);
    }
  }
}

/**
 * The cassette-directory entries the loaded index could not read.
 *
 * Read off the index rather than by stat-ing the directory again, so the
 * proxy can name them on a response without a second pass per request. Empty
 * until an index has been loaded, which in replay mode happens before any
 * answer is built.
 */
export function unreadableCassettes(): string[] {
  return index?.unreadable ?? [];
}

function loadIndex(): Map<string, CassetteTakes> {
  const stats = statCassettes();
  const signature = directorySignature(stats);
  if (index?.signature === signature) return index.entries;
  const files: CassetteFile[] = [];
  const unreadable = stats.filter(
    (entry): entry is UnreadableCassetteEntry => !entry.readable,
  );
  for (const entry of stats) {
    if (!entry.readable) continue;
    const read = readCassette(entry.name);
    if (read.kind === "file") {
      files.push(read.file);
    } else if (read.kind === "unreadable") {
      unreadable.push(unreadableReadEntry(entry.name, read));
    }
  }
  reportUnreadable(unreadable);
  const entries = indexEntries(files);
  index = {
    signature,
    entries,
    unreadable: unreadable.map((entry) => entry.name),
  };
  // The takes these cursors counted are gone: rewind with the index.
  cursors().clear();
  return entries;
}

/**
 * The next unserved take of this request, or null when nothing matches. A key
 * recorded once replays that one answer every time; a key recorded several
 * times replays its takes in order, and once they run out it keeps serving the
 * last one — which is what polling a real resource sees after it settles
 * (#283 item 3).
 */
export function findRecording(key: string): CassetteEntry | null {
  const takes = loadIndex().get(key);
  if (!takes) return null;
  const cursor = cursors();
  const served = cursor.get(key) ?? 0;
  // Clamped rather than allowed to run off the end, so the cursor of an
  // exhausted key stops growing however long the caller keeps polling.
  const position = Math.min(served, takes.length - 1);
  cursor.set(key, position + 1);
  // Takes are non-empty by construction (CassetteTakes), so the first one is
  // always there; the fallback is what the index signature asks for, not a
  // case replay can reach.
  return takes[position] ?? takes[0];
}

// ─── Record ──────────────────────────────────────────────────────────────────

export type RecordOutcome = "recorded" | "skipped-too-large";
export type CassetteHeaderValue =
  RecordOutcome | "replay" | "miss" | "error-malformed" | "error-recording";

/**
 * Appends are serialised through this chain: two proxied requests finishing at
 * once would otherwise read the same file, each add its own entry, and the
 * second write would drop the first.
 */
let writes: Promise<unknown> = Promise.resolve();

/** The response as the cassette stores it: text verbatim, anything else base64. */
function responseForStorage(
  path: string,
  bytes: Uint8Array,
  contentType: string | null,
): { body: string; encoding: "utf8" | "base64" } {
  if (!isTextual(contentType)) {
    return { body: Buffer.from(bytes).toString("base64"), encoding: "base64" };
  }
  const { responseBody } = redactForStorage({
    path,
    requestBody: "",
    responseBody: new TextDecoder().decode(bytes),
  });
  return { body: responseBody, encoding: "utf8" };
}

function appendEntry(
  name: string,
  entry: CassetteEntry,
  environment: CassetteFile["environment"],
) {
  const dir = cassetteDir();
  mkdirSync(dir, { recursive: true });
  const read = readCassette(name);
  if (read.kind === "unreadable") {
    throw new Error(
      `PayPal Emulator could not read cassette ${join(dir, name)}.`,
      {
        cause: read.cause,
      },
    );
  }
  if (read.kind === "malformed") {
    // A malformed session may still hold recoverable takes: refuse rather than
    // rewrite it with only this entry (#522).
    throw new MalformedCassetteError(
      `PayPal Emulator could not append to malformed cassette ${join(dir, name)}.`,
      "cause" in read ? { cause: read.cause } : undefined,
    );
  }
  const existing = read.kind === "file" ? read.file : null;
  const file: CassetteFile = existing ?? {
    version: CASSETTE_VERSION,
    createdAt: nowIso(),
    environment,
    entries: [],
  };
  // Every exchange is appended, including a repeat of a call already in this
  // file: a poll that answered PENDING then COMPLETED is two takes of one key,
  // and replay walks them in order (#283 item 3). A cassette recorded before
  // this change holds one entry per key, which reads back as a length-one
  // sequence, so nothing on disk needs migrating.
  file.entries.push(entry);
  // Atomic write: a direct writeFileSync over the target leaves a truncated,
  // no-longer-parseable file if the process dies mid-write (crash, full disk,
  // SIGKILL), and the whole cassette is lost. Write a fresh file first, then
  // rename it over the target — rename is atomic, so a reader sees either the
  // old file or the new one, never a fragment. The tmp lives in the SAME
  // directory as the target because a rename across filesystems is not atomic.
  // This is the crash story, NOT the concurrency story: the promise chain in
  // `writes` (see recordExchange) is what orders concurrent appends, and it
  // stays exactly as it is. Same shape as lib/state-store.ts's writeState and
  // lib/emulator/cert.ts's generateBundle.
  //
  // The tmp name is unique per call, and the collision it rules out is a
  // CROSS-PROCESS one: `writes` (see recordExchange) already orders this
  // process's appends, but two PayPal Emulator instances sharing a data directory (two
  // `next dev` on one checkout) cannot see each other's chain, so a fixed
  // `<name>.tmp` would let them truncate each other's half-written file and
  // rename the fragment over the cassette. lib/state-store.ts's writeState
  // names the same collision for state.json.
  const target = join(dir, name);
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
    renameSync(tmp, target);
  } catch (err) {
    // Never leave the fragment behind, and let the error surface: a swallowed
    // failure would report a recording that never landed.
    rmSync(tmp, { force: true });
    throw new Error(`PayPal Emulator could not write cassette ${target}.`, {
      cause: err,
    });
  }
  index = null;
}

/**
 * Append one exchange to the open session's cassette. Called after the target
 * answered, so the caller has the real status, headers and bytes.
 */
export async function recordExchange(input: {
  exchange: Exchange;
  key: string;
  status: number;
  headers: Record<string, string>;
  responseBytes: Uint8Array;
  responseContentType: string | null;
  /** Which account the session is recorded against. Sandbox is the only one. */
  environment: CassetteFile["environment"];
}): Promise<RecordOutcome> {
  // Record mode with an unusable session — the config was cleared or edited by
  // hand — opens a FRESH cassette rather than dropping the exchange: neither
  // whatever file this millisecond's name lands on, nor a path the module would
  // never write ("../state.json" is not a cassette). Resolved in one step, not
  // by calling back into this function: openSession is the only other source
  // of names, and two functions each deferring to the other is a loop, not a
  // recovery.
  const open = await currentSession();
  const name = open && isCassetteFileName(open) ? open : await openSession();
  if (
    input.responseBytes.byteLength > MAX_CASSETTE_BODY_BYTES ||
    input.exchange.requestBytes.byteLength > MAX_CASSETTE_BODY_BYTES
  ) {
    return "skipped-too-large";
  }
  const stored = responseForStorage(
    input.exchange.path,
    input.responseBytes,
    input.responseContentType,
  );
  const entry: CassetteEntry = {
    key: input.key,
    method: input.exchange.method.toUpperCase(),
    path: input.exchange.path,
    status: input.status,
    headers: input.headers,
    body: stored.body,
    encoding: stored.encoding,
    recordedAt: nowIso(),
  };
  // One failed append must not poison the chain: `writes` is what every later
  // recording queues behind, so parking a rejected promise there would turn a
  // single disk error into a session that can never record again. The caller
  // still sees the failure, because that is the promise awaited here.
  const append = writes.then(() => appendEntry(name, entry, input.environment));
  writes = append.catch(() => undefined);
  await append;
  return "recorded";
}

// ─── Settings ────────────────────────────────────────────────────────────────

/** Everything the Settings section renders, in one read. */
export async function cassetteSettings(): Promise<{
  mode: CassetteMode;
  strict: boolean;
  session: string | null;
  cassettes: CassetteListing[];
}> {
  const [mode, strict, session, cassettes] = await Promise.all([
    getCassetteMode(),
    isStrictReplay(),
    currentSession(),
    listCassettes(),
  ]);
  return { mode, strict, session, cassettes };
}
