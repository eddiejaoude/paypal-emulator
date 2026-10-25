#!/usr/bin/env node
/**
 * openapi-drift — is the pinned PayPal OpenAPI snapshot still what upstream
 * `main` serves?
 *
 *   npm run paypal:drift
 *
 * A FRESHNESS check, and deliberately not an integrity one. `npm run
 * paypal:check` proves the committed slices are what the
 * pinned commit generates; it cannot notice that PayPal has published a new
 * required field since. This script answers the other half, and the two claims
 * stay separate on purpose: one is byte-exact against the pin (it downloads the
 * pinned documents, so it needs the network too, but its reference side never
 * moves, because `SPEC_COMMIT` names an immutable commit), the other reads
 * upstream `main` and can only ever speak for the moment it ran (#338, #1082).
 *
 * It never writes a slice, never bumps the pin, and never regenerates
 * anything. A refresh is a reviewed product change — a newly `required` field
 * becomes a 400 for everyone using the emulator — so the most this may do is
 * name what moved.
 *
 * ─── What it compares ───────────────────────────────────────────────────────
 *
 * The ten documents PayPal Emulator actually consumes, one by one, NOT the upstream
 * repository's commit. Upstream carries thirteen documents under `openapi/`
 * and a docs-only or unrelated-API commit must not report emulator drift.
 *
 * The comparison is on git blob object ids, which is what makes a per-push
 * check affordable: one `git/trees?recursive=1` request carries the blob id of
 * every document in ~7 kB, where downloading the ten documents to hash them
 * is ~3.0 MB (checkout_orders_v2.json alone is ~950 kB). The pinned side of
 * the comparison is `lib/emulator/openapi/specs/upstream.json`, written by
 * scripts/vendor-openapi.mjs during the same pass that writes the slices, so
 * the baseline cannot disagree with the slices it describes.
 *
 * Blob ids are computed, not trusted: `sha1("blob " + length + "\0" + bytes)`
 * is git's own object id, so the record is verifiable against upstream with no
 * second source of truth and no `git` binary involved.
 *
 * ─── What it does about a mixed snapshot ────────────────────────────────────
 *
 * `main` is resolved to an immutable 40-character SHA once, and the tree is
 * then read AT that SHA. Reading the ref and the documents independently would
 * let an upstream push land between the two requests and report a snapshot
 * that never existed.
 *
 * ─── Exit codes, because "it failed" is two different facts ─────────────────
 *
 *   0  the ten documents upstream `main` serves are the ones we pinned
 *   1  drift: at least one of them changed or is gone, each named
 *   2  upstream could not be read (offline, timeout, rate limit, truncated
 *      tree) — nothing is known, which is NOT the same as "no drift"
 *
 * `.husky/pre-push` treats 1 and 2 as notes rather than refusals, and says
 * why there; a scheduled Action treats 1 as a failure. Same script, two
 * severities, one answer.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ─── Configuration ──────────────────────────────────────────────────────────

/** PayPal's official OpenAPI repository, and the branch that is its truth. */
export const UPSTREAM_REPO = "paypal/paypal-rest-api-specifications";
export const UPSTREAM_BRANCH = "main";

/** Where upstream keeps the documents, as a prefix on every tree path. */
const UPSTREAM_DIR = "openapi/";

const API = "https://api.github.com";

/**
 * A bounded wait, so a hook cannot hang on a stalled socket. Ten seconds is
 * far past the measured cost of both requests (~7.4 kB in ~0.5s) and
 * still short enough that a dead network reads as "unknown" quickly.
 */
const TIMEOUT_MS = 10_000;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The pinned side of the comparison, written by scripts/vendor-openapi.mjs. */
export const RECORD = join(
  ROOT,
  "lib",
  "emulator",
  "openapi",
  "specs",
  "upstream.json",
);

/**
 * The last successful answer, and the reason it is not tracked: it is a local
 * observation, not a property of the commit. Two consequences shaped the
 * choice. `.husky/pre-push:140` refuses a push while a TRACKED file is dirty,
 * so a stamp written inside the gate would refuse the NEXT push. And a
 * timestamp in git would conflict on every branch for no reader's benefit.
 *
 * Its one job: when upstream cannot be read, the note says how old the last
 * real answer is instead of going quiet. A detector that stops detecting in
 * silence is the failure this whole check exists to prevent.
 */
export const STAMP = join(ROOT, ".cache", "openapi-drift.json");

// ─── The comparison ─────────────────────────────────────────────────────────

/**
 * Git's object id for a blob holding `bytes`, which is what the trees API
 * reports per file: sha1 over the header `blob <length>\0` and the content.
 */
export function blobSha(bytes) {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return createHash("sha1")
    .update(Buffer.from(`blob ${body.length}\0`, "latin1"))
    .update(body)
    .digest("hex");
}

/**
 * The pinned documents against the blob ids upstream serves.
 *
 * `tree` is a `path -> blob id` map of everything under `openapi/`. Absent is
 * reported separately from changed: a document that disappeared upstream is a
 * different conversation (an API retired, a file renamed) from one that was
 * edited, and a single "changed" bucket would hide it.
 */
export function compare(record, tree) {
  const changed = [];
  const missing = [];
  const current = [];
  for (const [file, pinned] of Object.entries(record.documents)) {
    const upstream = tree[`${UPSTREAM_DIR}${file}`];
    if (!upstream) missing.push(file);
    else if (upstream !== pinned) changed.push({ file, pinned, upstream });
    else current.push(file);
  }
  return { changed, missing, current };
}

// ─── Upstream ───────────────────────────────────────────────────────────────

/** A byte count a human reads: bytes under 1 kB, kilobytes above it. */
export function size(bytes) {
  return bytes < 1024
    ? `${bytes} bytes`
    : `${(bytes / 1024).toFixed(1)} kB (${bytes.toLocaleString("en-US")} bytes)`;
}

/**
 * Where a run reports its progress, and what it has spent doing it.
 *
 * One object rather than a `log` parameter and a byte counter threaded
 * separately: the running total is only meaningful next to the lines that
 * produced it, and two parameters that must be passed together are one
 * parameter somebody forgets.
 */
function reporter(log = () => {}) {
  return { log, bytes: 0 };
}

/**
 * A GitHub API read that fails loudly rather than returning half an answer,
 * and says what it cost.
 *
 * The size and the elapsed time are traced because they are the claim this
 * whole design rests on: one tree request instead of ~3.0 MB of documents. A
 * number printed by the run is a number nobody has to take on trust.
 */
async function api(fetchImpl, path, env, report) {
  const token = env.GITHUB_TOKEN;
  const started = Date.now();
  const response = await fetchImpl(`${API}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      // Sent so a rate-limited or blocked request is attributable to this
      // script rather than to "some node process" in a support ticket.
      "user-agent": "paypal-dev-studio openapi-drift",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    // The two that are worth naming: unauthenticated reads are 60 per hour per
    // IP, and a 403/429 there is a quota, not a bug in the request.
    const remaining = response.headers.get("x-ratelimit-remaining");
    const rate =
      remaining === "0"
        ? " (GitHub API rate limit exhausted for this IP; set GITHUB_TOKEN to raise it)"
        : "";
    throw new Error(`GET ${path} -> ${response.status}${rate}`);
  }
  const body = await response.text();
  const bytes = Buffer.byteLength(body);
  report.bytes += bytes;
  report.log(
    `GET ${path}${token ? " (authenticated)" : ""} -> ${response.status}, ` +
      `${size(bytes)}, ${Date.now() - started} ms`,
  );
  return JSON.parse(body);
}

/** `main` as an immutable 40-character SHA, or a refusal to guess. */
export async function resolveBranch(fetchImpl, env, report = reporter()) {
  report.log(`step 1/3  resolve ${UPSTREAM_BRANCH} to an immutable commit`);
  const ref = await api(
    fetchImpl,
    `/repos/${UPSTREAM_REPO}/git/ref/heads/${UPSTREAM_BRANCH}`,
    env,
    report,
  );
  const sha = ref?.object?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(
      `${UPSTREAM_REPO}@${UPSTREAM_BRANCH} did not resolve to a 40-character SHA (got ${JSON.stringify(sha)})`,
    );
  }
  report.log(`${UPSTREAM_BRANCH} is ${sha} (40 hex characters, validated)`);
  return sha;
}

/**
 * Every `openapi/` blob at `commit`, as `path -> blob id`.
 *
 * `truncated` is an error rather than a partial answer: the API caps a tree
 * response, and a missing entry would read as "this document was removed
 * upstream". Upstream holds 27 entries against a 100,000 cap, so this is a
 * guard against the day that changes, not a live concern.
 */
export async function upstreamTree(
  fetchImpl,
  commit,
  env,
  report = reporter(),
) {
  report.log(
    `step 2/3  read the ${UPSTREAM_DIR} tree AT ${commit.slice(0, 8)}, never at ${UPSTREAM_BRANCH}`,
  );
  const tree = await api(
    fetchImpl,
    `/repos/${UPSTREAM_REPO}/git/trees/${commit}?recursive=1`,
    env,
    report,
  );
  if (tree?.truncated) {
    throw new Error(
      `the tree at ${commit} came back truncated, so a missing document cannot be told from a removed one`,
    );
  }
  // A response with no entries at all is a shape this code does not
  // understand; a response with entries but nothing under `openapi/` is the
  // largest drift there is. Telling them apart matters: the first is "could
  // not be read" and the second is "every document we pin is gone", and the
  // earlier version of this guard reported the second as the first (review of
  // #406).
  if (!Array.isArray(tree?.tree) || tree.tree.length === 0) {
    throw new Error(`the tree at ${commit} came back with no entries`);
  }
  const out = {};
  for (const entry of tree.tree) {
    if (entry.type === "blob" && entry.path.startsWith(UPSTREAM_DIR)) {
      out[entry.path] = entry.sha;
    }
  }
  report.log(
    `${Object.keys(out).length} documents under ${UPSTREAM_DIR}, tree not truncated, ${size(report.bytes)} read in total`,
  );
  return out;
}

// ─── The local stamp ────────────────────────────────────────────────────────

/**
 * The last successful answer, or null.
 *
 * Validated, not merely parsed: the only reader is the message printed when
 * upstream cannot be reached, and a stamp that parses without
 * `upstreamCommit` or `drift` used to throw a TypeError from inside that
 * error path — turning "I could not look" into a crash, which the hook then
 * reports as drift (review of #406).
 */
function readStamp(path) {
  if (!path || !existsSync(path)) return null;
  let stamp;
  try {
    stamp = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // A corrupt cache is not a reason to fail a freshness check. It is
    // overwritten by the next successful run.
    return null;
  }
  return typeof stamp?.checkedAt === "string" &&
    typeof stamp.upstreamCommit === "string" &&
    Array.isArray(stamp.drift)
    ? stamp
    : null;
}

function writeStamp(path, stamp) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(stamp, null, 2)}\n`);
}

/** "3 days ago", or null when there is no previous answer to be old. */
function ageOf(stamp, now) {
  const then = Date.parse(stamp?.checkedAt ?? "");
  if (Number.isNaN(then)) return null;
  // Floor, not round: a 30-minute-old answer read as "1 hour ago" overstates
  // how much is known, and this number exists to say how little is.
  const hours = Math.max(0, Math.floor((now - then) / 3_600_000));
  if (hours < 1) return "under an hour ago";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} days ago`;
}

// ─── Run ────────────────────────────────────────────────────────────────────

/**
 * The pinned baseline: upstream's commit, and the blob id of each document
 * PayPal Emulator consumes at it.
 *
 * @typedef {{ repository?: string, commit: string, documents: Record<string, string> }} PinRecord
 */

/**
 * The whole check, with its world injected so the tests can drive it without a
 * network and without touching a real cache file (`stampPath: null`).
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   env?: Record<string, string | undefined>,
 *   now?: number,
 *   out?: (line: string) => void,
 *   err?: (line: string) => void,
 *   record?: PinRecord,
 *   stampPath?: string | null,
 *   color?: boolean,
 * }} [world]
 * @returns {Promise<0 | 1 | 2>} 0 current, 1 drift, 2 upstream unreadable
 */
export async function run({
  fetchImpl = fetch,
  env = process.env,
  now = Date.now(),
  out = console.log,
  err = console.error,
  record = JSON.parse(readFileSync(RECORD, "utf8")),
  stampPath = STAMP,
  color = Boolean(process.stderr.isTTY) && !env.NO_COLOR,
} = {}) {
  const pinned = record.commit;
  const files = Object.keys(record.documents);
  // Progress goes to stderr, where progress goes: `out` is left carrying the
  // verdict alone, so `node scripts/openapi-drift.mjs >/dev/null` still shows
  // the work and a caller reading stdout still gets one line.
  const trace = (line) =>
    err(line.startsWith("step") ? `  ${line}` : `          ${line}`);

  err(
    `openapi-drift: ${UPSTREAM_REPO}, ${files.length} documents pinned at ${pinned.slice(0, 8)}`,
  );

  // The baseline says which repository it describes, so it is checked against
  // the one this script reads. Without this the field is decoration, and a
  // record generated against some other fork would be compared, confidently,
  // against PayPal's tree (review of #406).
  if (record.repository && record.repository !== UPSTREAM_REPO) {
    err(
      `openapi-drift: the baseline describes ${record.repository}, but this check reads ${UPSTREAM_REPO}. Freshness is UNKNOWN, not current.`,
    );
    return 2;
  }

  const report = reporter(trace);
  let upstreamCommit;
  let tree;
  try {
    upstreamCommit = await resolveBranch(fetchImpl, env, report);
    tree = await upstreamTree(fetchImpl, upstreamCommit, env, report);
  } catch (cause) {
    const stamp = readStamp(stampPath);
    const age = ageOf(stamp, now);
    err(
      `openapi-drift: could not read ${UPSTREAM_REPO}@${UPSTREAM_BRANCH}: ${cause.message}`,
    );
    err(
      age
        ? `openapi-drift: freshness is UNKNOWN, not current. Last successful check was ${age} (upstream ${stamp.upstreamCommit.slice(0, 8)}, ${stamp.drift.length === 0 ? "no drift" : `drift in ${stamp.drift.join(", ")}`}).`
        : "openapi-drift: freshness is UNKNOWN, not current. This machine has no previous successful check.",
    );
    return 2;
  }

  trace("step 3/3  compare git blob ids, document by document");
  const { changed, missing, current } = compare(record, tree);
  // The documents upstream carries that PayPal Emulator does not consume. Listed, not
  // counted: this is the constraint that makes the check one on the emulator
  // rather than on upstream's commit log, and "3 ignored" asks the reader to
  // take on trust which three.
  const theirs = Object.keys(tree)
    .map((path) => path.slice(UPSTREAM_DIR.length))
    .filter((file) => !files.includes(file));
  // One column width for both lists, so the ids line up down the whole block.
  const column = Math.max(...[...files, ...theirs].map((file) => file.length));
  // Every pinned document gets a line, in the order the generator vendored
  // them: "ten documents were checked" is a claim, and this is the evidence
  // for it. A silent pass and a pass that skipped a document look identical
  // otherwise.
  for (const file of files) {
    const drifted = changed.find((one) => one.file === file);
    if (drifted) {
      trace(
        `CHANGED  ${file.padEnd(column)}  ${drifted.pinned.slice(0, 8)} -> ${drifted.upstream.slice(0, 8)}`,
      );
    } else if (missing.includes(file)) {
      trace(
        `GONE     ${file.padEnd(column)}  ${record.documents[file].slice(0, 8)} -> no longer under ${UPSTREAM_DIR}`,
      );
    } else {
      trace(
        `ok       ${file.padEnd(column)}  ${record.documents[file].slice(0, 8)}`,
      );
    }
  }
  for (const file of theirs) {
    trace(
      `ignored  ${file.padEnd(column)}  ${tree[`${UPSTREAM_DIR}${file}`].slice(0, 8)}  not consumed by PayPal Emulator`,
    );
  }

  // The tally, because a reader should not have to count the lines above to
  // learn whether all ten were answered for. Tick or cross, then the score,
  // then what the score is made of.
  //
  // Coloured only when stderr is a terminal and NO_COLOR is unset: a green
  // tick earns its place in a five-minute hook log and an escape sequence
  // earns nothing in a redirected file or an Actions annotation.
  const clean = changed.length + missing.length === 0;
  const glyph = clean ? "\u2713" : "\u2717";
  const mark = color ? `\u001b[${clean ? 32 : 31}m${glyph}\u001b[0m` : glyph;
  trace(
    `${mark} ${current.length}/${files.length} pinned documents are what ${UPSTREAM_BRANCH} serves` +
      (clean
        ? `, ${theirs.length} ignored`
        : `: ${changed.length} changed, ${missing.length} gone`),
  );

  const drift = [...changed.map((one) => one.file), ...missing];
  writeStamp(stampPath, {
    $comment:
      "Local record of the last successful upstream check (scripts/openapi-drift.mjs). Not tracked: it describes this machine, not the commit.",
    checkedAt: new Date(now).toISOString(),
    pinnedCommit: pinned,
    upstreamCommit,
    drift,
  });

  if (drift.length === 0) {
    out(
      pinned === upstreamCommit
        ? `openapi-drift: current. ${current.length} documents pinned at ${pinned.slice(0, 8)}, which is ${UPSTREAM_BRANCH}.`
        : // The interesting case, and the reason this compares documents
          // rather than commits: upstream moved, and none of it was ours.
          `openapi-drift: current. ${UPSTREAM_BRANCH} is ${upstreamCommit.slice(0, 8)} and we pin ${pinned.slice(0, 8)}, but all ${current.length} documents PayPal Emulator consumes are byte-identical.`,
    );
    return 0;
  }

  err(
    `openapi-drift: DRIFT. ${drift.length} of ${drift.length + current.length} pinned documents differ from ${UPSTREAM_REPO}@${upstreamCommit.slice(0, 8)} (named above).`,
  );
  err(
    `openapi-drift: the emulator still validates against ${pinned.slice(0, 8)}. Refreshing the pin is a reviewed change: see "Refreshing the pinned PayPal documents" in CONTRIBUTING.md.`,
  );
  return 1;
}

/**
 * The command's answer: `run()`, plus the rule that anything this code did not
 * compute is exit 2.
 *
 * The catch is load-bearing, not defensive decoration: node exits 1 on an
 * uncaught rejection, and 1 is the code that means DRIFT. An unreadable
 * baseline, or any other crash, would have been reported by .husky/pre-push as
 * "the pinned PayPal documents are behind upstream" (review of #406).
 *
 * @param {Parameters<typeof run>[0] & { err?: (line: string) => void }} [world]
 * @returns {Promise<0 | 1 | 2>}
 */
export async function cli(world = {}) {
  const err = world.err ?? console.error;
  try {
    return await run(world);
  } catch (cause) {
    err(
      `openapi-drift: crashed before it could answer: ${cause?.stack ?? cause}`,
    );
    err(
      "openapi-drift: freshness is UNKNOWN, not current, and this is not drift.",
    );
    return 2;
  }
}

// A CLI when it is run, a module when it is imported. `process.argv[1]` is the
// script node was handed, so a `node scripts/openapi-drift.mjs` from any cwd
// matches and an import from a test never does.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(await cli());
}
