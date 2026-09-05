import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import type {
  FullConfig,
  FullResult,
  Reporter,
} from "@playwright/test/reporter";

/**
 * The suite must leave the working tree exactly as it found it.
 *
 * Every server runs on a throwaway data dir and a throwaway catalog file, and
 * that is a claim about paths in environment variables — the kind that stays
 * true until someone adds a server, or adds a variable and forgets one entry.
 * `STUDIO_CATALOG_LOCKFILE` was exactly that: unset for all 12 servers, so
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
 * developer's. It is listed FIRST in playwright.config.ts's reporter arrays
 * because the multiplexer calls `onEnd` in array order and each reporter sees
 * what the previous ones left in the shared result: last, it would fail a run
 * `json` had already serialised as passed and `list` had already printed
 * green.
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
 * The tree as comparable entries: one per `git status --porcelain` line, each
 * carrying the blob hash of the file it names, so that rewriting an
 * already-dirty path changes the entry rather than reading as no change.
 *
 * Ignored paths are absent (git excludes them), which is what makes the
 * throwaway data dirs invisible here — they are all in .gitignore.
 *
 * A failure to run git THROWS rather than passing the run: no repository means
 * no answer, and a guard that reports success it cannot substantiate is worse
 * than no guard.
 */
function treeState(): string[] {
  const lines = git(["status", "--porcelain"])
    .split("\n")
    .filter((line) => line.trim() !== "");

  // Hashable paths only: a porcelain entry can be a deletion or a collapsed
  // untracked DIRECTORY ("dir/"), neither of which is a file to hash. Those
  // keep the line as their whole identity, which is all git offers for them.
  //
  // KNOWN LIMITATION, written here so it is learned from the file rather than
  // from a bug: a path containing a newline cannot be fed to `--stdin-paths`,
  // which splits on exactly that, so such a file keeps line-only identity and
  // a rewrite of it in place stays invisible. Every path the suite itself can
  // write is a fixed string in playwright.config.ts, so this costs nothing
  // today; a newline-bearing path the DEVELOPER already had dirty is the gap.
  const paths = lines.map(pathOf);
  const hashable: string[] = [];
  for (const path of paths) {
    if (path === null || path.includes("\n")) continue;
    if (hashable.includes(path) || !isFile(path)) continue;
    hashable.push(path);
  }
  const hashes = new Map<string, string>();
  if (hashable.length > 0) {
    const digests = git(["hash-object", "--stdin-paths"], hashable.join("\n"))
      .split("\n")
      .filter((line) => line !== "");
    hashable.forEach((path, index) => hashes.set(path, digests[index] ?? "?"));
  }

  return lines.map((line, index) => {
    const path = paths[index] ?? null;
    const hash = path === null ? undefined : hashes.get(path);
    return hash ? `${line} @${hash}` : line;
  });
}

/**
 * The path a porcelain line names — the destination half of a rename, and
 * unquoted when git quoted it (non-ASCII or special characters). `null` when
 * the quoting is not something JSON can read back, so the caller falls back to
 * the line itself rather than hashing a path it guessed at.
 */
function pathOf(line: string): string | null {
  const rest = line.slice(3);
  const arrow = rest.lastIndexOf(" -> ");
  const raw = arrow === -1 ? rest : rest.slice(arrow + 4);
  if (!raw.startsWith('"')) return raw;
  try {
    const unquoted: unknown = JSON.parse(raw);
    return typeof unquoted === "string" ? unquoted : null;
  } catch {
    return null;
  }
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

function git(args: string[], input?: string): string {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    throw new Error(
      `[clean-tree] cannot run \`git ${args.join(" ")}\`, so the suite's ` +
        `"leaves no trace" guarantee cannot be checked (#229). Run the e2e ` +
        `suite from a git checkout. Underlying error: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Entries of `a` that `b` does not have, counting duplicates as one. */
function difference(a: string[], b: string[]): string[] {
  const seen = new Set(b);
  return a.filter((entry) => !seen.has(entry));
}

export default CleanTreeReporter;
