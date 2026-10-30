/**
 * Cassettes — the recording proxy's record/replay format and matching rules.
 *
 * A cassette is one file of recorded exchanges. Recording writes it while
 * PayPal Emulator is pointed at real PayPal (sandbox); replaying serves it back offline,
 * so a session captured against *your* account's real response shapes becomes a
 * deterministic offline fixture.
 *
 * This module is the pure half: the key normaliser, the file shape, and the
 * documented miss error. It imports nothing — not even a Node built-in — so the
 * Settings client component can share the mode vocabulary with the server.
 * Everything that touches disk, config or credentials lives in
 * lib/cassette-store.ts.
 */

/** Off, recording (sandbox), or replaying (offline). */
export const CASSETTE_MODES = ["off", "record", "replay"] as const;

export type CassetteMode = (typeof CASSETTE_MODES)[number];

export function isCassetteMode(value: string): value is CassetteMode {
  return (CASSETTE_MODES as readonly string[]).includes(value);
}

/** Bumped whenever a stored field changes meaning; older files are refused. */
export const CASSETTE_VERSION = 1;

/**
 * One recorded exchange. The response is stored as the target sent it —
 * `utf8` keeps a textual body byte-for-byte, `base64` carries anything else
 * (a QR-code PNG) without a lossy decode.
 */
export interface CassetteEntry {
  /** The match key — see {@link cassetteKey}. */
  key: string;
  /** Method and path, kept alongside the key so a file reads as a session. */
  method: string;
  path: string;
  status: number;
  /** The response headers worth replaying (content-type, debug id, …). */
  headers: Record<string, string>;
  body: string;
  encoding: "utf8" | "base64";
  recordedAt: string;
}

export interface CassetteFile {
  version: number;
  createdAt: string;
  /**
   * The account the session was recorded against. Only ever "sandbox": a
   * cassette is worth having because it holds PayPal's own answers, so the
   * proxy never records an emulator exchange (app/api/paypal/[...path]).
   * Read back as a plain string in lib/cassette-store.ts — a file written by
   * an older PayPal Emulator is untrusted JSON, not a value this union can promise.
   */
  environment: "sandbox";
  entries: CassetteEntry[];
}

/**
 * A cassette miss under strict replay.
 *
 * 599 is deliberately outside every status PayPal returns: an unrecorded call
 * in a CI run must be unmistakably PayPal Emulator's refusal, never something an
 * integration could confuse with an upstream answer or retry as a 5xx.
 */
export const CASSETTE_MISS_STATUS = 599;

export const CASSETTE_MISS_NAME = "PAYPAL_EMULATOR_CASSETTE_MISS";

/** The documented strict-miss body. Shaped like a PayPal error, PayPal Emulator-named. */
export function cassetteMissBody(exchange: {
  method: string;
  path: string;
  key: string;
}): {
  name: string;
  message: string;
  details: Array<{ issue: string; field: string; value: string }>;
} {
  return {
    name: CASSETTE_MISS_NAME,
    message:
      `No cassette entry for ${exchange.method} ${exchange.path}. Strict ` +
      `replay is on, so PayPal Emulator refused instead of falling through to the ` +
      `emulator. Record this call, or turn strict replay off.`,
    details: [{ issue: "CASSETTE_MISS", field: "key", value: exchange.key }],
  };
}

/**
 * JSON with object keys in sorted order at every depth, so two bodies that
 * differ only in serialisation order produce one key. Arrays keep their order:
 * `purchase_units[0]` is not `purchase_units[1]`.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(",")}}`;
}

/**
 * Request fields that carry the clock rather than a decision.
 *
 * A client stamps these fresh on every run, so keying on them would make every
 * replay a miss. Everything else stays in the key — including `start_time`,
 * `next_billing_time` and invoice dates, which are choices the caller made and
 * change what the response should be.
 */
const CLOCK_KEYS: Record<string, true> = {
  create_time: true,
  update_time: true,
  request_time: true,
  transmission_time: true,
  time_stamp: true,
};

/** What a normalised clock value reads as in a key. */
export const NORMALISED_TIME = "<time>";

/** ISO-8601 instant, as PayPal writes them. */
const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function normaliseClock(value: unknown, key: string | null): unknown {
  if (Array.isArray(value)) return value.map((v) => normaliseClock(v, key));
  if (value !== null && typeof value === "object") {
    // Object.fromEntries defines own properties, so a parsed `__proto__`
    // field stays data; `out[k] = …` would hit Object.prototype's setter and
    // drop it, and two bodies differing only there would share one key.
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        normaliseClock(v, k),
      ]),
    );
  }
  // Own keys only: CLOCK_KEYS is an object literal, so a key named
  // `constructor` would find Object's member and pass for a clock field.
  if (
    key !== null &&
    Object.hasOwn(CLOCK_KEYS, key) &&
    typeof value === "string" &&
    ISO_INSTANT.test(value)
  ) {
    return NORMALISED_TIME;
  }
  return value;
}

/** The media type alone: "application/json; charset=utf-8" → "application/json". */
export function mediaTypeOf(contentType: string | null | undefined): string {
  return (contentType?.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * The request body as the key sees it.
 *
 * - JSON: parsed, clock fields normalised, re-serialised with sorted keys.
 *   Ids are kept — a capture of order A must never match a capture of order B.
 * - Form-encoded: pairs sorted.
 * - Any other text: passed through with surrounding whitespace trimmed.
 * - Unparseable JSON: treated as text, so a broken body still keys stably.
 *
 * The caller passes the body it already REDACTED (lib/cassette-store), so a
 * key can never carry a credential and record/replay agree on the same bytes.
 */
export function normaliseBody(
  body: string,
  contentType?: string | null,
): string {
  if (body === "") return "";
  const type = mediaTypeOf(contentType);
  if (type === "application/json" || type.endsWith("+json")) {
    try {
      return stableStringify(normaliseClock(JSON.parse(body), null));
    } catch {
      return body.trim();
    }
  }
  // Form pairs sorted by name then value. Split by hand rather than through
  // URLSearchParams so every pair keeps the exact bytes the caller sent.
  if (type === "application/x-www-form-urlencoded") {
    return body.trim().split("&").filter(Boolean).sort().join("&");
  }
  return body.trim();
}

/**
 * Query parameters sorted by name then value, so `?a=1&b=2` and `?b=2&a=1`
 * are one key. Values are kept verbatim.
 */
function normalisePath(path: string): string {
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  const cut = withSlash.indexOf("?");
  if (cut === -1) return withSlash;
  const pairs = withSlash
    .slice(cut + 1)
    .split("&")
    .filter((pair) => pair !== "")
    .sort();
  const base = withSlash.slice(0, cut);
  return pairs.length === 0 ? base : `${base}?${pairs.join("&")}`;
}

/**
 * The match key: method, path (query sorted), and the normalised body.
 *
 * Readable on purpose — it is what a strict miss reports and what a developer
 * greps a cassette file for. Headers are NOT part of it: the Authorization
 * value and `PayPal-Request-Id` change on every run, so keying on them would
 * make every replay a miss.
 */
export function cassetteKey(exchange: {
  method: string;
  /** Path + query string, as the proxy received it. */
  path: string;
  /**
   * {@link normaliseBody} output, or a `sha256:<hex>` digest when the body was
   * not text (lib/cassette-store hashes those — this module stays importless).
   */
  bodyKey?: string;
}): string {
  const body = exchange.bodyKey ?? "";
  return `${exchange.method.toUpperCase()} ${normalisePath(exchange.path)}${
    body === "" ? "" : ` ${body}`
  }`;
}

/**
 * The name an instant asks for: colons and dots replaced so it is a legal name
 * on every filesystem. Two sessions in one millisecond ask for the same name,
 * so a session opens through `freeCassetteFileName` rather than this.
 */
export function cassetteFileName(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[:.]/g, "-")}.json`;
}

/**
 * How many sessions one millisecond may carry. Reaching it means something is
 * looping on record, not that two calls raced, so it is refused rather than
 * papered over.
 */
export const MAX_SESSIONS_PER_INSTANT = 1000;

/**
 * A name is only usable if this module can read it back: `listCassettes`
 * filters the directory through `isCassetteFileName`, and the store refuses a
 * session name that fails it. A suffix that broke the shape would make a
 * recording invisible, so the shape is checked where the name is minted rather
 * than left for a caller to discover.
 */
function accepted(name: string): string {
  if (!isCassetteFileName(name)) {
    throw new Error(`Not a cassette name this module can read back: ${name}`);
  }
  return name;
}

/**
 * A name for this session that nothing has claimed yet. The millisecond alone
 * is not unique: toggling record off and on inside one tick mints one name
 * twice, and the second session then appends to the first session's file
 * (#206). `taken` answers for a candidate — a cassette already on disk, or the
 * name the previous session used — and the first free candidate wins.
 *
 * The instant stays the PREFIX, so `listCassettes` still orders by name. The
 * suffix is `_NNN`: `_` (0x5F) sorts after the `.` of the unsuffixed name and
 * the zero padding sorts numerically, so newest-first holds within one
 * millisecond too; `_` and digits are `\w`, so `isCassetteFileName` keeps
 * recognising the name.
 *
 * Throws rather than returning a name `taken` refused: a session that quietly
 * appends to another session's cassette is the bug this exists to close.
 */
export function freeCassetteFileName(
  taken: (name: string) => boolean,
  now: Date = new Date(),
): string {
  const first = cassetteFileName(now);
  if (!taken(first)) return accepted(first);
  const stem = first.slice(0, -".json".length);
  for (let n = 1; n < MAX_SESSIONS_PER_INSTANT; n += 1) {
    const candidate = `${stem}_${String(n).padStart(3, "0")}.json`;
    if (!taken(candidate)) return accepted(candidate);
  }
  throw new Error(
    `No free cassette name for ${stem}: ${MAX_SESSIONS_PER_INSTANT} are taken`,
  );
}

/** A file name this module wrote — the shape `listCassettes` will accept. */
export function isCassetteFileName(name: string): boolean {
  return /^[\w-]+\.json$/.test(name);
}

/**
 * The takes recorded under one key, oldest first. Non-empty by construction:
 * a key exists in the index only because an entry created it, so replay never
 * has to answer "what does an empty sequence serve".
 */
export type CassetteTakes = [CassetteEntry, ...CassetteEntry[]];

/**
 * Every entry across the given cassettes, keyed for lookup, each key carrying
 * the takes recorded under it in the order the session appended them: a polled
 * GET that answered PENDING, PENDING, then COMPLETED is three entries under
 * one key, and replay walks them in turn (#283 item 3).
 *
 * A later file REPLACES an earlier file's takes for a key rather than
 * extending them. The order is the caller's: `loadIndex` in
 * lib/cassette-store.ts reads the files `cassetteNames()` lists, and that is a
 * plain sort of names which start with the recording instant, so they arrive
 * oldest-first. Re-recording a call therefore supersedes the older take
 * instead of making replay serve the previous session's answers before this
 * one's, and later file still wins for the first entry, which is the selection
 * order cassettes have always had.
 * Replacement is per key, so a file that never recorded a call leaves that
 * call's earlier takes alone.
 */
export function indexEntries(
  files: CassetteFile[],
): Map<string, CassetteTakes> {
  const index = new Map<string, CassetteTakes>();
  for (const file of files) {
    // Keys this file has already opened takes for. Without it the second entry
    // of a key would append to the PREVIOUS file's takes instead of replacing
    // them.
    const opened = new Set<string>();
    for (const entry of file.entries) {
      const takes = opened.has(entry.key) ? index.get(entry.key) : undefined;
      if (takes) {
        takes.push(entry);
        continue;
      }
      index.set(entry.key, [entry]);
      opened.add(entry.key);
    }
  }
  return index;
}
