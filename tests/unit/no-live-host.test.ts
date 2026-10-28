/**
 * The live PayPal hosts appear nowhere in the tree (#274).
 *
 * PayPal Emulator runs against the PayPal sandbox or its own offline emulator, and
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
 * build artifact without a skip list to maintain. Every tracked file is read,
 * whatever its extension — the hits this guard exists for could as easily sit
 * in an `.mdx` docs table, a lockfile URL or a re-baselined snapshot as in a
 * `.ts` module, and one of the cases below pins that breadth so a later
 * "just scan the source" narrowing cannot pass while looking away from them.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { gitSandboxEnv } from "../support/git-sandbox";

const ROOT = resolve(__dirname, "../..");

/**
 * Both of PayPal's live REST authorities, assembled from their labels
 * instead of written out.
 *
 * A guard that has to quote the string it forbids is the one file that can
 * never satisfy itself, and `grep -r` — the check a reviewer actually runs —
 * would report this file as a hit forever. Assembling them keeps the
 * repo-wide grep at zero hits, this file included.
 *
 * There are two, because PayPal serves the same live API under a bare `api`
 * label as well as under `api-m` — the live analogue of the
 * `api.sandbox.paypal.com` alias the contract suite allows on the sandbox
 * side (tests/contract/support/config.ts). Only the `api-m` spelling was
 * scanned until the #274 review pointed out that the acceptance criterion
 * said "no live host" while the tree still held the other one: in a fixture
 * in live-boot-refusal, in the contract-config refusal cases, and in two
 * webhook cert URLs.
 */
const LIVE_HOSTS = [
  ["api-m", "paypal", "com"].join("."),
  ["api", "paypal", "com"].join("."),
];

/** The sandbox host, the one PayPal Emulator does talk to. The positive control below. */
const SANDBOX_HOST = ["api-m", "sandbox", "paypal", "com"].join(".");

/**
 * A JavaScript string-concatenation seam: `" + "` between two quotes, across
 * a line break or not (prettier breaks long concatenations).
 */
const CONCAT_SEAM = /["'`]\s*\+\s*["'`]/g;

/**
 * A file's text with those seams closed.
 *
 * A host whose first label sits in one string literal and whose remaining
 * labels sit in the next is one host to the runtime and to the reader, and
 * two innocent strings to a substring scan — so the plain needle could be
 * dodged by a refactor, or by a well-meaning attempt to silence a grep.
 * Closing the seams first makes an assembled host visible without teaching
 * this file to parse JavaScript.
 */
function scannable(source: string): string {
  return source.replace(CONCAT_SEAM, "");
}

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
 * Every tracked file's scannable text, by repo-relative path.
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
    .map((path) => [path, scannable(readFileSync(join(ROOT, path), "utf8"))]),
);

const filesContaining = (needle: string): string[] =>
  [...sources]
    .filter(([, source]) => source.includes(needle))
    .map(([path]) => path);

/**
 * The line a refactor that split a host across a `+` would leave behind.
 *
 * Built from the needle itself, so this file stays grep-clean and the fixture
 * can never drift from the host the scan looks for.
 */
function splitAcrossSeam(host: string): string {
  const cut = host.indexOf(".");
  return `const base = "https://${host.slice(0, cut)}" + "${host.slice(cut)}";`;
}

describe("the live PayPal hosts", () => {
  it.each(LIVE_HOSTS)("%s appears in no tracked file", (host) => {
    // Named in full so the failure says which files, not just how many: the
    // fix is per-file and each one needs a different replacement.
    expect(filesContaining(host)).toEqual([]);
  });

  it("would still notice a host split across a concatenation", () => {
    for (const host of LIVE_HOSTS) {
      const dodged = splitAcrossSeam(host);
      // Both halves of the point: the plain text does NOT contain the host
      // (which is why the old needle missed this shape), and the scan reads
      // it anyway.
      expect(dodged).not.toContain(host);
      expect(scannable(dodged)).toContain(host);
    }
  });

  it("reads every kind of tracked file, not only the code", () => {
    // A property of the population rather than of a filter — `git ls-files`
    // returns everything — and pinned because narrowing it to source files
    // would leave every assertion above passing while looking away from the
    // places a live host actually gets written down: a docs table row, a
    // lockfile URL, a snapshot of a rendered page.
    const extensions = new Set(
      [...sources.keys()].map((path) => path.slice(path.lastIndexOf("."))),
    );
    expect(extensions).toContain(".mdx");
    expect(extensions).toContain(".png");
    expect([...sources.keys()]).toContain("package-lock.json");
  });

  it("is a guard that would still notice", () => {
    // The half of this file that can rot silently: a scan of an empty
    // population, or of files it failed to read, passes the assertions above
    // for the wrong reason. The sandbox host IS all over the tree, so
    // finding it is proof the scan reads what it claims to.
    expect(sources.size).toBeGreaterThan(500);
    expect(filesContaining(SANDBOX_HOST).length).toBeGreaterThan(10);
    // And the needles themselves are intact — a typo in either `join` above
    // would make every assertion here vacuous.
    expect(LIVE_HOSTS).toEqual([
      SANDBOX_HOST.replace("sandbox.", ""),
      SANDBOX_HOST.replace("-m", "").replace("sandbox.", ""),
    ]);
  });
});
