/**
 * The definitions of protected test data paths, shared by every guard:
 * tests/stubs/libsql-guard.ts sees native database opens,
 * tests/stubs/env-flags-guard.ts sees every `dataDir()` resolution, and
 * tests/setup.ts wraps Node's filesystem APIs and quarantines the inherited
 * `PAYPAL_EMULATOR_DATA_DIR` before test modules load.
 *
 * Shared rather than copied because guards that disagree about what counts
 * as inside are a bug waiting to happen: the looser one would pass a path the
 * stricter one refuses, and whichever fires first would decide whether the
 * suite is allowed to touch the developer's real `.paypal-emulator`.
 *
 * Why any of this exists: `lib/state-store.ts` and `lib/db.ts` used to
 * resolve the data dir into a module-level constant, so any static import
 * chain that reached them froze it at the developer's real `.paypal-emulator` before a
 * test could redirect `PAYPAL_EMULATOR_DATA_DIR` — and ESM hoists imports above every
 * statement, so `tempDataDir()` on line one is still too late. The suite then
 * read and WROTE live data: rows in `.paypal-emulator/` arrive only from webhook
 * deliveries and can never be re-fetched, and `state.json` holds credential
 * profiles in plaintext that `writeState()` replaces by rename. It surfaced
 * as one arithmetic failure on one machine and passed everywhere else, which
 * is the worst way for a data-integrity bug to present itself (#285).
 */
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

/**
 * Vitest evaluates the policy setup before each test module, while cwd is the
 * repository root. Capture that root before any test can change directories.
 */
const REAL_DATA_DIR = resolve(process.cwd(), ".paypal-emulator");

/**
 * The directory tests/setup.ts points `PAYPAL_EMULATOR_DATA_DIR` at before each test
 * file, so that a file which never calls `tempDataDir()` inherits this
 * instead of whatever the process was started with or the previous file left
 * behind. `checkDataDir` refuses it, which is the point: it is a dead end
 * that reads as a missing `tempDataDir()` rather than as a silent pass.
 *
 * Per process, because Vitest runs the files of one project in a shared
 * worker and two concurrent runs must not answer for each other. Never
 * created here: a child process that resolves it makes it, and that is the
 * only way anything should ever appear in it.
 */
export const QUARANTINE_DATA_DIR = resolve(
  tmpdir(),
  `paypal-emulator-test-quarantine-${process.pid}`,
);

export interface RefusedDataPath {
  path: string;
  reason: string;
}

/**
 * Refuse a filesystem argument that names the repository's real data dir.
 *
 * Unlike `refuse`, this policy cannot require every filesystem call to stay
 * under PAYPAL_EMULATOR_DATA_DIR: unit tests legitimately read source and fixtures.
 * It protects the one directory no test may touch, even when that directory
 * does not exist, so the check is lexical and runs before Node reaches disk.
 */
export function refuseRealDataPath(pathLike: unknown): RefusedDataPath | null {
  if (Array.isArray(pathLike)) {
    for (const candidate of pathLike) {
      const denied = refuseRealDataPath(candidate);
      if (denied !== null) return denied;
    }
    return null;
  }

  let path: string;
  if (typeof pathLike === "string") {
    path = pathLike;
  } else if (Buffer.isBuffer(pathLike)) {
    path = pathLike.toString();
  } else if (pathLike instanceof URL && pathLike.protocol === "file:") {
    path = fileURLToPath(pathLike);
  } else {
    // File descriptors have already been opened. Non-file URLs are not local
    // filesystem paths, and other argument shapes belong to the wrapped API.
    return null;
  }

  const target = resolve(path);
  if (
    target !== REAL_DATA_DIR &&
    !target.startsWith(`${REAL_DATA_DIR}${sep}`)
  ) {
    return null;
  }
  return {
    path: target,
    reason: `it is inside the repository's real data directory ${REAL_DATA_DIR}`,
  };
}

/**
 * The verdict on a `PAYPAL_EMULATOR_DATA_DIR` value: the resolved throwaway directory,
 * or why it is not one. A discriminated union rather than a nullable string
 * so a caller that needs the directory cannot reach for it unchecked.
 */
export type DataDirVerdict =
  { ok: true; dir: string } | { ok: false; reason: string };

/**
 * Whether `dir` is a throwaway data directory a unit test may be given.
 *
 * Takes the value rather than reading `process.env` itself, because the
 * quarantine directory has to be judged by the same rules and because a
 * caller may be asking about an environment other than this process's own.
 */
export function checkDataDir(dir: string | undefined): DataDirVerdict {
  if (!dir) {
    return {
      ok: false,
      reason:
        "no PAYPAL_EMULATOR_DATA_DIR is set, so this resolved to whatever `.paypal-emulator` the " +
        "process happened to be pointed at, which is the developer's real " +
        "one. Call tempDataDir() at the top of the test file",
    };
  }
  const target = resolve(dir);
  // The real data directory first, wherever the checkout lives. "Under the
  // temp root" alone accepted it whenever the checkout itself sat under
  // tmpdir(): the populated gate's worktree on a Linux runner is
  // /tmp/paypal-emulator-populated-gate-*/tree, so its `.paypal-emulator`
  // passed as throwaway. macOS only missed this because tmpdir() is the
  // /var/folders symlink while cwd is the resolved /private/var path (#1462).
  if (refuseRealDataPath(target) !== null) {
    return {
      ok: false,
      reason: `PAYPAL_EMULATOR_DATA_DIR is ${target}, the repository's real data directory. A test's data directory must be a throwaway one (tempDataDir())`,
    };
  }
  // Then the temp root, for every other directory that is not a throwaway
  // one: the rule above names only this checkout's `.paypal-emulator`, so
  // another checkout's, or a path under the home directory, is refused here.
  const root = resolve(tmpdir());
  if (target !== root && !target.startsWith(root + sep)) {
    return {
      ok: false,
      reason: `PAYPAL_EMULATOR_DATA_DIR is ${target}, which is not under ${root}. A test's data directory must be a throwaway one (tempDataDir())`,
    };
  }
  if (
    target === QUARANTINE_DATA_DIR ||
    target.startsWith(QUARANTINE_DATA_DIR + sep)
  ) {
    return {
      ok: false,
      reason:
        `PAYPAL_EMULATOR_DATA_DIR is still the quarantine directory ${QUARANTINE_DATA_DIR} ` +
        "that tests/setup.ts points every test file at. Nothing set a real one: " +
        "call tempDataDir() at the top of the test file",
    };
  }
  return { ok: true, dir: target };
}

/**
 * Why a child process may not be launched with `dir` as its data directory,
 * or null when it may be.
 *
 * Looser than the in-process policy in exactly one place: the quarantine is
 * allowed here. In this process the quarantine means "this test file never
 * called tempDataDir()", and that has to fail loudly, because the file's own
 * assertions would otherwise read a directory it shares with every other
 * file in the worker. A child inheriting it is the quarantine working as
 * intended: whatever it writes lands in a throwaway directory instead of the
 * developer's real `.paypal-emulator`, which is the only outcome that matters once
 * the work has left this process and no guard can watch it.
 */
export function refuseChildDataDir(dir: string | undefined): string | null {
  if (dir !== undefined) {
    const target = resolve(dir);
    if (
      target === QUARANTINE_DATA_DIR ||
      target.startsWith(QUARANTINE_DATA_DIR + sep)
    ) {
      return null;
    }
  }
  const verdict = checkDataDir(dir);
  return verdict.ok ? null : verdict.reason;
}

/**
 * Why `path` may not be touched by a test in any runner, or null when it
 * may be.
 *
 * `path` is a data directory or something inside one — `refuse(dataDir())`
 * and `refuse(<the file being opened>)` are both meaningful.
 */
export function refuse(path: string): string | null {
  const verdict = checkDataDir(process.env.PAYPAL_EMULATOR_DATA_DIR);
  if (!verdict.ok) return verdict.reason;
  const full = resolve(path);
  if (full !== verdict.dir && !full.startsWith(verdict.dir + sep)) {
    return `it is outside the test's data directory ${verdict.dir}`;
  }
  // Last, so a path outside the data dir keeps the containment answer above.
  // A data dir that CONTAINS the real one passes checkDataDir when the temp
  // root contains the checkout (the temp root itself, or the checkout root),
  // and "inside the data dir" would then hand the real directory to a native
  // open no filesystem guard sees (#1462, review of #1463).
  const real = refuseRealDataPath(full);
  return real === null ? null : real.reason;
}

/**
 * The refusal a guard throws. Names the path, the reason, the test and the
 * file it is in: a guard that only throws leaves the developer hunting for
 * which of ~170 test files did it.
 */
export function refusal(subject: string, reason: string): Error {
  const { currentTestName, testPath } = expect.getState();
  return new Error(
    `${subject}: ${reason}.\n` +
      `  Reached from: ${currentTestName ?? "(module scope)"} in ${testPath ?? "(unknown file)"}\n` +
      "  A test in any runner may only touch a temporary data directory. " +
      "See tests/stubs/data-dir-check.ts and issue #285.",
  );
}
