/**
 * Wipe a PayPal Emulator data dir before a server boots, and optionally seed it with a
 * credential profile.
 *
 * Both halves have to happen HERE, in the webServer command, rather than in
 * globalSetup: Playwright boots web servers before globalSetup runs, and
 * deleting the SQLite file under a live connection poisons every later write
 * (SQLITE_READONLY_DBMOVED).
 *
 * The seed is where a credential lives: a credential comes from a stored
 * profile and from nowhere else, so a "credentialed" server is one whose
 * `state.json` holds one profile — and a server that is NOT given one boots
 * into the first-run wizard, which is how every spec on it would fail with an
 * unexpected redirect to /setup.
 *
 *   node e2e/support/reset-data-dir.mjs <dataDir> [clientId] [secret]
 *
 * With no pair, the dir is left empty: zero profiles, no data source chosen.
 * Combine that with PAYPAL_EMULATOR_OFFLINE=1 for an offline server, or leave it unset
 * for the one server whose subject IS the first-run gate.
 *
 * The wipe is a recursive delete, so it only ever deletes one of the server
 * directories e2e/support/data-dirs.mjs assigns under `.paypal-emulator-e2e/` (#830).
 * Everything else is refused before anything is removed: the developer's
 * `.paypal-emulator/` and anything in it, the repository root, `.paypal-emulator-e2e/` itself,
 * its siblings, a `..` segment, any other path, and an assigned path that a
 * symbolic link would carry somewhere else. An allowlist rather than a list
 * of refusals because the cost is asymmetric: a refused path fails one
 * server's boot with the reason printed, a wrongly accepted one deletes data
 * nothing can fetch again. `<dataDir>` is resolved against the repository
 * root this file sits in, never the shell's working directory.
 */
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEVELOPER_DATA_DIR,
  E2E_DATA_DIRS,
  E2E_DATA_ROOT,
  TOOL_DATA_DIRS,
} from "./data-dirs.mjs";
import { SEEDED_PROFILE_ID, SEEDED_PROFILE_LABEL } from "./seeded-profile.mjs";

/**
 * The verdict on a reset target: the absolute directory to wipe, or why it
 * may not be wiped. A union rather than a nullable string so a caller that
 * needs the directory cannot reach for it unchecked.
 *
 * @typedef {{ ok: true; dir: string } | { ok: false; reason: string }} ResetVerdict
 */

/**
 * Through `relative` rather than a string prefix, because a prefix test
 * built as `${parent}${sep}` misses everything when `parent` is the
 * filesystem root, and the root is one of the paths this has to judge.
 *
 * @param {string} path absolute
 * @param {string} parent absolute
 * @returns {boolean} whether `path` is `parent` or beneath it
 */
function isWithin(path, parent) {
  const rel = relative(parent, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * @param {string} reason
 * @returns {ResetVerdict}
 */
function refused(reason) {
  return { ok: false, reason };
}

/**
 * Whether `dataDir` may be wiped, judged against the repository at `root`.
 *
 * Lexical first, so the refusals hold on a machine where none of these
 * directories exist yet. Then on disk, for the two directories the wipe
 * walks through: `.paypal-emulator-e2e` and the target. A symbolic link at either
 * would send the delete, or the seed that follows it, somewhere the lexical
 * check never looked, `.paypal-emulator/` included.
 *
 * Each of those two is lstat'ed rather than the target's realpath compared
 * with the repository's: they are the only path components below the root,
 * so "neither is a link" is exactly "the realpath stays where the lexical
 * path says", and it also catches a dangling link, which realpath cannot
 * resolve at all. The root itself may sit behind a link (macOS reaches its
 * temp dir through /var → /private/var); that moves the whole tree, not one
 * directory out of it, so it is not an escape.
 *
 * @param {string | undefined} dataDir
 * @param {string} root
 * @returns {ResetVerdict}
 */
export function checkResetTarget(dataDir, root) {
  if (dataDir === undefined || dataDir.trim() === "") {
    return refused("a data directory is required");
  }
  if (dataDir.split(/[\\/]/).includes("..")) {
    return refused(
      "it contains a `..` segment; a reset target is named directly, never reached by traversal",
    );
  }

  const repo = resolve(root);
  const target = resolve(repo, dataDir);
  const developer = join(repo, DEVELOPER_DATA_DIR);
  const e2eRoot = join(repo, E2E_DATA_ROOT);

  if (isWithin(repo, target)) {
    return refused(`it is the repository root ${repo}, or above it`);
  }
  if (isWithin(target, developer)) {
    return refused(
      `it is the developer's own data directory ${developer}, or inside it`,
    );
  }
  if (target === e2eRoot) {
    return refused(
      `it is the e2e data root ${e2eRoot} itself, which holds every server's directory`,
    );
  }
  if (!isWithin(target, e2eRoot)) {
    return refused(
      dirname(target) === repo
        ? `it is a sibling of ${e2eRoot}, not a child of it`
        : `it is not inside ${e2eRoot}`,
    );
  }
  const assigned = [
    ...Object.values(E2E_DATA_DIRS),
    ...Object.values(TOOL_DATA_DIRS),
  ].map((dir) => join(repo, dir));
  if (!assigned.includes(target)) {
    return refused(
      "it is not one of the server directories e2e/support/data-dirs.mjs assigns",
    );
  }

  for (const path of [e2eRoot, target]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return refused(
        `${path} is a symbolic link, so the wipe would reach wherever it points`,
      );
    }
  }

  return { ok: true, dir: target };
}

/**
 * Wipe `dataDir` and, given a credential pair, seed it as the one stored
 * profile. Throws, having touched nothing, when `checkResetTarget` refuses.
 *
 * @param {string} root the repository root `dataDir` is resolved against
 * @param {string | undefined} dataDir
 * @param {{ clientId: string; secret: string } | null} credentials
 * @returns {string} the absolute directory that was reset
 */
export function resetDataDir(root, dataDir, credentials) {
  const verdict = checkResetTarget(dataDir, root);
  if (!verdict.ok) {
    throw new Error(
      `reset-data-dir: refusing ${JSON.stringify(dataDir ?? "")}: ${verdict.reason}`,
    );
  }

  rmSync(verdict.dir, { recursive: true, force: true });

  if (credentials === null) return verdict.dir;

  mkdirSync(verdict.dir, { recursive: true });

  const profile = {
    id: SEEDED_PROFILE_ID,
    label: SEEDED_PROFILE_LABEL,
    clientId: credentials.clientId,
    secret: credentials.secret,
    createdAt: "2026-01-01T00:00:00.000Z",
    appId: null,
    lastTestedAt: null,
    lastTestOk: false,
    notes: null,
    accountEmail: null,
  };

  const state = {
    // Left unchosen on purpose. With a profile stored and PAYPAL_EMULATOR_OFFLINE unset,
    // `envForDataSource(null)` already resolves to sandbox, and leaving the
    // choice null is what keeps env-switch.spec.ts's Offline ⇄ Sandbox round
    // trip starting from the state a fresh credentialed PayPal Emulator really has.
    dataSource: null,
    config: {
      credential_profiles: JSON.stringify([profile]),
      active_credential_profile: profile.id,
    },
  };

  // 0600 at creation, exactly as lib/state-store writes it: the file holds a
  // secret, and a harness that created it world-readable would be teaching the
  // wrong thing on every developer's machine.
  writeFileSync(
    join(verdict.dir, "state.json"),
    `${JSON.stringify(state, null, 2)}\n`,
    { mode: 0o600 },
  );
  return verdict.dir;
}

function main() {
  const [dataDir, clientId, secret] = process.argv.slice(2);
  const credentials = clientId && secret ? { clientId, secret } : null;
  try {
    resetDataDir(resolve(import.meta.dirname, "../.."), dataDir, credentials);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

// Through realpath because Node resolves this module's URL through it: run
// from a path with a symbolic link in it, a lexical compare would skip main()
// and wipe nothing while reporting success.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
