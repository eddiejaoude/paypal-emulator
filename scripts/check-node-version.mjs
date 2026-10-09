#!/usr/bin/env node
/**
 * check-node-version — refuses to gate on a Node major `.nvmrc` does not pin.
 *
 *   node scripts/check-node-version.mjs
 *
 * `.husky/pre-push` runs this before its first gate (#836). Every gate after
 * it runs on whatever `node` is first on PATH, while CI (`node-version-file:
 * .nvmrc` in every workflow) and the docs name the version in `.nvmrc`. On
 * the machine of record that drifted to a different major without anything
 * saying so, so a regression on the pinned Node could pass the local gate.
 *
 * Compared by MAJOR only. A patch or minor drift does not change which
 * runtime APIs exist, and refusing on it would send every contributor to
 * `nvm install` each time `.nvmrc` moves a patch, which is how a gate
 * teaches `--no-verify`.
 *
 * Fails closed: a missing, empty, or non-numeric `.nvmrc` (`lts/*`, `node`)
 * is refused too, because "could not tell" is not "matches".
 *
 * Exit 0 with one line on stdout when the major matches; exit 1 with the
 * refusal on stdout otherwise. stdout rather than stderr because the hook
 * captures the line and prints it inside its own REFUSED banner.
 *
 * `checkNodeVersion` is what tests/unit/check-node-version.test.ts drives.
 */

import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** `24`, `24.20`, `24.20.0`, optionally `v`-prefixed: what nvm and fnm read. */
const VERSION = /^v?(\d+)(?:\.\d+){0,2}$/;

/**
 * @param {string} running  The running Node version, as `process.versions.node`.
 * @param {string | null} nvmrc  The contents of `.nvmrc`, or `null` when it is missing.
 * @returns {{ ok: boolean, message: string }}
 */
export function checkNodeVersion(running, nvmrc) {
  if (nvmrc === null)
    return {
      ok: false,
      message:
        "`.nvmrc` is missing, so the gate cannot tell which Node it should run on. Restore it from main (`git checkout origin/main -- .nvmrc`) and commit it.",
    };
  const pinned = nvmrc.trim();
  if (pinned === "")
    return {
      ok: false,
      message:
        "`.nvmrc` is empty, so the gate cannot tell which Node it should run on. Put the pinned version in it (for example 24.20.0).",
    };
  const match = VERSION.exec(pinned);
  if (!match)
    return {
      ok: false,
      message: `\`.nvmrc\` holds "${pinned}", which is not a version number the gate can compare. Pin a version such as 24.20.0.`,
    };
  const version = running.replace(/^v/, "");
  if (version.split(".")[0] !== match[1])
    return {
      ok: false,
      message: `Run \`nvm use\`: the gate runs on Node ${version}, \`.nvmrc\` pins ${pinned}.`,
    };
  return {
    ok: true,
    message: `Node ${version} matches the major \`.nvmrc\` pins (${pinned}).`,
  };
}

/** The contents of `<root>/.nvmrc`, or `null` when there is no such file. */
function readNvmrc(root) {
  try {
    return readFileSync(join(root, ".nvmrc"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
}

function main() {
  const root = resolve(import.meta.dirname, "..");
  const { ok, message } = checkNodeVersion(
    process.versions.node,
    readNvmrc(root),
  );
  console.log(message);
  process.exitCode = ok ? 0 : 1;
}

// realpath, not the plain `resolve` the other scripts compare: Node resolves
// symlinks in `import.meta.url` and not in argv, so under a symlinked path
// (macOS `/tmp` and `/var` are both links into `/private`) the plain compare
// is false, nothing runs, and the exit is 0. For a gate that is a silent pass.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
