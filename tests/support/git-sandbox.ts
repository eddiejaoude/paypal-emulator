/**
 * The environment a test hands to `git` when it builds a throwaway repository.
 *
 * Git EXPORTS its own state into the environment of every hook it runs:
 * `GIT_DIR` (and, under lint-staged's partial staging, a temporary
 * `GIT_INDEX_FILE`) point at the repository being operated on. `.husky/pre-commit`
 * and `.husky/pre-push` both run `npm run test:unit`, so any unit test that
 * shells out to git inherits them — and an inherited `GIT_DIR` outranks the
 * child's cwd. `git init` in a temp directory then re-initialises the CALLING
 * repository's gitdir: it rewrote this repo's shared `.git/config` (losing
 * `core.bare = false`, which made `git status` fail with "this operation must
 * be run in a work tree") and moved the branch being committed to two scratch
 * commits. Measured, not theorised — it happened on the branch that added
 * tests/unit/pre-push-hook.test.ts, and only under `pre-commit`, which is the
 * one context a bare `npm run test:unit` never reproduces.
 *
 * So the sandbox is three layers, all here rather than in one spec:
 *
 *   1. `gitSandboxEnv()` strips every inherited `GIT_*` variable, and REFUSES
 *      to hand back an environment that still contains a redirecting one.
 *   2. `assertUnclaimedDir()` runs BEFORE `git init`, because init is already
 *      a write: it proves no repository answers for the temp directory yet.
 *   3. `assertSandboxRepo()` runs after init, and checks the GITDIR git names
 *      — not the work tree. With a leaked `GIT_DIR` and no `GIT_WORK_TREE`,
 *      git reports the cwd as the top level and writes to the other repo's
 *      gitdir, so a work-tree check alone passes while every object lands
 *      somewhere else. Measured while seeding this exact fault.
 *
 * Not every git-using test needs this. `tests/unit/check-docs.test.ts` builds
 * throwaway "repositories" that are plain directories — it never invokes git,
 * so it was never exposed. `tests/unit/docs-references.test.ts` does run
 * `git ls-files`, but read-only and with no explicit env; nothing it does can
 * write, though an inherited `GIT_INDEX_FILE` would have it read a temporary
 * index rather than the real one. Anything that CREATES a repository, or runs
 * a git command that writes, belongs on this helper.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Variables that make git operate on a different repository than the cwd.
 * `GIT_CONFIG_*` and the identity variables are deliberately absent: those
 * change how git behaves, not which repository it behaves on, and this helper
 * sets them itself.
 */
const REDIRECTING = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

/**
 * A scratch repository must not inherit the developer's config either:
 * commit.gpgsign, init.defaultBranch, push.followTags and core.hooksPath would
 * all leak in and make results machine-dependent.
 */
const SANDBOX_GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Studio test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Studio test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
} as const;

/**
 * This process's environment with every `GIT_*` variable dropped, the sandbox's
 * own git config and identity added, and `extra` last.
 *
 * PATH gets `/usr/bin:/bin` appended because a hook's PATH can be minimal and
 * `git`, `date` and `sed` still have to resolve. Throws if `extra` reintroduces
 * a redirecting variable — before a git process exists, which is the only point
 * at which refusing still prevents the damage.
 *
 * `extra` is a plain string map — a set of overrides for a child, which is not
 * the same shape as this process's own environment.
 */
export function gitSandboxEnv(
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env))
    if (key.startsWith("GIT_")) delete env[key];
  Object.assign(env, SANDBOX_GIT_ENV, extra, {
    PATH: `${extra.PATH ?? process.env.PATH ?? ""}:/usr/bin:/bin`,
  });
  const leaked = REDIRECTING.filter((key) => env[key] !== undefined);
  if (leaked.length > 0)
    throw new Error(
      `git sandbox env would send git to another repository: ${leaked.join(", ")}`,
    );
  return env;
}

/**
 * Refuses to let a test `git init` a directory some repository already answers
 * for. `git rev-parse --absolute-git-dir` must FAIL in a brand-new temp
 * directory: if it succeeds, either the environment is redirecting git or the
 * directory sits inside a checkout, and `git init` would re-initialise THAT
 * repository — a write, and the one that caused this file to exist. Called
 * before init for that reason: afterwards the damage is done.
 */
export function assertUnclaimedDir(dir: string): void {
  const probe = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
    cwd: dir,
    env: gitSandboxEnv(),
    encoding: "utf8",
  });
  if (probe.status === 0)
    throw new Error(
      `git already answers for ${dir} with ${probe.stdout.trim()} — refusing to init`,
    );
}

/**
 * A path comparable with another: symlinks resolved (macOS puts temp dirs
 * under /var, a symlink to /private/var, so git's answers and the test's own
 * paths never match textually), and tolerant of a path not on disk — the
 * expected gitdir of a directory that has not been init'd yet is exactly that
 * case.
 */
function canonical(path: string): string {
  const abs = resolve(path.trim());
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

/**
 * Confirms the repository git is operating on is the one the test created:
 * both the work tree and, crucially, the GITDIR. Called after `git init` and
 * before the first commit — a second opinion on the pre-init probe, since
 * these two answers are what every later write follows.
 */
export function assertSandboxRepo(
  dir: string,
  answers: { toplevel: string; gitDir: string },
): void {
  if (canonical(answers.toplevel) !== canonical(dir))
    throw new Error(
      `git sandbox escaped: expected a work tree at ${dir}, git answered ${answers.toplevel}`,
    );
  if (canonical(answers.gitDir) !== canonical(join(dir, ".git")))
    throw new Error(
      `git sandbox escaped: expected the gitdir in ${dir}, git answered ${answers.gitDir}`,
    );
}
