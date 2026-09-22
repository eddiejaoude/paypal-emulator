/**
 * `parseStatus` in e2e/support/clean-tree-reporter.ts, against real
 * `git status --porcelain -z` output.
 *
 * The reporter's identity for a tree entry is the parsed entry — `path`, which
 * decides what gets hashed, and `line`, which is what a failing run prints. So
 * this asserts on the parsed entries, never on the printed report: the defect
 * it exists for (#239) produced a nonsense path in an entry, and a test that
 * only read the final text would have had to know how the reporter formats to
 * see it.
 *
 * The fixtures are captured from git itself rather than hand-written, because
 * the record ORDER is the part nobody remembers: with `-z` the new path comes
 * first and the original follows in a second, unprefixed record, which is the
 * reverse of the arrow form. A hand-built fixture would have encoded whichever
 * order the author believed. Hand-built fixtures appear only for the shapes
 * git does not emit (a truncated stream), where there is nothing to capture.
 *
 * Every git call runs under `gitSandboxEnv()` and every repository is created
 * through `initSandboxRepo()`. Both matter here and not only as hygiene: git
 * exports an absolute `GIT_DIR` to hooks in a LINKED WORKTREE, `.husky/*` runs
 * the unit suite, and `git add -N` in a temp directory under an inherited
 * `GIT_DIR` writes the calling worktree's index (see tests/support/git-sandbox.ts).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FullResult } from "@playwright/test/reporter";
import { gitSandboxEnv, initSandboxRepo } from "../support/git-sandbox";
import CleanTreeReporter, {
  gitExecutionOptions,
  gitFailureRemedy,
  parseStatus,
} from "../../e2e/support/clean-tree-reporter";

const CHILD_ENV = gitSandboxEnv();

/** Long enough that rename and copy detection has similarity to find. */
const BODY = Array.from(
  { length: 20 },
  (_, index) => `line ${index} of a file with enough content to be matched\n`,
).join("");

/** One shape of status output, as git printed it both ways. */
type Shape = {
  /** `git status --porcelain -z` — what the reporter parses. */
  z: string;
  /** `git status --porcelain` — git's own printable form, for comparison. */
  arrow: string;
};

/** A throwaway repository and the git runner bound to it. */
type SeededRepo = {
  dir: string;
  git: (...args: string[]) => string;
};

let sandbox: string;
const shapes: Record<string, Shape> = {};

/**
 * A throwaway repository with one committed file, `old.txt`, and copy
 * detection enabled — `status.renames=copies` is what makes git look for a
 * ` C`/`C ` at all; the default (`true`) finds renames only.
 */
function seededRepo(name: string): SeededRepo {
  const dir = mkdtempSync(
    join(sandbox, `${name.replace(/[^A-Za-z0-9]+/g, "-")}-`),
  );
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env: CHILD_ENV, encoding: "utf8" });
  initSandboxRepo(dir, CHILD_ENV);
  git("config", "status.renames", "copies");
  writeFileSync(join(dir, "old.txt"), BODY);
  git("add", "old.txt");
  git("commit", "--quiet", "-m", "seed");
  return { dir, git };
}

/** Record `name` = how git describes the tree `mutate` leaves behind. */
function capture(name: string, mutate: (repo: SeededRepo) => void): void {
  const repo = seededRepo(name);
  mutate(repo);
  shapes[name] = {
    z: repo.git("status", "--porcelain", "-z"),
    arrow: repo.git("status", "--porcelain"),
  };
}

/** The shape, or a failure naming it — never `undefined` flowing onward. */
function shape(name: string): Shape {
  const found = shapes[name];
  if (!found) throw new Error(`fixture "${name}" was never captured`);
  return found;
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "clean-tree-reporter-"));

  // Index side: the three the reporter was already known to handle.
  capture("R ", ({ git }) => git("mv", "old.txt", "new.txt"));
  capture("RM", ({ dir, git }) => {
    git("mv", "old.txt", "new.txt");
    appendFileSync(join(dir, "new.txt"), "an unstaged extra line\n");
  });
  // A copy needs a MODIFIED source: git pairs a new file against files the
  // same diff already touches, so an untouched `old.txt` yields a plain `A `.
  capture("C ", ({ dir, git }) => {
    copyFileSync(join(dir, "old.txt"), join(dir, "copy.txt"));
    appendFileSync(join(dir, "old.txt"), "a staged extra line\n");
    git("add", "copy.txt", "old.txt");
  });

  // Worktree side: `git add -N` puts the destination in the index with no
  // content, which is what lets git pair it with the vanished source.
  capture(" R", ({ dir, git }) => {
    renameSync(join(dir, "old.txt"), join(dir, "new.txt"));
    git("add", "-N", "new.txt");
  });
  capture(" C", ({ dir, git }) => {
    copyFileSync(join(dir, "old.txt"), join(dir, "copy.txt"));
    git("add", "-N", "copy.txt");
    appendFileSync(join(dir, "old.txt"), "an unstaged extra line\n");
  });
  // Same shape, destination path containing a space: `-z` leaves it alone,
  // git's own printable form quotes it.
  capture(" R spaced", ({ dir, git }) => {
    renameSync(join(dir, "old.txt"), join(dir, "a new.txt"));
    git("add", "-N", "a new.txt");
  });
});

afterAll(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

describe("parseStatus: worktree-side rename and copy records (#239)", () => {
  it("reads ` R` as one entry at the destination, exactly as it reads `R `", () => {
    // Both fixtures are the same move, staged and unstaged. Captured, so the
    // premise is git's, not the author's.
    expect(shape(" R").z).toBe(" R new.txt\0old.txt\0");
    expect(shape("R ").z).toBe("R  new.txt\0old.txt\0");

    const worktree = parseStatus(shape(" R").z);
    const index = parseStatus(shape("R ").z);

    expect(worktree).toEqual([
      { line: " R old.txt -> new.txt", path: "new.txt" },
    ]);
    // "The same shape" stated as such: one entry each, the same destination
    // path, and identical text once the two status characters are removed.
    expect(worktree).toHaveLength(index.length);
    expect(worktree[0]?.path).toBe(index[0]?.path);
    expect(worktree[0]?.line.slice(3)).toBe(index[0]?.line.slice(3));
  });

  it("reads ` C` as one entry and leaves the record after it alone", () => {
    // The copy fixture carries a following record (` M old.txt`), so this also
    // shows the second record of the pair is CONSUMED rather than re-read.
    expect(shape(" C").z).toBe(" C copy.txt\0old.txt\0 M old.txt\0");

    expect(parseStatus(shape(" C").z)).toEqual([
      { line: " C old.txt -> copy.txt", path: "copy.txt" },
      { line: " M old.txt", path: "old.txt" },
    ]);
  });

  it("invents no entry whose path is a truncation of the original path", () => {
    // The defect's signature, asserted directly: keying the pair on the index
    // side alone left `old.txt` to be parsed as a standalone record, whose
    // first three bytes were taken for a status — producing an entry at
    // `.txt`, a path that has never existed in any tree.
    for (const name of [" R", " C", " R spaced", "R ", "RM", "C "]) {
      const paths = parseStatus(shape(name).z).map((entry) => entry.path);
      expect(paths).not.toContain(".txt");
      // `every(...) === false` was the first form here and could not fail for
      // this defect: under the seed `paths` is ["new.txt", ".txt"], so `every`
      // is already false and the assertion passes (found in review). The
      // question is whether ANY path is a truncation, so ask that.
      expect(paths.filter((path) => path.startsWith("."))).toEqual([]);
    }
  });
});

describe("parseStatus: the index-side control", () => {
  it("reads `R `, `RM` and `C ` as entries at the destination", () => {
    expect(parseStatus(shape("R ").z)).toEqual([
      { line: "R  old.txt -> new.txt", path: "new.txt" },
    ]);
    expect(parseStatus(shape("RM").z)).toEqual([
      { line: "RM old.txt -> new.txt", path: "new.txt" },
    ]);
    expect(parseStatus(shape("C ").z)).toEqual([
      { line: "C  old.txt -> copy.txt", path: "copy.txt" },
      { line: "M  old.txt", path: "old.txt" },
    ]);
  });

  it("rebuilds git's own arrow form byte for byte", () => {
    // The claim the reporter's printed output rests on, measured rather than
    // asserted from memory: for every shape whose paths git does not quote,
    // the rebuilt lines ARE `git status --porcelain`'s lines, in order.
    for (const name of ["R ", "RM", "C ", " R", " C"]) {
      const rebuilt = parseStatus(shape(name).z).map((entry) => entry.line);
      const printed = shape(name).arrow.split("\n").filter(Boolean);
      expect(rebuilt).toEqual(printed);
    }
  });
});

describe("parseStatus: record shapes that are not a clean pair", () => {
  it("keeps a path containing a space whole, unquoted", () => {
    // git's printable form QUOTES such a path; `-z` does not, and the entry
    // must carry the real path because it is resolved and hashed. So this one
    // shape is deliberately NOT byte-identical to the arrow form, and the
    // difference is exactly the quoting.
    expect(shape(" R spaced").z).toBe(" R a new.txt\0old.txt\0");
    expect(shape(" R spaced").arrow).toBe(' R old.txt -> "a new.txt"\n');

    expect(parseStatus(shape(" R spaced").z)).toEqual([
      { line: " R old.txt -> a new.txt", path: "a new.txt" },
    ]);
    // And a standalone record with a space is untouched too.
    expect(parseStatus("?? a new.txt\0")).toEqual([
      { line: "?? a new.txt", path: "a new.txt" },
    ]);
  });

  it("reads the pair across an empty record", () => {
    // An empty record cannot be a status entry, so the split drops it; the
    // rename still finds its original in the next real record.
    expect(parseStatus("R  new.txt\0\0old.txt\0")).toEqual(
      parseStatus("R  new.txt\0old.txt\0"),
    );
  });

  it("reads two rename pairs in a row", () => {
    // Four records, two entries: the index advance that consumes the original
    // must land on the NEXT pair's status record, not inside it. The ` C`
    // fixture already shows one pair's second record is consumed; this shows
    // the loop resumes in the right place when another pair follows.
    expect(parseStatus("R  b.txt\0a.txt\0R  d.txt\0c.txt\0")).toEqual([
      { line: "R  a.txt -> b.txt", path: "b.txt" },
      { line: "R  c.txt -> d.txt", path: "d.txt" },
    ]);
  });

  it("reads a stream that ends without a trailing NUL", () => {
    // `-z` terminates every record, so this is truncation rather than a shape
    // git emits. It is indistinguishable from the terminated stream, which is
    // the honest answer: the last record is complete or it is not, and nothing
    // in the byte stream says which.
    expect(parseStatus(" M a.txt")).toEqual([
      { line: " M a.txt", path: "a.txt" },
    ]);
    expect(parseStatus("R  new.txt\0old.txt")).toEqual(
      parseStatus("R  new.txt\0old.txt\0"),
    );
  });

  it("throws on a rename record with no original, rather than inventing one", () => {
    // Truncated mid-pair: the original path is simply absent. Reporting an
    // entry here means reporting a rename from a path the parser made up, and
    // the guard's whole value is that it does not report what it cannot see.
    expect(() => parseStatus("R  new.txt\0")).toThrow();
    expect(() => parseStatus(" C copy.txt")).toThrow();
  });

  it("reads an empty or all-separator stream as an empty tree", () => {
    // A clean tree, and the degenerate forms of one. `[]` and not a thrown
    // error: "no entries" is a real answer git gives constantly.
    expect(parseStatus("")).toEqual([]);
    expect(parseStatus("\0")).toEqual([]);
    expect(parseStatus("\0\0\0")).toEqual([]);
  });

  it("keeps a whitespace-only path as an entry", () => {
    // A file named " " is legal. It must stay an entry: dropping it would be
    // the guard quietly ignoring a path a run had created.
    expect(parseStatus("??  \0")).toEqual([{ line: "??  ", path: " " }]);
  });
});

/**
 * `gitSandboxEnv()` drops and refuses `GIT_TEST_ASSUME_DIFFERENT_OWNER`, so a
 * test cannot drive the reporter itself into this fault. These real git calls
 * add that test-only variable after taking every production spawn option from
 * `gitExecutionOptions()`, including the piped stderr and pinned message locale
 * that `gitFailureRemedy()` depends on.
 */
describe("git(): failure remedy (#251)", () => {
  /** The fault, induced: a repository git is told to read as another user's. */
  const differentOwner = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };

  /**
   * A caller's own German locale, which the `LC_ALL: "C"` pin has to outrank.
   * `LANGUAGE` is set beside `LANG` because gettext reads it FIRST: measured
   * on git 2.55.0, an ambient `LANGUAGE=en_US` answers in English under
   * `LC_ALL=de_DE.UTF-8`, so without this the contest is settled by whatever
   * the developer's shell exports rather than by the pin. It does not soften
   * the pin, which is the point of setting it: gettext ignores `LANGUAGE`
   * under the C locale, so a pinned call still answers in English.
   */
  const germanCaller = { LANG: "de_DE.UTF-8", LANGUAGE: "de" };

  /**
   * The same locale forced through `LC_ALL`, which is the variable the pin
   * sets and therefore the one a caller has to win on. Held once: the probe
   * and the assertion it licenses have to run under the same locale, or the
   * probe is answering a question the assertion did not ask.
   */
  const germanCallerOverridingPin = { ...germanCaller, LC_ALL: "de_DE.UTF-8" };

  const captureFailure = (
    cwd: string,
    envOverrides: Record<string, string> = {},
  ): unknown => {
    const options = gitExecutionOptions();
    const env = options.env;
    if (!env) throw new Error("reporter git options have no environment");
    try {
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        ...options,
        cwd,
        env: { ...env, ...envOverrides },
      });
    } catch (error) {
      return error;
    }
    throw new Error(`git unexpectedly accepted ${cwd}`);
  };

  it("chooses ownership repair under a non-English LANG when the config pin exposes dubious ownership", () => {
    const repo = seededRepo("dubious-ownership");
    const globalConfig = join(repo.dir, "global.gitconfig");
    writeFileSync(globalConfig, "[safe]\n\tdirectory = *\n");
    const options = gitExecutionOptions();
    const env = options.env;
    if (!env) throw new Error("reporter git options have no environment");

    expect(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        ...options,
        cwd: repo.dir,
        env: {
          ...env,
          ...germanCaller,
          ...differentOwner,
          GIT_CONFIG_GLOBAL: globalConfig,
        },
      }).trim(),
    ).toBe(realpathSync(repo.dir));

    const failure = captureFailure(repo.dir, {
      ...germanCaller,
      ...differentOwner,
    });
    expect(gitFailureRemedy(failure)).toBe("restore-ownership");
  });

  /**
   * What the `LC_ALL: "C"` pin at e2e/support/clean-tree-reporter.ts:248 is
   * for, stated as the damage without it: `gitFailureRemedy()` classifies by
   * matching English words, so a caller's own locale turns a dubious-ownership
   * failure into `run-from-checkout` advice, which is the one remedy the
   * reporter's own scrubbed environment has already ruled out.
   *
   * Only a machine whose git answers in German can be shown doing it, and
   * not every machine does: Apple Git carries no message catalogs at all, and
   * a host that cannot resolve a German catalog answers in English too. That
   * failed the gate on every branch for anyone whose PATH resolved Apple Git
   * first (#576). So ask first, with a DIFFERENT fault on purpose: a probe
   * that induced this one would BE the assertion, and an assertion that
   * decides its own skip can never fail.
   */
  it("misreads the remedy when a caller's LC_ALL outranks the pin", (testContext) => {
    const plainDirectory = mkdtempSync(join(sandbox, "locale-probe-"));
    const probe = captureFailure(plainDirectory, germanCallerOverridingPin);
    if (String(probe).includes("not a git repository")) {
      const version = execFileSync(
        "git",
        ["--version"],
        gitExecutionOptions(),
      ).trim();
      testContext.skip(
        `${version} answered a known fault in English under LANG=de_DE.UTF-8, LC_ALL=de_DE.UTF-8 and LANGUAGE=de, so the localization this case needs cannot be staged here (#576)`,
      );
      return;
    }

    const repo = seededRepo("dubious-ownership-localized");
    const localizedFailure = captureFailure(repo.dir, {
      ...germanCallerOverridingPin,
      ...differentOwner,
    });

    expect(String(localizedFailure)).not.toContain(
      "detected dubious ownership",
    );
    expect(
      gitFailureRemedy(localizedFailure),
      "the wrong remedy, reached because the caller's locale won: a red here means this case or the LC_ALL pin is obsolete, not that the classifier regressed",
    ).toBe("run-from-checkout");
  });

  it("keeps the checkout remedy for an ordinary git failure", () => {
    const notARepo = mkdtempSync(join(sandbox, "not-a-repo-"));
    const failure = captureFailure(notARepo);

    expect(gitFailureRemedy(failure)).toBe("run-from-checkout");
  });
});

/**
 * The reporter end to end, under a redirecting git environment.
 *
 * `git status` answers about whatever repository the environment points it at,
 * and this reporter's entire output is that answer. Measured with `GIT_DIR` /
 * `GIT_WORK_TREE` aimed elsewhere and the environment otherwise untouched: a
 * run that appended to a tracked file was reported as "working tree
 * unchanged". That is the #233 class — a check that reports success it cannot
 * substantiate — in the file whose only job is noticing.
 *
 * Driven through the real class (constructor snapshot, then `onEnd`) rather
 * than a helper, because the leak is in how git is INVOKED; a test that
 * called an exported pure function would not have touched it. The assertion
 * is on the returned verdict, which is the reporter's decision — the printed
 * text is only read to confirm the failure names the file that really changed.
 */
describe("the reporter ignores a redirecting git environment", () => {
  /** A clean repository with three committed files. */
  const committedRepo = (label: string): string => {
    const dir = mkdtempSync(join(sandbox, `${label}-`));
    const git = (...args: string[]): string =>
      execFileSync("git", args, { cwd: dir, env: CHILD_ENV, encoding: "utf8" });
    initSandboxRepo(dir, CHILD_ENV);
    for (const name of ["a.txt", "b.txt", "c.txt"])
      writeFileSync(join(dir, name), `${name}\n`);
    git("add", ".");
    git("commit", "--quiet", "-m", "seed");
    return dir;
  };

  /**
   * One reporter lifecycle over `subject`, with `env` in the ambient
   * environment. Returns the verdict and what the reporter printed.
   *
   * `process.chdir` because the reporter discovers the repository from the
   * CWD, deliberately (see its `git()` note). Restored in `finally`, along
   * with every variable this touched — a leaked `GIT_DIR` would silently
   * redirect the other tests in this file.
   *
   * `reload` re-imports the module with the environment ALREADY set, which is
   * the state under a hook: `GIT_DIR` is in the environment before Playwright
   * loads the config. Without it these tests can only see call-time
   * inheritance, and a load-time capture of an unscrubbed environment
   * (`const GIT_ENV = { ...process.env }`) passed all of them (found in
   * review). Dynamic import on purpose — the module-loading boundary is the
   * thing under test, so a static import cannot express it.
   */
  const lifecycle = async (
    subject: string,
    env: Record<string, string | undefined>,
    write: string | null,
    reload = false,
  ): Promise<{ verdict: unknown; said: string }> => {
    const cwd = process.cwd();
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(env)) saved[key] = process.env[key];
    const said: string[] = [];
    const collect = (...args: unknown[]): void => {
      said.push(String(args[0]));
    };
    const log = vi.spyOn(console, "log").mockImplementation(collect);
    const error = vi.spyOn(console, "error").mockImplementation(collect);
    try {
      process.chdir(subject);
      for (const [key, value] of Object.entries(env))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      let Reporter = CleanTreeReporter;
      if (reload) {
        vi.resetModules();
        Reporter = (await import("../../e2e/support/clean-tree-reporter"))
          .default;
      }
      const reporter = new Reporter();
      if (write) appendFileSync(join(subject, write), "written by the run\n");
      const verdict = await reporter.onEnd({ status: "passed" } as FullResult);
      return { verdict: verdict ?? null, said: said.join("\n") };
    } finally {
      log.mockRestore();
      error.mockRestore();
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      process.chdir(cwd);
    }
  };

  it("fails a run that wrote a tracked file, with GIT_DIR aimed elsewhere", async () => {
    const subject = committedRepo("subject");
    const decoy = committedRepo("decoy");

    const { verdict, said } = await lifecycle(
      subject,
      { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy },
      "b.txt",
    );

    expect(verdict).toEqual({ status: "failed" });
    // Failed for the right reason: the entry it names is the file the "run"
    // wrote, in the subject repository — not something in the decoy.
    expect(said).toContain("b.txt");
  });

  it("fails that run too when GIT_DIR was set before the module loaded", async () => {
    // The same measurement with the leak's real timing: under `.husky/*` the
    // variables are in the environment when Playwright loads the config, so a
    // module that captured `process.env` once at load — the shape a reader
    // reaches for when deleting the git-sandbox import — would answer from the
    // decoy for the whole run. The scrub happens per git call, so this and the
    // test above cannot disagree; that is the point of it being per call.
    const subject = committedRepo("subject-load");
    const decoy = committedRepo("decoy-load");

    const { verdict, said } = await lifecycle(
      subject,
      { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy },
      "b.txt",
      true,
    );

    expect(verdict).toEqual({ status: "failed" });
    expect(said).toContain("b.txt");
  });

  it("passes a run that wrote nothing, with GIT_DIR aimed elsewhere", async () => {
    // The control. Without it, the assertion above is satisfied by a reporter
    // that fails everything — and "always fails" is as useless as "never
    // fails", just noisier.
    const subject = committedRepo("subject-clean");
    const decoy = committedRepo("decoy-clean");

    const { verdict } = await lifecycle(
      subject,
      { GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy },
      null,
    );

    expect(verdict).toBeNull();
  });

  it("describes the true tree with GIT_INDEX_FILE pointing at a partial index", async () => {
    // The variable git exports to pre-commit hooks in a linked worktree. An
    // index holding one of the three files makes the other two read as both
    // deleted-from-index and untracked, so an unscrubbed reporter describes a
    // tree of phantoms; the verdict survives (both snapshots see the same
    // phantoms and they cancel) but the diagnosis does not.
    const subject = committedRepo("subject-index");
    const partial = join(subject, "..", "partial-index");
    // `gitSandboxEnv()` refuses a `GIT_*` override by design, and this spreads
    // one over its result anyway — allowed HERE and nowhere else, because
    // building the fixture means writing an index somewhere other than the
    // default, which is the one thing the variable is for. Safe because the
    // cwd is the sandbox repository and no `GIT_DIR` survives the scrub, so
    // the write lands in `partial` and can reach no other repository. Do not
    // copy this line to get around the helper: pass `extra` and let it refuse.
    execFileSync("git", ["add", "--", "a.txt"], {
      cwd: subject,
      env: { ...CHILD_ENV, GIT_INDEX_FILE: partial },
    });

    const { verdict, said } = await lifecycle(
      subject,
      { GIT_INDEX_FILE: partial },
      "b.txt",
    );

    expect(verdict).toEqual({ status: "failed" });
    // Exactly one entry, and it is the modification the run made. Under the
    // leak this run named four, two of them `D `/`??` states that never were.
    const named = said.split("\n").filter((line) => /^ {2}[+-] /.test(line));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(" M b.txt");
  });
});
