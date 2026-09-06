/**
 * The live PayPal host appears nowhere in the tree (#274).
 *
 * Studio runs against the PayPal sandbox or its own offline emulator, and
 * Phase 1 removed live mode outright. That claim is one string away from
 * being false again: a URL base, a fixture, a docs table row, a copied
 * snippet. Each removal was individually reviewed, and each of them was also
 * individually easy to miss — the last two hits were a URL used purely as a
 * parse base and a fake PayPal's pagination link, neither of which reads as
 * "live mode" at a glance.
 *
 * So this is a text guard rather than a behavioural one, and deliberately so:
 * behaviour cannot tell you that a host nobody dials is still written down
 * where the next reader will copy it.
 *
 * The population is `git ls-files`, not a directory walk: it is exactly the
 * set that reaches a reviewer, and it excludes `.git` and every gitignored
 * build artifact without a skip list to maintain.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { gitSandboxEnv } from "../support/git-sandbox";

const ROOT = resolve(__dirname, "../..");

/**
 * The host, assembled from its labels instead of written out.
 *
 * A guard that has to quote the string it forbids is the one file that can
 * never satisfy itself, and `grep -r` — the check a reviewer actually runs —
 * would report this file as a hit forever. Assembling it keeps the repo-wide
 * grep at zero hits, this file included.
 */
const LIVE_HOST = ["api-m", "paypal", "com"].join(".");

/** The sandbox host, the one Studio does talk to. The positive control below. */
const SANDBOX_HOST = ["api-m", "sandbox", "paypal", "com"].join(".");

/**
 * Read git ONCE, with the environment scrubbed — a hook's inherited
 * `GIT_DIR` / `GIT_INDEX_FILE` would otherwise point this at a different
 * index and audit the wrong population (tests/support/git-sandbox.ts, #233).
 */
const tracked = execFileSync("git", ["ls-files", "-z"], {
  cwd: ROOT,
  encoding: "utf8",
  env: gitSandboxEnv(),
})
  .split("\0")
  .filter(Boolean);

/**
 * Every tracked file's text, by repo-relative path.
 *
 * `throwIfNoEntry: false` for the one gap between the index and the disk: a
 * file DELETED but not yet staged is still tracked, and a scan that threw on
 * it would fail every unrelated run mid-removal instead of auditing the
 * files that are actually there.
 */
const sources = new Map<string, string>(
  tracked
    .filter(
      (path) =>
        statSync(join(ROOT, path), { throwIfNoEntry: false })?.isFile() ??
        false,
    )
    .map((path) => [path, readFileSync(join(ROOT, path), "utf8")]),
);

const filesContaining = (needle: string): string[] =>
  [...sources]
    .filter(([, source]) => source.includes(needle))
    .map(([path]) => path);

describe("the live PayPal host", () => {
  it("appears in no tracked file", () => {
    // Named in full so the failure says which files, not just how many: the
    // fix is per-file and each one needs a different replacement.
    expect(filesContaining(LIVE_HOST)).toEqual([]);
  });

  it("is a guard that would still notice", () => {
    // The half of this file that can rot silently: a scan of an empty
    // population, or of files it failed to read, passes the assertion above
    // for the wrong reason. The sandbox host IS all over the tree, so
    // finding it is proof the scan reads what it claims to.
    expect(sources.size).toBeGreaterThan(500);
    expect(filesContaining(SANDBOX_HOST).length).toBeGreaterThan(10);
    // And the needle itself is intact — a typo in the `join` above would
    // make every assertion here vacuous.
    expect(LIVE_HOST).toBe(SANDBOX_HOST.replace("sandbox.", ""));
  });
});
