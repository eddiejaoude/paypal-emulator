/**
 * The definitions of protected test data paths, shared by all three guards:
 * tests/stubs/libsql-guard.ts sees native database opens,
 * tests/stubs/env-flags-guard.ts sees every `dataDir()` resolution, and
 * tests/setup.ts wraps Node's filesystem APIs before test modules load.
 *
 * Shared rather than copied because guards that disagree about what counts
 * as inside are a bug waiting to happen: the looser one would pass a path the
 * stricter one refuses, and whichever fires first would decide whether the
 * suite is allowed to touch the developer's real `.studio`.
 *
 * Why any of this exists: `lib/state-store.ts` and `lib/db.ts` used to
 * resolve the data dir into a module-level constant, so any static import
 * chain that reached them froze it at the developer's real `.studio` before a
 * test could redirect `STUDIO_DATA_DIR` — and ESM hoists imports above every
 * statement, so `tempDataDir()` on line one is still too late. The suite then
 * read and WROTE live data: rows in `.studio/` arrive only from webhook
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
const REAL_DATA_DIR = resolve(process.cwd(), ".studio");

export interface RefusedDataPath {
  path: string;
  reason: string;
}

/**
 * Refuse a filesystem argument that names the repository's real data dir.
 *
 * Unlike `refuse`, this policy cannot require every filesystem call to stay
 * under STUDIO_DATA_DIR: unit tests legitimately read source and fixtures.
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
 * Why `path` may not be touched by a unit or component test, or null when it
 * may be.
 *
 * `path` is a data directory or something inside one — `refuse(dataDir())`
 * and `refuse(<the file being opened>)` are both meaningful.
 */
export function refuse(path: string): string | null {
  const dir = process.env.STUDIO_DATA_DIR;
  if (!dir) {
    return (
      "no STUDIO_DATA_DIR is set, so this resolved to whatever `.studio` the " +
      "process happened to be pointed at, which is the developer's real " +
      "one. Call tempDataDir() at the top of the test file"
    );
  }
  // The temp root, not just "inside STUDIO_DATA_DIR": a test that pointed the
  // variable at `.studio` itself would otherwise pass its own check.
  const root = resolve(tmpdir());
  const target = resolve(dir);
  if (target !== root && !target.startsWith(root + sep)) {
    return `STUDIO_DATA_DIR is ${target}, which is not under ${root}. A unit test's data directory must be a throwaway one (tempDataDir())`;
  }
  const full = resolve(path);
  if (full !== target && !full.startsWith(target + sep)) {
    return `it is outside the test's data directory ${target}`;
  }
  return null;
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
      "  A unit or component test may only touch a temporary data directory. " +
      "See tests/stubs/data-dir-check.ts and issue #285.",
  );
}
