import {
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
} from "@playwright/test/reporter";
import { gitSandboxEnv } from "@/tests/support/git-sandbox";

/**
 * The suite must leave the working tree exactly as it found it.
 *
 * Every server runs on a throwaway data dir and a throwaway catalog file, and
 * that is a claim about paths in environment variables — the kind that stays
 * true until someone adds a server, or adds a variable and forgets one entry.
 * `PAYPAL_EMULATOR_CATALOG_LOCKFILE` was exactly that: unset for all 12 servers, so
 * lib/catalog/lockfile.ts resolved <cwd>/paypal.catalog.lock.json and a
 * sandbox apply during a run would have written the developer's tree (#229).
 * Nobody noticed because nothing looked.
 *
 * So this looks. It records the tree before the run and compares it after, and
 * a run that added, changed or removed anything git can see fails — naming the
 * paths, because "the suite is dirty" without them is another thing nobody can
 * act on.
 *
 * A reporter rather than a globalTeardown, for two reasons: Playwright tears
 * down in the order test teardowns → globalTeardown → webServer teardown →
 * reporter.onEnd (see scripts/coverage-e2e.mjs), so this is the first point at
 * which the 12 servers are actually stopped and everything they were ever
 * going to write is written; and the constructor runs at config load, before
 * a single server boots, which is the last moment the tree is still only the
 * developer's. It is listed in playwright.config.ts's reporter arrays ahead of
 * `list`, `html` and `json` because the multiplexer calls `onEnd` in array
 * order and each reporter sees what the previous ones left in the shared
 * result: last, it would fail a run `json` had already serialised as passed
 * and `list` had already printed green. The one entry ahead of it is
 * orphan-reaper, whose constructor clears the ports a previous run left held
 * before this one records the tree (#450).
 *
 * BEFORE-and-AFTER, not "porcelain is empty": a developer with uncommitted
 * work is entitled to run the suite. The pre-push gate refuses to push a dirty
 * tracked tree in the first place, so there the two are the same check.
 *
 * CONTENT, not just the porcelain line. A line does not change when an
 * ALREADY-DIRTY path is rewritten: `?? paypal.catalog.lock.json` reads the
 * same before and after the suite overwrote it, and the gate only warns about
 * untracked files. "I applied the catalog to sandbox locally and have not
 * committed the lockfile yet" is the likeliest state of the very file this
 * exists for, and a line-only comparison let the original bug straight back
 * through it. Each entry therefore carries the blob hash of its path, so a
 * rewrite in place is a different entry.
 */
class CleanTreeReporter implements Reporter {
  private readonly before: string[];
  /** True when the run was ASKED to rewrite baselines (see onBegin). */
  private updatingBaselines = false;

  constructor() {
    this.before = treeState();
  }

  onBegin(config: FullConfig): void {
    // `--update-snapshots` (CONTRIBUTING → Visual baselines) exists to rewrite
    // tracked `*-snapshots/*.png`, so on such a run those paths are the
    // INTENDED output rather than an escape, and refusing it would be a false
    // failure with the wrong diagnosis. The CLI flag resolves to "changed";
    // "all" is the config-level form. Scoped deliberately: everything outside
    // those directories is still checked, so a baseline regeneration that
    // also writes the lockfile still fails (proven by a seeded run, #229).
    this.updatingBaselines =
      config.updateSnapshots === "all" || config.updateSnapshots === "changed";
  }

  async onEnd(
    result: FullResult,
  ): Promise<{ status?: FullResult["status"] } | void> {
    const after = treeState();
    let appeared = difference(after, this.before);
    let gone = difference(this.before, after);
    if (this.updatingBaselines) {
      const total = appeared.length + gone.length;
      appeared = appeared.filter((entry) => !isBaseline(entry));
      gone = gone.filter((entry) => !isBaseline(entry));
      const excluded = total - appeared.length - gone.length;
      console.log(
        `[clean-tree] --update-snapshots: ${excluded} baseline change(s) ` +
          `under *-snapshots/ are the point of the run, so they are excluded; ` +
          `everything else is still checked`,
      );
    }
    if (appeared.length === 0 && gone.length === 0) {
      console.log("[clean-tree] working tree unchanged by the run");
      return;
    }
    console.error(
      [
        ``,
        `[clean-tree] the e2e run changed the working tree — the suite must be`,
        `             side-effect-free (#229). The tree differs:`,
        ...appeared.map((entry) => `  + ${entry}`),
        ...gone.map((entry) => `  - ${entry}`),
        ``,
        `             A server writing outside its throwaway data dir is the`,
        `             usual cause: check that every path it is handed in`,
        `             playwright.config.ts points inside that dir.`,
        ``,
      ].join("\n"),
    );
    return { status: result.status === "passed" ? "failed" : result.status };
  }
}

/**
 * The tree as comparable entries: one per `git status` entry, each carrying
 * the blob hash of the file it names, so that rewriting an already-dirty path
 * changes the entry rather than reading as no change.
 *
 * Ignored paths are absent (git excludes them), which is what makes the
 * throwaway data dirs invisible here — they are all in .gitignore.
 *
 * `-z`, not the default output, and paths hashed by ARGV rather than
 * `--stdin-paths`. Both remove a way for this to quietly become a weaker
 * check instead of failing: `core.quotePath` octal-escapes every non-ASCII
 * path (`"r\303\251sum\303\251.md"`), which no JSON parser reads back, and
 * `--stdin-paths` splits on the newline a path is allowed to contain. Either
 * one dropped the hash and reverted that file to line-only identity — exactly
 * the blindness the hash exists to remove, for anyone with an accented
 * filename. NUL-separated entries and argv arguments have no escaping at all,
 * so there is no unquoting to get wrong and no character to carve out.
 *
 * Paths are resolved against the REPOSITORY ROOT, because that is what git
 * reports them relative to: statting them against `process.cwd()` meant
 * `cd e2e && playwright test` found none of them and silently compared lines
 * again.
 *
 * A failure to run git THROWS rather than passing the run: no repository means
 * no answer, and a guard that reports success it cannot substantiate is worse
 * than no guard.
 */
function treeState(): string[] {
  const root = git(["rev-parse", "--show-toplevel"]).trim();
  const entries = parseStatus(git(["status", "--porcelain", "-z"]));

  // Hashable entries only: a porcelain entry can be a deletion or a collapsed
  // untracked DIRECTORY ("dir/"), neither of which is a file to hash. Those
  // keep the line as their whole identity, which is all git offers for them.
  const hashable: string[] = [];
  for (const { path } of entries) {
    const absolute = resolve(root, path);
    if (hashable.includes(absolute) || !isFile(absolute)) continue;
    hashable.push(absolute);
  }
  const hashes = new Map<string, string>();
  // Chunked so a very dirty tree cannot overrun the argument limit.
  for (let from = 0; from < hashable.length; from += 256) {
    const chunk = hashable.slice(from, from + 256);
    const digests = git(["hash-object", "--", ...chunk])
      .split("\n")
      .filter((line) => line !== "");
    chunk.forEach((path, index) => hashes.set(path, digests[index] ?? "?"));
  }

  return entries.map(({ line, path }) => {
    const hash = hashes.get(resolve(root, path));
    return hash ? `${line} @${hash}` : line;
  });
}

/**
 * `git status --porcelain -z` into entries. Every record is `XY <path>` and
 * NUL-terminated; a rename or copy is followed by a SECOND record holding the
 * original path, unprefixed — and with `-z` the new path comes first, which is
 * the reverse of the arrow form. The printable line is rebuilt from both so a
 * reported difference still reads like git's own output.
 *
 * BOTH SIDES of the status pair are tested, because a rename or a copy can be
 * a worktree change as well as a staged one: `git add -N new.txt` after moving
 * the file gives ` R new.txt\0old.txt\0`, and copy detection with a modified
 * source gives ` C copy.txt\0old.txt\0`. Keying on the index side alone read
 * the second record as a standalone entry, whose "status" was the first three
 * bytes of the original path — `old.txt` became an entry at `.txt` (#239). It
 * never mis-answered the guard (both snapshots misparsed identically, and the
 * destination was still hashed), it just printed a path that does not exist
 * when a run failed for some other reason.
 *
 * A rename or copy record with no second record THROWS: git always emits the
 * pair, so a lone one means this is not reading what it thinks it is, and the
 * alternative is exactly the invented path above with nothing to notice it.
 *
 * Exported for the unit spec, which asserts on the parsed entries — the shape
 * the guard compares — rather than on a printed line.
 */
export function parseStatus(
  raw: string,
): Array<{ line: string; path: string }> {
  const records = raw.split("\0").filter((record) => record !== "");
  const entries: Array<{ line: string; path: string }> = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index] ?? "";
    const status = record.slice(0, 3);
    const path = record.slice(3);
    if (
      status[0] === "R" ||
      status[0] === "C" ||
      status[1] === "R" ||
      status[1] === "C"
    ) {
      const original = records[++index];
      if (original === undefined)
        throw new Error(
          `[clean-tree] \`git status --porcelain -z\` ended on a rename/copy ` +
            `record ("${record}") with no second record naming the original ` +
            `path, so the tree cannot be described (#239).`,
        );
      entries.push({ line: `${status}${original} -> ${path}`, path });
      continue;
    }
    entries.push({ line: record, path });
  }
  return entries;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    // Gone (a deletion, or a rename's source) or unreadable: not hashable.
    return false;
  }
}

/** A visual baseline: anything inside a Playwright `*-snapshots` directory. */
function isBaseline(entry: string): boolean {
  return /(^|\/)[^/]*-snapshots\//.test(entry);
}

/**
 * Reporter git spawn options. The C locale keeps ownership diagnosis stable;
 * exported for the unit spec so its seeded failures use the production options.
 */
export function gitExecutionOptions(): ExecFileSyncOptionsWithStringEncoding {
  return {
    encoding: "utf8",
    env: gitSandboxEnv({ LC_ALL: "C" }),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
  };
}

/**
 * Classify a failed reporter git invocation by the recovery the developer needs.
 * Exported for the unit spec.
 */
export function gitFailureRemedy(
  error: unknown,
): "restore-ownership" | "run-from-checkout" {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.includes("detected dubious ownership")
    ? "restore-ownership"
    : "run-from-checkout";
}

/**
 * Every git call runs under a SCRUBBED environment, because `git status` is
 * only an answer about THIS tree if nothing redirected it, and the answer is
 * this reporter's whole output. Measured on git 2.55, in throwaway
 * repositories, with the environment variables set and nothing else changed:
 *
 *   * `GIT_DIR` + `GIT_WORK_TREE` aimed at another repository — a run that
 *     appended to a tracked file was reported as "working tree unchanged".
 *     A false NEGATIVE: the guard answered confidently about a tree it was
 *     not looking at.
 *   * `GIT_INDEX_FILE` at an index holding 1 of 40 files — 78 entries where
 *     the truth is 0. Both snapshots see the same phantoms, so they cancel
 *     and the verdict survives; what does not survive is the description. A
 *     run that really did write one file was failed with four entries naming
 *     `D `/`??` states that never existed instead of the one ` M` that did.
 *   * `GIT_INDEX_FILE` at a path that does not exist — read as an EMPTY
 *     index, exit 0, 80 phantom entries. Silent.
 *   * `GIT_INDEX_FILE` at a zero-byte file — "index file smaller than
 *     expected", exit 128, so `git()` throws. Loud, and therefore fine.
 *
 * `GIT_CONFIG_COUNT`/`GIT_CONFIG_PARAMETERS` can set `core.worktree` or
 * `status.showUntrackedFiles` and reach the same places, which is why this is
 * an allowlist and not a list of the three variables above.
 *
 * Worktree-conditional, exactly like #233's: git exports `GIT_DIR` (and an
 * absolute `GIT_INDEX_FILE`, under pre-commit) to hooks only when the
 * repository is a LINKED WORKTREE, so none of it reproduces in a plain
 * checkout — see tests/support/git-sandbox.ts, which has the measurements.
 * The suite runs under `.husky/pre-push`, which git executes directly since
 * #288, so it is exposed to both with nothing in between.
 *
 * `gitSandboxEnv()` is the same allowlist the git-using unit tests are on: it
 * drops every `GIT_*` variable, adds back only its own, and re-checks for
 * survivors. Node builtins only, so nothing test-only reaches Playwright's
 * config load. Discovery is left to the CWD deliberately — that is what lets
 * `cd e2e && playwright test` still find the repository, and every path is
 * resolved against `rev-parse --show-toplevel` anyway (see treeState).
 *
 * Called PER CALL, not captured once at module scope. One fresh options object
 * next to spawning git costs nothing, and a load-time constant is a shape a test
 * cannot tell from an unscrubbed copy of the environment: a spec that sets
 * `GIT_DIR` after importing this module passes either way, so replacing the
 * helper below with `env: { ...process.env }` would have reintroduced the false
 * negative with the suite green (found in review).
 *
 * `LC_ALL=C` pins fatal diagnostics because `gitFailureRemedy()` matches git's
 * English `detected dubious ownership` line. Porcelain and hash-object output
 * are machine formats and do not change with the message locale.
 *
 * "Adds back only its own" includes `GIT_CONFIG_GLOBAL=/dev/null` and
 * `GIT_CONFIG_SYSTEM=/dev/null`, so this `git status` does not consult the
 * developer's global config. That is deliberate — a global `core.excludesfile`
 * hiding `*.tmp` would hide a run that wrote `*.tmp` into the tree, and the
 * repository never agreed to that ignore — but it means this reporter can name
 * a path the developer's own `git status` does not show. Look for the bug in
 * the run, not in the reporter. The exception is `safe.directory`: the pin
 * rejects Git's global fix for a differently owned checkout by construction,
 * so restore ownership with `chown` instead.
 */
function git(args: string[]): string {
  try {
    return execFileSync("git", args, gitExecutionOptions());
  } catch (err) {
    const remedy =
      gitFailureRemedy(err) === "restore-ownership"
        ? `This reporter deliberately ignores global Git config, so Git's ` +
          `suggested \`safe.directory\` fix will not apply; restore the ` +
          `checkout's ownership with \`chown\` instead.`
        : `Run the e2e suite from a git checkout.`;
    throw new Error(
      `[clean-tree] cannot run \`git ${args.join(" ")}\`, so the suite's ` +
        `"leaves no trace" guarantee cannot be checked (#229). ${remedy} ` +
        `Underlying error: ` +
        `${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/** Entries of `a` that `b` does not have, counting duplicates as one. */
function difference(a: string[], b: string[]): string[] {
  const seen = new Set(b);
  return a.filter((entry) => !seen.has(entry));
}

export default CleanTreeReporter;
