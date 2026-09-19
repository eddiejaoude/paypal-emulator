// A subprocess environment with every GIT_* variable removed.
//
// Git exports GIT_DIR (and, in a linked worktree, an absolute
// GIT_INDEX_FILE) into the environment of every hook it runs, and
// .husky/pre-push runs scripts that shell out to git. Inherited, those
// variables outrank the child's cwd: a `git init` in a temp dir
// re-initialises the CALLING worktree's gitdir, and a read-only call reads
// whichever index or repository the variable names rather than the
// checkout's. tests/support/git-sandbox.ts carries the measured table of
// what each hook exports, and #233's write-through is the incident the
// rule exists because of.
//
// The strip is keyed on the GIT_ prefix rather than a list of the
// redirecting variables, for the reason gitSandboxEnv's allowlist exists:
// GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_PARAMETERS can carry any
// config at all, so naming the dangerous ones was never going to hold.
//
// Shared by tests/support/git-sandbox.ts (which layers its own sandbox
// pins back on top) and scripts/coverage-gate.mjs (which wants the strip
// and nothing else). It lives in scripts/ rather than tests/support
// because a plain `node` script cannot import a test helper written in TS.

/**
 * `env` (default: this process's own) minus every `GIT_*` variable.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export const scrubGitEnv = (env = process.env) => {
  const clean = { ...env };
  for (const key of Object.keys(clean))
    if (key.startsWith("GIT_")) delete clean[key];
  return clean;
};
