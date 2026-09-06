/**
 * Creating a throwaway git repository from a test, without writing to a real one.
 *
 * Git exports an absolute `GIT_DIR` into the environment of every hook it runs
 * **when the repository is a linked worktree** — measured on git 2.55, and the
 * distinction matters because it is why this was missed:
 *
 *   plain checkout, pre-commit  -> GIT_INDEX_FILE=.git/index (RELATIVE), no GIT_DIR
 *   plain checkout, pre-push    -> neither
 *   linked worktree, pre-commit -> GIT_DIR=<main>/.git/worktrees/<name>, and an
 *                                  ABSOLUTE GIT_INDEX_FILE in it
 *   linked worktree, pre-push   -> GIT_DIR=<main>/.git/worktrees/<name>
 *
 * `.husky/pre-commit` and `.husky/pre-push` both run `npm run test:unit`, so a
 * unit test that shells out to git inherits that `GIT_DIR` — and an inherited
 * `GIT_DIR` outranks the child's cwd. `git init` in a temp directory then
 * re-initialises the CALLING worktree's gitdir. Reproduced in one second:
 *
 *   [harness] GIT_DIR="/private/tmp/repro/.git/worktrees/linked"
 *   warning: re-init: ignored --initial-branch=main
 *   [harness] absolute-git-dir -> /private/tmp/repro/.git/worktrees/linked
 *   fatal: cannot lock ref 'HEAD': is at 2882f7d but expected ca792c0
 *   AFTER: branch=side HEAD=2882f7d bare=true
 *
 * That is what happened to the branch adding tests/unit/pre-push-hook.test.ts:
 * the scratch commits landed on it, and `core.bare` flipped to true in the
 * SHARED config, so `git status` began failing with "this operation must be run
 * in a work tree" in every worktree at once. It only ever reproduced under a
 * hook — a bare `npm run test:unit` has no `GIT_DIR` to inherit — which is the
 * one context nobody tests in.
 *
 * So: never inherit, and never `git init` on trust.
 *
 *   * `gitSandboxEnv()` strips every inherited `GIT_*` variable and allows back
 *     only the sandbox's own; a caller cannot pass a `GIT_*` override at all.
 *   * `initSandboxRepo()` probes, inits and verifies under ONE env object, so
 *     the probe cannot drift from the write it guards, and no caller can init
 *     without it. The probe is what prevents; the checks after `git init` only
 *     detect, because `git init` is itself the write.
 *
 * Not every git-using test needs this. `tests/unit/check-docs.test.ts` builds
 * throwaway "repositories" that are plain directories — it never invokes git
 * (nor does scripts/check-docs.mjs), so it was never exposed.
 * `tests/unit/docs-references.test.ts` does run `git ls-files`, read-only, and
 * now does it on `gitSandboxEnv()` (#233): it never could write, but on the
 * inherited environment it read whichever index `GIT_INDEX_FILE`/`GIT_DIR`
 * named. Measured on git 2.55.0 and lint-staged 17.4.1: neither hands that
 * spec a partial index — every index a hook exports is the full one — so the
 * scrub is there for a harness or a wrapper that exports its own. The
 * wrong-population failure actually observed came from #232's leaked write
 * gutting the worktree's OWN index, which no scrub can fix: remove the
 * variables and git discovers the same bad index. That spec carries its own
 * floor for that half, and the two are not interchangeable.
 * Anything that CREATES a repository, or runs a git command that writes,
 * belongs on this helper.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * The only `GIT_*` variables a sandbox child is allowed to see. An allowlist
 * rather than a denylist of the redirecting ones: `GIT_CONFIG_COUNT` +
 * `GIT_CONFIG_KEY_n`/`VALUE_n` and `GIT_CONFIG_PARAMETERS` can set any config
 * at all (`core.worktree`, `core.hooksPath`), and git exports those to hooks
 * too, so naming the dangerous ones was never going to hold.
 *
 * `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_SYSTEM` are pinned at /dev/null so the
 * developer's own `commit.gpgsign`, `init.defaultBranch`, `push.followTags` and
 * `core.hooksPath` cannot decide what a test measures.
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
 * This process's environment with every `GIT_*` variable dropped and the
 * sandbox's own added back, plus `extra` (a `GIT_`-prefixed key there is
 * refused, naming it — thrown before a git process exists, which is the only
 * moment at which refusing still prevents a write).
 *
 * PATH gets `/usr/bin:/bin` appended because a hook's PATH can be minimal and
 * `git`, `date` and `sed` still have to resolve.
 */
export function gitSandboxEnv(
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const smuggled = Object.keys(extra).filter((key) => key.startsWith("GIT_"));
  if (smuggled.length > 0)
    throw new Error(
      `git sandbox env refuses GIT_* overrides: ${smuggled.join(", ")}`,
    );
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env))
    if (key.startsWith("GIT_")) delete env[key];
  Object.assign(env, extra, SANDBOX_GIT_ENV, {
    PATH: `${extra.PATH ?? process.env.PATH ?? ""}:/usr/bin:/bin`,
  });
  const leaked = Object.keys(env).filter(
    (key) => key.startsWith("GIT_") && !(key in SANDBOX_GIT_ENV),
  );
  if (leaked.length > 0)
    throw new Error(`git sandbox env still carries: ${leaked.join(", ")}`);
  return env;
}

/**
 * A path comparable with another: symlinks resolved (macOS puts temp dirs under
 * /var, a symlink to /private/var, so git's answers never match textually), and
 * tolerant of a path not on disk — the expected gitdir of a directory that has
 * not been init'd yet is exactly that.
 */
function canonical(path: string): string {
  const absolute = resolve(path.trim());
  try {
    return realpathSync(absolute);
  } catch {
    try {
      return join(realpathSync(dirname(absolute)), basename(absolute));
    } catch {
      return absolute;
    }
  }
}

/**
 * `git init` in `dir`, but only after proving nothing else answers for it.
 *
 * The probe, the init and the verification all run under the SAME `env` — the
 * one the caller will keep using — because a probe that reads a different
 * environment than the write it guards proves nothing about the write. Pass
 * the env from `gitSandboxEnv()`.
 *
 * `git rev-parse --absolute-git-dir` must FAIL in a virgin directory. If it
 * answers, either the environment redirects git or the directory sits inside a
 * checkout, and `git init` would re-initialise THAT repository.
 */
export function initSandboxRepo(
  dir: string,
  env: NodeJS.ProcessEnv,
  branch = "main",
): void {
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });

  const claimed = git("rev-parse", "--absolute-git-dir");
  if (claimed.status === 0)
    throw new Error(
      `git already answers for ${dir} with ${claimed.stdout.trim()} — refusing to init`,
    );

  const init = git("init", "--quiet", "-b", branch);
  if (init.status !== 0)
    throw new Error(`git init failed in ${dir}: ${init.stderr}`);

  // After the write, so these detect rather than prevent — kept because they
  // cost one rev-parse each and are the second opinion if the probe is ever
  // separated from the init again. The GITDIR is the one that matters: with
  // GIT_DIR set and no GIT_WORK_TREE, git reports the CWD as the work tree, so
  // a work-tree check alone passes while every object lands elsewhere.
  const toplevel = git("rev-parse", "--show-toplevel").stdout;
  const gitDir = git("rev-parse", "--absolute-git-dir").stdout;
  if (canonical(toplevel) !== canonical(dir))
    throw new Error(
      `git sandbox escaped: expected a work tree at ${dir}, git answered ${toplevel.trim()}`,
    );
  if (canonical(gitDir) !== canonical(join(dir, ".git")))
    throw new Error(
      `git sandbox escaped: expected the gitdir in ${dir}, git answered ${gitDir.trim()}`,
    );
}
