import { execFileSync } from "node:child_process";
import type { FullResult, Reporter } from "@playwright/test/reporter";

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
 * So this looks. It records `git status --porcelain` before the run and
 * compares it after, and a run that added, changed or removed anything git can
 * see fails — naming the paths, because "the suite is dirty" without them is
 * another thing nobody can act on.
 *
 * A reporter rather than a globalTeardown, for two reasons: Playwright tears
 * down in the order test teardowns → globalTeardown → webServer teardown →
 * reporter.onEnd (see scripts/coverage-e2e.mjs), so this is the first point at
 * which the 12 servers are actually stopped and everything they were ever
 * going to write is written; and the constructor runs at config load, before
 * a single server boots, which is the last moment the tree is still only the
 * developer's.
 *
 * BEFORE-and-AFTER, not "porcelain is empty": a developer with uncommitted
 * work is entitled to run the suite. The pre-push gate refuses to push a dirty
 * tracked tree in the first place, so there the two are the same check.
 */
class CleanTreeReporter implements Reporter {
  private readonly before: string[];

  constructor() {
    this.before = status();
  }

  async onEnd(
    result: FullResult,
  ): Promise<{ status?: FullResult["status"] } | void> {
    const after = status();
    const appeared = difference(after, this.before);
    const gone = difference(this.before, after);
    if (appeared.length === 0 && gone.length === 0) {
      console.log("[clean-tree] working tree unchanged by the run");
      return;
    }
    console.error(
      [
        ``,
        `[clean-tree] the e2e run changed the working tree — the suite must be`,
        `             side-effect-free (#229). git status --porcelain differs:`,
        ...appeared.map((line) => `  + ${line}`),
        ...gone.map((line) => `  - ${line}`),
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
 * `git status --porcelain`, as lines. Ignored paths are absent (git excludes
 * them), which is what makes the throwaway data dirs invisible here — they are
 * all in .gitignore.
 *
 * A failure to run git THROWS rather than passing the run: no repository means
 * no answer, and a guard that reports success it cannot substantiate is worse
 * than no guard.
 */
function status(): string[] {
  let out: string;
  try {
    out = execFileSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    throw new Error(
      `[clean-tree] cannot read git status, so the suite's "leaves no trace" ` +
        `guarantee cannot be checked (#229). Run the e2e suite from a git ` +
        `checkout. Underlying error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return out.split("\n").filter((line) => line.trim() !== "");
}

/** Lines of `a` that `b` does not have, counting duplicates as one. */
function difference(a: string[], b: string[]): string[] {
  const seen = new Set(b);
  return a.filter((line) => !seen.has(line));
}

export default CleanTreeReporter;
