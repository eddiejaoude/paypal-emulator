/**
 * Tests for `.husky/pre-push` — the machine of record (#170, #232).
 *
 * With GitHub Actions disabled, that hook is the only thing between a commit
 * and `main`, and it was the one file in the repo with no test. The failure it
 * has to be protected from is not "a gate is missing" but "a gate stopped
 * aborting": someone wraps a step in `|| true`, or moves a `run` call into a
 * pipeline where the exit status no longer propagates, and the hook keeps
 * printing that every gate passed while proving less every push.
 *
 * So the hook is run for real — the file in `.husky/`, under `sh -e` (its own
 * shebang is `sh`, and the `set -e` at its top is the same thing) and under
 * `bash -e` as well, because #225's review verified both by hand and the two
 * must not diverge. What is faked is only the five programs it drives: `npm`,
 * `npx`, `node`, `ssh` and `gitleaks` are replaced by stubs on PATH that append
 * their argv to a log and exit 0, except for one chosen command which exits 1.
 * Almost every assertion below is on the DECISION the hook made — its exit
 * status and which commands it actually invoked — never on the text it
 * printed. A test of banner strings gets deleted the first time someone
 * rewords a message, and takes the real coverage with it. What the real
 * gitleaks decides about a real secret is tests/unit/secret-scan.test.ts.
 *
 * The named exceptions are the refusals where the message IS the
 * deliverable. The transport refusal (#307): a push refused without the value
 * that was read, the host it was read for, and the two lines that fix it is a
 * push that gets retried with `--no-verify`. The Node pin refusal (#836): a
 * refusal that does not say `nvm use`, or prints an empty reason when `node`
 * never answered, leaves the reader nothing to act on. Those cases assert the
 * fragments a reader acts on, not the sentences around them.
 *
 * `git` is deliberately NOT stubbed. The preamble's whole job is reading a real
 * repository (`git rev-parse HEAD`, `git diff HEAD --`, `git ls-files`), so
 * every case runs against a scratch clone with two commits and an `origin` it
 * can fetch, and answers the question a real push asks.
 *
 * Out of scope, by the issue: the hook's own bypass. `--no-verify` is git's,
 * and it is the only one left — husky, and with it `HUSKY=0`, went when
 * `core.hooksPath` moved to the tracked `.husky` (#288). What IS in scope
 * since then is whether git runs the hook at all: see "hook delivery" at the
 * bottom of this file.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitSandboxEnv, initSandboxRepo } from "../support/git-sandbox";
import { CHECKS, E2E_SCRIPT, EXAMPLES } from "../../scripts/example-gate.mjs";

const ROOT = resolve(__dirname, "../..");

/**
 * The files under test, overridable so the seeded-fault runs this repo's
 * standard demands — break the guard, watch it go red, restore it — can be
 * done against a scratch COPY rather than by editing the tracked hook, which
 * is how a break gets committed. Unset, these are the real files.
 *
 * The override is refused whenever npm is the caller ($npm_lifecycle_event is
 * set by `npm run test:unit`, and by the hook's step 6): a stale export in
 * somebody's profile would otherwise have all 72 hook runs prove a file the
 * repo does not ship, silently, inside the gate. The seeded runs go through
 * `npx vitest run` directly, which sets it to "npx" — hence the exact test
 * for the one value npm scripts use.
 */
function fileUnderTest(variable: string, tracked: string): string {
  const override = process.env[variable];
  if (override === undefined) return join(ROOT, tracked);
  if (process.env.npm_lifecycle_event === "test:unit")
    throw new Error(
      `${variable} is set (${override}) while running under npm run test:unit. The gate must test the tracked ${tracked}`,
    );
  console.warn(`[pre-push spec] ${variable} honored: ${override}`);
  return override;
}

const HOOK = fileUnderTest("PRE_PUSH_HOOK_UNDER_TEST", ".husky/pre-push");
const CI_WORKFLOW = fileUnderTest(
  "CI_WORKFLOW_UNDER_TEST",
  ".github/workflows/ci.yml",
);

/**
 * Every command the hook runs, in order, with the step it belongs to. Step 13
 * is two commands because `coverage_merge_and_gate` chains merge into gate.
 * This list is not documentation: the happy-path case asserts the invocation
 * log EQUALS the advisory below plus this list, so a gate added, removed,
 * reordered or renamed lands here.
 */
const GATES = [
  { step: 1, command: "npm run format:check" },
  { step: 2, command: "npm run check:docs" },
  { step: 3, command: "npm run lint" },
  { step: 4, command: "npm run typecheck" },
  { step: 5, command: "npx playwright test --forbid-only --list" },
  { step: 6, command: "npm run test:unit -- --allowOnly=false" },
  { step: 7, command: "npm run test:unit:populated" },
  { step: 8, command: "npm run build" },
  { step: 9, command: "npm run docs:export" },
  { step: 10, command: "npm run audit:prod" },
  { step: 11, command: "npm run examples:check" },
  { step: 12, command: "npm run test:e2e:coverage" },
  { step: 13, command: "npm run coverage:merge" },
  { step: 13, command: "npm run coverage:gate -- origin/main" },
  { step: 14, command: "npm run examples:e2e -- origin/main" },
] as const;

const ALL_GATES = GATES.map((g) => g.command);

/**
 * The one thing the hook runs that is NOT a gate (#338): the online check of
 * whether the pinned PayPal OpenAPI documents are still what upstream `main`
 * serves. It runs before the gates, and its failure is a note — see the
 * advisory describe block at the bottom of the fail-closed section for why a
 * refusal there would be the wrong severity.
 */
const ADVISORY = "node scripts/openapi-drift.mjs";

/**
 * The refusal that runs after the preamble and before the advisory (#836):
 * the Node on PATH against the major `.nvmrc` pins. What the script decides
 * for each `.nvmrc` is tests/unit/check-node-version.test.ts; here it is only
 * whether the hook stops when it says no.
 */
const NODE_CHECK = "node scripts/check-node-version.mjs";

/** Everything a passing hook run invokes, in order. */
const ALL_INVOCATIONS = [NODE_CHECK, ADVISORY, ...ALL_GATES];

/** The hook's shebang is `sh`; #225 verified bash by hand, so both are held. */
const SHELLS = ["sh", "bash"] as const;
type Shell = (typeof SHELLS)[number];

const ZERO = "0".repeat(40);

/** What the scratch tree looks like when the hook runs. */
type Tree = "clean" | "modified" | "staged" | "untracked";

interface Invocation {
  shell: Shell;
  /** `null` = a hand run (no arguments at all), as `bash .husky/pre-push`. */
  args: string[] | null;
  stdin: string;
  /** The one logged command line that exits 1; every other stub exits 0. */
  fail?: string;
  tree?: Tree;
  /** Extra environment: what the `ssh` stub answers `ssh -G` with, or a PATH. */
  env?: Record<string, string>;
  /** `git config` pairs set in the scratch repository before the hook runs. */
  config?: [string, string][];
}

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
  /** One line per stubbed command, in invocation order: `npm run lint`. */
  log: string[];
  /** One line per `ssh` invocation: `ssh -G git@github.test`. */
  sshProbes: string[];
  /** One line per `gitleaks` invocation: the `--log-opts` range it scanned. */
  scans: string[];
}

// ─────────────────────────────────────────────────────── sandbox: stubs & repos

const sandbox = mkdtempSync(join(tmpdir(), "paypal-emulator-pre-push-"));
const stubDir = join(sandbox, "bin");
const logDir = join(sandbox, "log");
const repoDir = join(sandbox, "repo");
const template = join(sandbox, "template");
const noScannerDir = join(sandbox, "bin-no-gitleaks");
const oldGitDir = join(sandbox, "bin-old-git");

/**
 * PATH on a machine with no gitleaks: every stub but that one, a link to the
 * `git` this run uses, and the rest of PATH minus any directory holding a
 * `gitleaks`. Homebrew puts gitleaks beside git in /opt/homebrew/bin, so the
 * link is what keeps git once that directory goes.
 */
const PATH_WITHOUT_GITLEAKS = [
  noScannerDir,
  ...(process.env.PATH ?? "")
    .split(":")
    .filter((dir) => dir !== "" && !existsSync(join(dir, "gitleaks"))),
].join(":");

/**
 * The one environment every git child gets — the same object the sandbox is
 * probed and created under, so the probe cannot drift from the writes it
 * guards. Why it is scrubbed rather than inherited:
 * tests/support/git-sandbox.ts. Short version — this spec runs inside the
 * hooks it tests, git exports GIT_DIR to a linked worktree's hooks, and an
 * inherited GIT_DIR sends `git init` at the calling worktree's gitdir.
 */
const CHILD_ENV = gitSandboxEnv();

async function exec(
  file: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const {
    promise,
    resolve: done,
    reject,
  } = Promise.withResolvers<{
    code: number;
    stdout: string;
    stderr: string;
  }>();
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? CHILD_ENV,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  child.on("error", reject);
  child.on("close", (code, signal) => {
    if (code === null) reject(new Error(`${file} killed by ${signal}`));
    else done({ code, stdout, stderr });
  });
  child.stdin.on("error", (err: NodeJS.ErrnoException) => {
    // A hook that refuses the push — a preamble rejection, a failing `sh -e`
    // step — exits before it drains stdin, and this write then races the close
    // and lands EPIPE. That is the child's decision to stop reading, and its
    // exit code still arrives through `close` above; it is not a failure of
    // the write. On a loaded machine that race is lost often enough to abort
    // an otherwise-green `test:unit` with an unhandled EPIPE that names this
    // file and nothing actionable (pre-existing, measured under load by
    // Reporter239 during #241). Any other stdin error is real and surfaces.
    if (err.code !== "EPIPE") reject(err);
  });
  child.stdin.end(opts.input ?? "");
  return promise;
}

/** Runs git in a scratch repository, or throws with git's own stderr. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await exec("git", args, { cwd });
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

/**
 * `npm`, `npx` and `node` — the only three programs the hook drives. They log
 * their argv and exit 0, unless the line matches $STUB_FAIL exactly, in which
 * case they exit $STUB_EXIT (1 unless a case says otherwise: the freshness
 * advisory distinguishes drift, 1, from an unreadable upstream, 2, and the
 * hook words its note from that number). `node` used to be stubbed only so
 * the log stayed a complete account of what ran; since #338 the hook really
 * does call it.
 */
function writeStubs(): void {
  mkdirSync(stubDir, { recursive: true });
  for (const name of ["npm", "npx", "node"]) {
    const path = join(stubDir, name);
    writeFileSync(
      path,
      [
        "#!/bin/sh",
        `line="${name} $*"`,
        'printf \'%s\\n\' "$line" >>"$STUB_LOG"',
        '[ "$line" = "$STUB_FAIL" ] && exit "${STUB_EXIT:-1}"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(path, 0o755);
  }
  // `ssh -G <destination>`, answering with the keepalive the case asked for,
  // and logging its argv separately so the gate log stays a list of gates and
  // a case can assert WHICH destination was probed. That destination is the
  // whole point of the hook parsing the URL itself: handed
  // `git@host:owner/repo.git`, ssh reports a hostname of
  // `host:owner/repo.git`, which matches no Host stanza and would refuse a
  // correctly configured push. No $STUB_SSH_INTERVAL is the wrapper with no
  // `-G` to ask (plink, a corporate shim).
  //
  // `ssh-alt` is the same thing with a keepalive always set, which is how a
  // case proves the probe ran the program git would have dialled with rather
  // than a bare `ssh`: a developer carrying keepalives in core.sshCommand or
  // GIT_SSH_COMMAND is exactly the person a probe of the wrong program would
  // refuse. GIT_SSH_COMMAND itself cannot be tested here, by design:
  // gitSandboxEnv refuses every GIT_* override.
  for (const [name, interval] of [
    ["ssh", '"$STUB_SSH_INTERVAL"'],
    ["ssh-alt", "20"],
  ] as const) {
    const path = join(stubDir, name);
    writeFileSync(
      path,
      [
        "#!/bin/sh",
        `printf '%s\\n' "${name} $*" >>"$STUB_SSH_LOG"`,
        name === "ssh" ? '[ -n "$STUB_SSH_INTERVAL" ] || exit 255' : ":",
        `printf 'serveralivecountmax 3\\nserveraliveinterval %s\\n' ${interval}`,
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(path, 0o755);
  }
  // `gitleaks`, logging to its own file for the reason ssh does: the gate log
  // stays a list of gates. It logs only the `--log-opts` value, the RANGE,
  // which is the decision and the half of the secret scan that goes wrong
  // silently; the output flags around it are wiring and are not held here.
  // A range equal to $STUB_FAIL is how a case plays a scan that found a
  // secret. No `--log-opts` at all logs an empty line, which no case expects.
  const scanner = join(stubDir, "gitleaks");
  writeFileSync(
    scanner,
    [
      "#!/bin/sh",
      'range=""',
      'for arg in "$@"; do',
      '  case "$arg" in --log-opts=*) range=${arg#--log-opts=} ;; esac',
      "done",
      'printf \'%s\\n\' "$range" >>"${STUB_SCAN_LOG:-/dev/null}"',
      '[ "$range" = "$STUB_FAIL" ] && exit 1',
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(scanner, 0o755);
  mkdirSync(noScannerDir, { recursive: true });
  for (const name of ["npm", "npx", "node", "ssh", "ssh-alt"])
    symlinkSync(join(stubDir, name), join(noScannerDir, name));
  const gitHome = (process.env.PATH ?? "")
    .split(":")
    .find((dir) => dir !== "" && existsSync(join(dir, "git")));
  if (gitHome === undefined) throw new Error("no git on PATH");
  symlinkSync(join(gitHome, "git"), join(noScannerDir, "git"));
  // A git older than 2.36: the real one, except that `--remerge-diff` is
  // refused the way such a git refuses it, with exit 128. Everything else the
  // hook asks a real repository still gets a real answer.
  mkdirSync(oldGitDir, { recursive: true });
  const oldGit = join(oldGitDir, "git");
  writeFileSync(
    oldGit,
    [
      "#!/bin/sh",
      'for arg in "$@"; do',
      '  if [ "$arg" = "--remerge-diff" ]; then',
      "    echo 'fatal: unrecognized argument: --remerge-diff' >&2",
      "    exit 128",
      "  fi",
      "done",
      `exec '${join(gitHome, "git")}' "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(oldGit, 0o755);
}

let headSha = "";
let parentSha = "";

/** Two commits on `main`, and an `origin` the coverage step can really fetch. */
async function buildTemplate(): Promise<void> {
  for (const dir of [template, repoDir, logDir])
    mkdirSync(dir, { recursive: true });
  // The probe, the init and the verification happen inside initSandboxRepo,
  // under CHILD_ENV — the same env every git call below uses, so the probe
  // reads the environment of the write it guards. An unscrubbed env
  // re-initialised a real worktree's gitdir once; this is that fix.
  //
  // The guarantee is that initSandboxRepo cannot init without probing — NOT
  // that this file cannot init at all: a raw `git(template, "init")` here
  // would bypass the probe and no test would notice. What still protects a
  // real repository in that case is CHILD_ENV, one layer down. Two
  // independent bypasses deep, not airtight.
  initSandboxRepo(template, CHILD_ENV);
  writeFileSync(join(template, "tracked.txt"), "first\n");
  await git(template, "add", "tracked.txt");
  await git(template, "commit", "--quiet", "-m", "first");
  writeFileSync(join(template, "tracked.txt"), "second\n");
  await git(template, "commit", "--quiet", "-am", "second");
  headSha = await git(template, "rev-parse", "HEAD");
  parentSha = await git(template, "rev-parse", "HEAD~1");
}

let repos = 0;

/**
 * A fresh clone per invocation. Not an extravagance: the coverage step runs a
 * real `git fetch`, which takes a lock on FETCH_HEAD, so two hook runs sharing a
 * repository would fight each other once these all run in parallel.
 */
async function scratchRepo(
  tree: Tree,
  config: [string, string][] = [],
): Promise<string> {
  const dir = join(repoDir, String(repos++));
  await git(repoDir, "clone", "--local", "--quiet", template, dir);
  for (const [key, value] of config) await git(dir, "config", key, value);
  if (tree === "modified" || tree === "staged")
    writeFileSync(join(dir, "tracked.txt"), "uncommitted\n");
  if (tree === "staged") await git(dir, "add", "tracked.txt");
  if (tree === "untracked") writeFileSync(join(dir, "scratch.md"), "notes\n");
  return dir;
}

/** A stub's log, or an empty list when it was never called. */
function logLines(path: string): string[] {
  return existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean)
    : [];
}

async function runHook(inv: Invocation): Promise<Outcome> {
  const cwd = await scratchRepo(inv.tree ?? "clean", inv.config ?? []);
  const log = `${cwd}.log`;
  const sshLog = `${cwd}.ssh`;
  const scanLog = `${cwd}.scan`;
  const { code, stdout, stderr } = await exec(
    inv.shell,
    ["-e", HOOK, ...(inv.args ?? [])],
    {
      cwd,
      input: inv.stdin,
      env: gitSandboxEnv({
        PATH: `${stubDir}:${process.env.PATH ?? ""}`,
        STUB_LOG: log,
        STUB_FAIL: inv.fail ?? "",
        STUB_SSH_LOG: sshLog,
        STUB_SCAN_LOG: scanLog,
        ...inv.env,
      }),
    },
  );
  return {
    code,
    stdout,
    stderr,
    log: logLines(log),
    sshProbes: logLines(sshLog),
    scans: logLines(scanLog),
  };
}

// ─────────────────────────────────────────────────────────────── the two plans

/** A line of git's stdin: `<local-ref> <local-sha> <remote-ref> <remote-sha>`. */
function refLine(
  localRef: string,
  localSha: string,
  remoteRef: string,
  remoteSha: string,
): string {
  return `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`;
}

/** The ordinary case: this branch, at the commit that is checked out. */
function headLine(): string {
  return refLine("refs/heads/main", headSha, "refs/heads/main", ZERO);
}

/**
 * Git's own argv for the hook: remote name, remote URL. The URL is deliberately
 * unreachable rather than the real `git@github.com:…` — the hook reads `$2` to
 * decide whether the push rides an SSH connection it has to check (#307), and
 * it must not be able to reach GitHub from inside the gate. `file://` is also
 * the answer to "not an ssh transport", so every preamble case below leaves
 * that check inert and the transport cases pass their own URL. The `origin`
 * the hook's coverage step fetches is the scratch clone's own, which points at
 * the local template.
 */
const GIT_ARGS = ["origin", "file:///nonexistent/paypal-emulator.git"];

interface Preamble {
  name: string;
  /** What the hook must DECIDE, which is all a caller can observe. */
  decision: "gates" | "skip" | "refuse";
  args?: string[] | null;
  stdin?: () => string;
  tree?: Tree;
  /** What the `ssh` stub answers; absent means it has no `-G` to ask. */
  env?: Record<string, string>;
  /** `git config` pairs set in the scratch repository before the hook runs. */
  config?: [string, string][];
  /** The one `ssh` argv line expected, or `null` for "ssh is not involved". */
  probes?: string | null;
}

const PREAMBLE: Preamble[] = [
  { name: "a ref line at HEAD", decision: "gates", stdin: headLine },
  // `$#` is what says whether git is calling, because an up-to-date push hands
  // the hook an EMPTY ref list — so "did I read a line" cannot answer it.
  { name: "no arguments (a hand run)", decision: "gates", args: null },
  // --follow-tags sends the tag line ALONGSIDE the branch line; refusing that
  // is what teaches people --no-verify.
  {
    name: "a tag line alongside the branch line",
    decision: "gates",
    stdin: () =>
      refLine("refs/tags/v1", parentSha, "refs/tags/v1", ZERO) + headLine(),
  },
  // Untracked files are a warning, not a refusal: scratch notes are normal.
  {
    name: "untracked files",
    decision: "gates",
    tree: "untracked",
    stdin: headLine,
  },
  {
    name: "a deletion",
    decision: "skip",
    stdin: () => refLine("refs/heads/gone", ZERO, "refs/heads/gone", headSha),
  },
  // Keyed on the remote ref, and checked BEFORE the not-HEAD refusal: the sha
  // here is HEAD~1, so a tag falling through would be refused as "not HEAD".
  {
    name: "a tag alone",
    decision: "skip",
    stdin: () => refLine("refs/tags/v1", parentSha, "refs/tags/v1", ZERO),
  },
  {
    name: "a ref already at the pushed sha",
    decision: "skip",
    stdin: () =>
      refLine("refs/heads/main", headSha, "refs/heads/main", headSha),
  },
  { name: "an empty ref list with arguments", decision: "skip" },
  // The gates measure the checked-out tree; git publishes a commit. When those
  // are not the same thing the hook has to refuse rather than green-light.
  {
    name: "a ref that is not HEAD",
    decision: "refuse",
    stdin: () => refLine("refs/heads/main", parentSha, "refs/heads/main", ZERO),
  },
  {
    name: "a modified tracked file",
    decision: "refuse",
    tree: "modified",
    stdin: headLine,
  },
  // Staged counts too — `git diff --quiet HEAD --` sees the index. Drop the
  // `HEAD` from it and a staged-only change walks through; this case is why.
  {
    name: "a staged tracked file",
    decision: "refuse",
    tree: "staged",
    stdin: headLine,
  },
];

/**
 * The transport, which git dials BEFORE this hook runs and then holds open for
 * the whole gate. Over SSH with no keepalive the remote closes that idle
 * connection first, so every gate passes and git dies writing to a socket that
 * is already gone: exit 141, no error line, and a branch that did not move
 * (#307, measured three times in a row on git 2.55). Keepalives apply at the
 * dial, which has already happened, so the hook cannot repair the connection
 * it was handed — it can only decline to spend five minutes on one that will
 * not be there at the end.
 *
 * `probes` is the destination the hook must ask about, and it is the half of
 * this that fails silently: ssh answers for ANY string, so a destination the
 * URL did not name reads back as "no keepalive" and refuses a push that was
 * configured correctly. The user is part of it because `Match user git` is a
 * real way to carry the setting and only matches when the user is there.
 *
 * A `.test` host throughout (RFC 6761): the probe is stubbed, and a typo that
 * reached the network would resolve to nothing rather than to GitHub.
 */
const SSH_URL = "git@github.test:owner/repo.git";
const SSH_DEST = "ssh -G git@github.test";

const TRANSPORT: Preamble[] = [
  {
    name: "an ssh remote with no keepalive",
    decision: "refuse",
    args: ["origin", SSH_URL],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: SSH_DEST,
  },
  // The bound is a budget, not a measured server timeout: #307 has the
  // connection gone by the end of a 5m57s gate and nothing measured about
  // where in between, so 300s (at most one probe inside a gate that long) is
  // treated as none. 299 is the other side of it, and the pair is what makes a
  // `-ge 100` or a dropped comparison fail rather than pass.
  {
    name: "an ssh remote probing once per gate at most (300s)",
    decision: "refuse",
    args: ["origin", SSH_URL],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "300" },
    probes: SSH_DEST,
  },
  {
    name: "an ssh remote one second under that bound (299s)",
    decision: "gates",
    args: ["origin", SSH_URL],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "299" },
    probes: SSH_DEST,
  },
  {
    name: "an ssh remote with keepalives",
    decision: "gates",
    args: ["origin", SSH_URL],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "20" },
    probes: SSH_DEST,
  },
  // The URL shapes, each of which git hands the hook verbatim. A port must not
  // be read as the host, `git+ssh` and `ssh+git` are ssh transports in git and
  // were skipped entirely by the first draft, and the bracketed IPv6 forms
  // must lose their brackets: ssh -G reports `hostname [::1]` when they are
  // left on, which is not a host any stanza names.
  {
    name: "an ssh url with a port and no keepalive",
    decision: "refuse",
    args: ["origin", "ssh://git@github.test:2222/owner/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: SSH_DEST,
  },
  {
    name: "a git+ssh url with no keepalive",
    decision: "refuse",
    args: ["origin", "git+ssh://git@github.test/owner/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: SSH_DEST,
  },
  {
    name: "a scp-like ipv6 literal with a user and no keepalive",
    decision: "refuse",
    args: ["origin", "git@[2001:db8::1]:owner/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: "ssh -G git@2001:db8::1",
  },
  {
    name: "a bare ipv6 literal with keepalives",
    decision: "gates",
    args: ["origin", "ssh://[2001:db8::1]:2222/owner/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "20" },
    probes: "ssh -G 2001:db8::1",
  },
  // Not knowing is not a reason to refuse a push: this one says so and runs.
  {
    name: "an ssh wrapper with no -G to ask",
    decision: "gates",
    args: ["origin", SSH_URL],
    stdin: headLine,
    probes: SSH_DEST,
  },
  // The program that dials is the program that must be asked, or the refusal's
  // own escape hatch stops working: a developer who sets keepalives through
  // core.sshCommand (or GIT_SSH_COMMAND) would still be refused by a probe
  // that ran a bare `ssh`. `ssh-alt` answers 20 while `ssh` answers 0, so the
  // decision says which one ran.
  {
    name: "keepalives carried by core.sshCommand",
    decision: "gates",
    args: ["origin", SSH_URL],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    config: [["core.sshCommand", "ssh-alt"]],
    probes: "ssh-alt -G git@github.test",
  },
  {
    name: "an https remote",
    decision: "gates",
    args: ["origin", "https://github.test/owner/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: null,
  },
  {
    name: "a git protocol remote",
    decision: "gates",
    args: ["origin", "git://github.test/owner/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: null,
  },
  {
    name: "a local path remote",
    decision: "gates",
    args: ["origin", "/tmp/mirrors/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: null,
  },
  // A colon is what makes the scp-like form, so a path with one in it is the
  // case that decides whether "has a slash before the colon" is really the
  // test. Read as a remote, this would probe a host called `/tmp/weird`.
  {
    name: "a local path with a colon in it",
    decision: "gates",
    args: ["origin", "/tmp/weird:name/repo.git"],
    stdin: headLine,
    env: { STUB_SSH_INTERVAL: "0" },
    probes: null,
  },
];

/** One case's run: the same shape whether it is a preamble or a transport case. */
function invocation(shell: Shell, c: Preamble): Invocation {
  return {
    shell,
    args: c.args === null ? null : (c.args ?? GIT_ARGS),
    stdin: c.stdin?.() ?? "",
    tree: c.tree,
    env: c.env,
    config: c.config,
  };
}

/**
 * The secret scan (#834), which runs before everything else and decides on
 * what the push PUBLISHES rather than on the tree the gates measure: so a tag
 * and an up-to-date ref, which spend no gates, are still scanned, and only a
 * deletion publishes nothing. `scans` is the range of every scan gitleaks was
 * handed, which is the half that fails silently: a range that misses the
 * pushed tip scans nothing and passes. Every range leads with
 * `--remerge-diff`, without which a merge commit has no diff for gitleaks to
 * read and a secret added while resolving one passes.
 */
interface ScanCase extends Preamble {
  scans: () => string[];
  /** The range that plays a found secret: the stub exits 1 on it. */
  finds?: () => string;
}

/** A well-formed sha no scratch repository has. */
const UNKNOWN_SHA = "1".repeat(40);

const SCAN: ScanCase[] = [
  {
    name: "a new branch",
    decision: "gates",
    stdin: headLine,
    scans: () => [`--remerge-diff ${headSha} --not --remotes=origin`],
  },
  {
    name: "an update whose remote tip this clone has",
    decision: "gates",
    stdin: () =>
      refLine("refs/heads/main", headSha, "refs/heads/main", parentSha),
    scans: () => [
      `--remerge-diff ${headSha} --not --remotes=origin ${parentSha}`,
    ],
  },
  // gitleaks 8.30.1 answers a `git log` that fails on an unknown object with
  // "no leaks found" and exit 0, so handing it this sha would turn the whole
  // scan into a pass. Left out, the range only grows.
  {
    name: "an update whose remote tip this clone lacks",
    decision: "gates",
    stdin: () =>
      refLine("refs/heads/main", headSha, "refs/heads/main", UNKNOWN_SHA),
    scans: () => [`--remerge-diff ${headSha} --not --remotes=origin`],
  },
  {
    name: "a hand run",
    decision: "gates",
    args: null,
    scans: () => [`--remerge-diff ${headSha} --not --remotes=origin`],
  },
  // The empty range: scanned as 0 commits and allowed, with no gates spent.
  {
    name: "a branch with no new commits",
    decision: "skip",
    stdin: () =>
      refLine("refs/heads/main", headSha, "refs/heads/main", headSha),
    scans: () => [
      `--remerge-diff ${headSha} --not --remotes=origin ${headSha}`,
    ],
  },
  {
    name: "a tag alone",
    decision: "skip",
    stdin: () => refLine("refs/tags/v1", parentSha, "refs/tags/v1", ZERO),
    scans: () => [`--remerge-diff ${parentSha} --not --remotes=origin`],
  },
  {
    name: "a deletion",
    decision: "skip",
    stdin: () => refLine("refs/heads/gone", ZERO, "refs/heads/gone", headSha),
    scans: () => [],
  },
  {
    name: "a secret in the pushed commits",
    decision: "refuse",
    stdin: headLine,
    finds: () => `--remerge-diff ${headSha} --not --remotes=origin`,
    scans: () => [`--remerge-diff ${headSha} --not --remotes=origin`],
  },
  {
    name: "no gitleaks on PATH",
    decision: "refuse",
    stdin: headLine,
    env: { PATH: PATH_WITHOUT_GITLEAKS },
    scans: () => [],
  },
  // Nothing is published, so there is nothing to scan and no scanner needed.
  {
    name: "no gitleaks on PATH, deleting only",
    decision: "skip",
    stdin: () => refLine("refs/heads/gone", ZERO, "refs/heads/gone", headSha),
    env: { PATH: PATH_WITHOUT_GITLEAKS },
    scans: () => [],
  },
  // gitleaks 8.30.1 answers a `git log` that fails on an unrecognized option
  // with "no leaks found" and exit 0, so scanning on this git would pass a
  // push with nothing scanned. Refused before gitleaks runs.
  {
    name: "a git without --remerge-diff",
    decision: "refuse",
    stdin: headLine,
    env: { PATH: `${oldGitDir}:${stubDir}:${process.env.PATH ?? ""}` },
    scans: () => [],
  },
];

const outcomes = new Map<string, Outcome>();

/** The recorded run of one case, or a loud failure if the plan missed it. */
function outcome(id: string): Outcome {
  const found = outcomes.get(id);
  if (!found) throw new Error(`no outcome recorded for ${id}`);
  return found;
}

const HAPPY_PATH = "pre:sh:a ref line at HEAD";

beforeAll(async () => {
  writeStubs();
  await buildTemplate();
  // Every hook run is independent (its own clone, its own log), so they all go
  // at once: 72 five-minute gates, stubbed, in about a second.
  const plan: [string, Invocation][] = [];
  for (const shell of SHELLS) {
    GATES.forEach((gate, index) =>
      plan.push([
        `fail:${shell}:${index}`,
        { shell, args: GIT_ARGS, stdin: headLine(), fail: gate.command },
      ]),
    );
    for (const [id, env] of [
      ["drift", undefined],
      ["unreachable", { STUB_EXIT: "2" }],
    ] as const)
      plan.push([
        `advisory:${shell}:${id}`,
        { shell, args: GIT_ARGS, stdin: headLine(), fail: ADVISORY, env },
      ]);
    plan.push([
      `node:${shell}`,
      { shell, args: GIT_ARGS, stdin: headLine(), fail: NODE_CHECK },
    ]);
    for (const c of PREAMBLE)
      plan.push([`pre:${shell}:${c.name}`, invocation(shell, c)]);
    for (const c of TRANSPORT)
      plan.push([`tx:${shell}:${c.name}`, invocation(shell, c)]);
    for (const c of SCAN)
      plan.push([
        `scan:${shell}:${c.name}`,
        { ...invocation(shell, c), fail: c.finds?.() },
      ]);
  }
  await Promise.all(
    plan.map(async ([id, inv]) => void outcomes.set(id, await runHook(inv))),
  );
}, 120_000);

afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

// ───────────────────────────────────────────────────────────────── fail-closed

describe("pre-push fail-closed: a failing step aborts the push", () => {
  for (const shell of SHELLS)
    for (const [index, gate] of GATES.entries())
      it(`${shell}: step ${gate.step} (${gate.command}) aborts, and nothing after it runs`, () => {
        const run = outcome(`fail:${shell}:${index}`);

        expect(run.code).toBeGreaterThan(0);
        // The prefix says two things at once: every earlier step ran, in order,
        // and no command from a later step ran at all.
        expect(run.log).toEqual([
          NODE_CHECK,
          ADVISORY,
          ...ALL_GATES.slice(0, index + 1),
        ]);
        for (const later of ALL_GATES.slice(index + 1))
          expect(run.log).not.toContain(later);
      });

  // "The hook's pinned order" — this asserts the GATES list above, which is
  // the hook's own sequence. Nothing here enforces ci.yml's ordering; parity
  // below only requires that every CI command is present.
  it("runs all fourteen steps, in the hook's pinned order, when every one passes", () => {
    for (const shell of SHELLS) {
      const run = outcome(`pre:${shell}:a ref line at HEAD`);
      expect(run.code).toBe(0);
      expect(run.log).toEqual(ALL_INVOCATIONS);
    }
    expect(new Set(GATES.map((g) => g.step)).size).toBe(14);
  });
});

// ─────────────────────────────────────────────────────────────────── Node pin

/**
 * The gate stands in for CI, and CI runs on the Node `.nvmrc` pins (#836). A
 * gate on another major is a pass that does not speak for it, so a "no" from
 * the check is a refusal before the advisory and before step 1, not a note.
 * The refusal's second line is asserted because it is the fix a reader acts
 * on; the first line is the script's own, held by check-node-version.test.ts.
 * The `node` stub prints nothing, which is also the shape of a check that
 * never answered (no `node` on PATH, or the script threw), so the fallback
 * reason the banner carries in that case is asserted here too.
 */
describe("pre-push Node pin: a major .nvmrc does not pin is refused first (#836)", () => {
  for (const shell of SHELLS)
    it(`${shell}: a refused check stops the push, and no gate or advisory runs`, () => {
      const run = outcome(`node:${shell}`);

      expect(run.code).toBeGreaterThan(0);
      expect(run.log).toEqual([NODE_CHECK]);
      expect(run.stdout).toContain("REFUSED");
      expect(run.stdout).toContain("`nvm use`");
      expect(run.stdout).toContain(
        "`node scripts/check-node-version.mjs` gave no answer",
      );
    });
});

// ─────────────────────────────────────────────────────────── freshness advisory

/**
 * The upstream PayPal OpenAPI check (#338) is the one thing in this hook that
 * must NOT abort a push, and the temptation to "fix" that by wrapping it in
 * `run` is exactly why these two cases exist.
 *
 * Upstream drift is not a property of the commit being pushed: PayPal moved,
 * and the remedy is a reviewed spec refresh. A gate whose only escape is
 * `--no-verify` teaches `--no-verify`, and the fourteen gates that DO speak for
 * the commit lose their authority with it. The hard failure lives in
 * .github/workflows/openapi-drift.yml instead.
 *
 * The message is asserted here, unlike almost everything else in this file,
 * for the same reason the transport refusal's is: a note nobody can read is
 * indistinguishable from the silence this check exists to break. Only the
 * fragment a reader acts on, so rewording the sentence around it stays free.
 */
describe("pre-push freshness advisory: a note, never a refusal (#338)", () => {
  for (const shell of SHELLS) {
    it(`${shell}: drift does not abort the push, and every gate still runs`, () => {
      const run = outcome(`advisory:${shell}:drift`);

      expect(run.code).toBe(0);
      expect(run.log).toEqual(ALL_INVOCATIONS);
      expect(run.stdout).toContain("behind upstream");
    });

    // Exit 2 is "upstream could not be read", which the script keeps distinct
    // from drift on purpose — reporting an unreachable upstream as current is
    // the failure mode a freshness check cannot have.
    it(`${shell}: an unreadable upstream is reported as unknown, not as current`, () => {
      const run = outcome(`advisory:${shell}:unreachable`);

      expect(run.code).toBe(0);
      expect(run.log).toEqual(ALL_INVOCATIONS);
      expect(run.stdout).toContain("UNKNOWN");
    });
  }
});

// ─────────────────────────────────────────────────────────────────── preamble

/** The three decisions, as a caller observes them: exit code, and gates spent. */
function expectDecision(run: Outcome, decision: Preamble["decision"]): void {
  if (decision === "gates") {
    expect(run.code).toBe(0);
    expect(run.log).toEqual(ALL_INVOCATIONS);
  } else if (decision === "skip") {
    // Nothing to prove: allowed, and not one gate spent on it.
    expect(run.code).toBe(0);
    expect(run.log).toEqual([]);
  } else {
    // Refused before step 1 — no gate is allowed to have measured a tree
    // or a commit the hook cannot speak for.
    expect(run.code).toBeGreaterThan(0);
    expect(run.log).toEqual([]);
  }
}

describe("pre-push preamble: what is actually being pushed", () => {
  for (const shell of SHELLS)
    for (const c of PREAMBLE)
      it(`${shell}: ${c.name} -> ${c.decision}`, () => {
        expectDecision(outcome(`pre:${shell}:${c.name}`), c.decision);
      });
});

// ────────────────────────────────────────────────────────────────── transport

describe("pre-push transport: a connection that outlives the gate (#307)", () => {
  for (const shell of SHELLS)
    for (const c of TRANSPORT)
      it(`${shell}: ${c.name} -> ${c.decision}`, () => {
        const run = outcome(`tx:${shell}:${c.name}`);

        expectDecision(run, c.decision);
        // The host it asked about, which is the half a wrong parse gets wrong
        // silently: ssh answers for ANY string, so a bad host reads as
        // "no keepalive" and refuses a push that was configured correctly.
        expect(run.sshProbes).toEqual(c.probes == null ? [] : [c.probes]);
      });

  // A refusal nobody can act on is how a gate teaches people --no-verify, so
  // the message carries the value read, the host, and the two lines that fix
  // it. The `~/.ssh/config` stanza is asserted as its own line because the
  // indentation is what makes it paste-able.
  it("refuses with the value it read, the host, and the fix", () => {
    const run = outcome("tx:sh:an ssh remote with no keepalive");

    expect(run.stdout).toContain("ServerAliveInterval is 0");
    expect(run.stdout).toContain("    Host github.test");
    expect(run.stdout).toContain("        ServerAliveInterval 20");
    expect(run.stdout).toContain("GIT_SSH_COMMAND=");
  });

  // Fail-open still owes the reader a next step: what could not be read, the
  // command that says why, and what to do when the push dies at the end
  // anyway. Naming the problem alone is half a message.
  it("names what it could not read, and what to do, when ssh has no -G", () => {
    const run = outcome("tx:sh:an ssh wrapper with no -G to ask");

    expect(run.stdout).toContain(
      "Could not read the SSH keepalive for github.test",
    );
    expect(run.stdout).toContain("ssh -G git@github.test");
    expect(run.stdout).toContain("ServerAliveInterval 20");
  });
});

// ───────────────────────────────────────────────────────────────── secret scan

describe("pre-push secret scan: what is published is scanned first (#834)", () => {
  it("runs the absent cases on a PATH that really has no gitleaks", () => {
    // gitSandboxEnv appends /usr/bin:/bin, which a Linux package installs
    // into. A scanner found there would make the absent cases prove nothing.
    const dirs = `${PATH_WITHOUT_GITLEAKS}:/usr/bin:/bin`.split(":");
    expect(dirs.filter((dir) => existsSync(join(dir, "gitleaks")))).toEqual([]);
  });

  for (const shell of SHELLS)
    for (const c of SCAN)
      it(`${shell}: ${c.name} -> ${c.decision}`, () => {
        const run = outcome(`scan:${shell}:${c.name}`);

        expectDecision(run, c.decision);
        expect(run.scans).toEqual(c.scans());
      });

  // The message is the deliverable here, as for the transport refusal: a
  // missing scanner that only says "refused" is a push retried with
  // --no-verify. It names both ways to install it.
  it("refuses a missing scanner with the install line, not a skip", () => {
    const run = outcome("scan:sh:no gitleaks on PATH");

    expect(run.stdout).toContain("gitleaks is not installed");
    expect(run.stdout).toContain("brew install gitleaks");
    expect(run.stdout).toContain(
      "https://github.com/gitleaks/gitleaks/releases",
    );
  });

  it("refuses a git without --remerge-diff with the upgrade line", () => {
    const run = outcome("scan:sh:a git without --remerge-diff");

    expect(run.stdout).toContain("does not support --remerge-diff");
    expect(run.stdout).toContain("Upgrade to git 2.36 or later");
  });
});

// ─────────────────────────────────────────────────────────── the sandbox itself

describe("git sandbox: this spec cannot reach a real repository", () => {
  // Every case here is the guard from tests/support/git-sandbox.ts being
  // watched failing, and it has to be watched: git exports an absolute
  // GIT_DIR to the hooks of a LINKED WORKTREE (measured on git 2.55 — a plain
  // checkout's pre-commit gets only a relative GIT_INDEX_FILE), this spec runs
  // inside those hooks at step 6, and an inherited GIT_DIR made `git init`
  // re-initialise the calling worktree's gitdir: scratch commits on its
  // branch, and `core.bare = true` in the shared config.
  it("drops every inherited GIT_* variable instead of handing it to git", () => {
    // The four shapes git really exports, measured, plus the config pair that
    // can set core.worktree or core.hooksPath behind the test's back.
    vi.stubEnv("GIT_DIR", "/somewhere/real/.git");
    vi.stubEnv("GIT_INDEX_FILE", "/somewhere/real/.git/index");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "/somewhere/real/hooks");
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'core.worktree'='/somewhere/real'");
    try {
      const env = gitSandboxEnv();
      for (const key of [
        "GIT_DIR",
        "GIT_INDEX_FILE",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "GIT_CONFIG_PARAMETERS",
      ])
        expect(env[key], `${key} survived the scrub`).toBeUndefined();
      expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a GIT_* override from the caller, naming it", () => {
    // Thrown before a git process exists, which is the only moment at which
    // refusing still prevents a write. An allowlist, so the config-setting
    // variables are covered without anyone having to enumerate them.
    expect(() => gitSandboxEnv({ GIT_DIR: "/somewhere/real/.git" })).toThrow(
      /GIT_DIR/,
    );
    expect(() => gitSandboxEnv({ GIT_WORK_TREE: "/somewhere/real" })).toThrow(
      /GIT_WORK_TREE/,
    );
    expect(() => gitSandboxEnv({ GIT_CONFIG_GLOBAL: "/real/config" })).toThrow(
      /GIT_CONFIG_GLOBAL/,
    );
  });

  it("refuses to init a directory a repository already answers for", () => {
    // A subdirectory of the sandbox's own template repository, NOT this
    // checkout. The distinction is the point: on the failing path this case
    // exists to watch — the probe broken — `initSandboxRepo` would run
    // `git init` here, and a test that reaches into the real repository while
    // proving it cannot is #232's originating incident in miniature.
    const inside = join(template, "nested");
    mkdirSync(inside, { recursive: true });
    expect(() => initSandboxRepo(inside, CHILD_ENV)).toThrow(/already answers/);
  });

  it("refuses to init under an environment that redirects git, before writing", () => {
    // The incident's exact shape, and the reason the probe must read the env
    // the WRITE will use rather than one of its own: a virgin directory, a
    // caller who bypassed gitSandboxEnv, and a GIT_DIR pointing at a real
    // repository (the sandbox's own template, so nothing outside can be hurt).
    const virgin = mkdtempSync(join(sandbox, "virgin-"));
    const leaking = { ...CHILD_ENV, GIT_DIR: join(template, ".git") };
    const templateHead = readFileSync(join(template, ".git/HEAD"), "utf8");

    expect(() => initSandboxRepo(virgin, leaking)).toThrow(/already answers/);

    // Nothing was written: no gitdir here, and the repository GIT_DIR pointed
    // at is exactly as it was.
    expect(existsSync(join(virgin, ".git"))).toBe(false);
    expect(readFileSync(join(template, ".git/HEAD"), "utf8")).toBe(
      templateHead,
    );
  });

  it("creates a repository whose gitdir is inside the directory asked for", () => {
    const fresh = mkdtempSync(join(sandbox, "fresh-"));
    initSandboxRepo(fresh, CHILD_ENV);
    expect(existsSync(join(fresh, ".git"))).toBe(true);
    // And it is now claimed, so a second init is refused by the probe.
    expect(() => initSandboxRepo(fresh, CHILD_ENV)).toThrow(/already answers/);
  });
});

// ─────────────────────────────────────────────── the harness's own stdin write

describe("exec: a hook that exits before draining stdin does not abort the run", () => {
  it("resolves with the child's exit code when a large stdin write races the close", async () => {
    // The flake this guards: on a loaded machine the hook exits — a refused
    // push, a failing `sh -e` step — before it reads the ref lines on stdin,
    // and `exec`'s write lands EPIPE on a stream with no error listener. That
    // is an unhandled rejection, so it aborts `test:unit` (gate step 6) while
    // every test passed, and it names this file with `errno -32` and nothing
    // to act on. Pre-existing; found under load by Reporter239 during #241.
    //
    // A payload past the OS pipe buffer (~64 KiB) forces the race every run,
    // not just under load: `sh -c "exit 7"` never reads, so the buffer fills,
    // the child closes the read end, and the tail of the write is refused.
    // Asserted on the decision — the exit code arrives, the promise does not
    // reject — never on EPIPE's message. Delete the `child.stdin` error guard
    // in `exec` and this rejects instead (seeded and watched, in the PR body).
    const { code } = await exec("sh", ["-c", "exit 7"], {
      input: "x".repeat(1_000_000),
    });
    expect(code).toBe(7);
  });

  it("still delivers stdin a hook does read, and its exit code", async () => {
    // Control: the guard must not have turned every write into a no-op. A
    // child that consumes stdin gets it, and a small write never races.
    const { code, stdout } = await exec("sh", ["-c", "cat; exit 0"], {
      input: "one ref line\n",
    });
    expect(code).toBe(0);
    expect(stdout).toBe("one ref line\n");
  });
});

// ────────────────────────────────────────────────────────── parity with ci.yml

/**
 * `npm run <script>` and `node scripts/<file>` invoked by a job's `run:` steps.
 * `npm ci` and `npx playwright install` are environment setup, not gates, so
 * they are not collected; `node -p "…"` is not a script run.
 */
function commandsIn(text: string): string[] {
  const found: string[] = [];
  for (const [, script] of text.matchAll(/\bnpm run ([a-z][a-z0-9:._-]*)/g))
    if (script) found.push(`npm run ${script}`);
  for (const [, script] of text.matchAll(/\bnode (scripts\/[A-Za-z0-9._-]+)/g))
    if (script) found.push(`node ${script}`);
  return found;
}

/**
 * A value whose lines continue below, and how the next line is read. A
 * `plain` with an empty `value` is a `run:` with nothing after the colon,
 * which YAML resolves only once the following line is seen — and only under
 * `defaults:` (`underDefaults`) can that resolve to a mapping rather than a
 * scalar folding over two lines. `map` is that mapping — `defaults:` /
 * `run:` / `shell: bash` — whose deeper lines name no command.
 *
 * `otherBlock` is the one pending that is not a `run:` at all: a block
 * scalar opened by some other key, `restore-keys: |` being this repo's own
 * (#253). Its region is skipped exactly as `map`'s is, and it carries the
 * key's NAME so that a closer this parser cannot place is reported against
 * the key that really opened the region instead of against a `run:` value
 * that does not exist.
 */
type Pending =
  | { kind: "block"; column: number; content: number }
  | { kind: "map"; column: number }
  | { kind: "otherBlock"; column: number; key: string }
  | {
      kind: "plain";
      column: number;
      value: string;
      underDefaults: boolean;
    };

/**
 * Commands per job, read from the workflow's `run:` steps — inline, and
 * literal block scalars (`run: |`). Every continuation rule is keyed on the
 * COLUMN of `run:`, not on the line's leading whitespace: for `- run: |` those
 * differ by two, and sibling keys of the same step (`env:`, `if:`) sit at
 * exactly the `run:` column, so the looser measure would swallow them into the
 * block. The spec below seeds precisely that — `- run: |` with an `env:` value
 * shaped like a command — because a seed written as `run: |` under `- name:`,
 * where indent and column coincide, cannot expose it (#241).
 *
 * Anything this parser cannot read faithfully THROWS. It exists to not miss a
 * command, so a shape it silently drops is worse than no parser: that is how
 * the census this repo learned the lesson from came back clean on a file it
 * never looked at. What it refuses, and why:
 *
 * - `run: >` is refused, by the same "unrecognised block header" throw every
 *   value this parser cannot read gets — the header regex matches `|` and
 *   never `>`. A folded scalar joins its lines, so `npm run` on one line and
 *   `j-gate` on the next is ONE command to YAML and to the runner, and
 *   invisible to a line-wise scan — measured at 53 green while js-yaml read
 *   `npm run j-gate`.
 * - A line inside a `|` block ending in `\` is refused for the same reason,
 *   and it is why `|` is not simply "one command per line": `sh -e` and
 *   `bash -e` both run `npm run \` + `j-gate` as `npm run j-gate` (verified).
 *   Absent a `\`, a literal block IS its lines, one shell command each, which
 *   is what makes reading the rest of it per line faithful (review of #241).
 * - A `run:` with nothing after the colon is a mapping only under `defaults:`
 *   (`defaults:` / `run:` / `shell: bash`), which names no command. Anywhere
 *   else it is a step's plain scalar folding over two lines, refused with `>`.
 *   Keyed on the PARENT key: keyed on the next line's shape instead, a step's
 *   `- run:` with `name:`/`run: npm run lint` under it read as a mapping and
 *   every deeper line was skipped, including the nested `run:` — silent where
 *   the base was at least loud (review of #241).
 * - Block content at or left of the `run:` column ends the block, and an empty
 *   block then throws: content at the column is invalid YAML that js-yaml
 *   rejects, and `run: |` with no content at all is a step with no command.
 *   Stricter than YAML (which reads that as `""`) on purpose — the author
 *   meant something, and guessing is what this parser must not do.
 * - The line that CLOSES a value must be structure — a key, a sequence item
 *   or a comment. Anything else dedented there is a line YAML cannot place
 *   (js-yaml: "can not read an implicit mapping pair"), and closing the block
 *   and walking on dropped that line's command in silence whenever the block
 *   already had content (review of #241).
 * - A comment is not structure. `/^\S/` alone read a COLUMN-0 comment as a
 *   top-level key and left `jobs:` there, dropping every later step and every
 *   later job in silence — and a column-0 comment block above a top-level key
 *   is `ci.yml`'s own house style, so this was not a hypothetical shape but
 *   the one the file is written in. Comments are now skipped before that test
 *   (delta review of #241).
 * - A line encountered while NOTHING is pending must be the job's own
 *   structure: a mapping key, a sequence item or a comment. Anything else is
 *   a line js-yaml rejects — `-run:` at the step sequence's own indent, a
 *   non-key line under `uses:` — and skipping it called a file readable that
 *   GitHub Actions could not load, with whatever the malformed region held
 *   invisible to parity. It is a SEPARATE rule from the closer predicate
 *   above, not a widening of it: one answers "a pending value's region
 *   ended", the other "nothing is pending and this line is not structure".
 *   Their key classes differ with their states, and that is what makes the
 *   shape refusable at all: the closer predicate ALONE accepts `-run:`, as a
 *   key named `-run`, so a `-run:` that closes a block is passed by `closed()`
 *   and then refused here, where the first character of a key may be anything
 *   the closer allows EXCEPT `-`. One rule doing duty for two shapes whose
 *   columns differ is how #236's keying bug happened (#253).
 * - A key other than `run:` can open a block scalar too, and the content
 *   under it is not structure. `restore-keys: |` is `ci.yml`'s own shape, so
 *   that region is skipped whole, exactly as a `defaults: run:` mapping is: a
 *   cache key names no command, and a command reached through `uses:` is
 *   already listed below as invisible here. It is its own `Pending` kind
 *   (`otherBlock`) rather than the mapping's, so that a closer this parser
 *   cannot place is reported against `restore-keys` instead of against a
 *   `run:` value the file does not contain (#253).
 *
 * What it still does not do. Two review rounds each turned up a shape nobody
 * had listed — a `\`-joined block line, then a column-0 comment leaving
 * `jobs:` — so read this as the gaps that are KNOWN, not as a proof there are
 * none left:
 *
 * - It reads `jobs.<job>.steps[].run` and nothing else. A command reached
 *   through `uses:` — a composite action, a reusable workflow — is invisible
 *   to it, and no assertion here would notice. An entire new JOB is caught,
 *   by the allowlist assertion below; a gate hidden behind `uses:` is not.
 * - `commandsIn` recognises `npm run <script>` and `node scripts/<file>`. A
 *   gate invoked some other way (`npx some-tool`, a shell one-liner) is not
 *   compared against the hook.
 * - `${{ }}` is not resolved, so a script name assembled from an expression is
 *   not seen.
 * - A trailing `# npm run x` AFTER a real command on the same line is still
 *   collected, and fails parity loudly rather than quietly. Only full-line
 *   `#` comments are stripped.
 * - It only recognises a step's key spelled bare and in block style, so
 *   three valid, GitHub-loadable shapes are skipped SILENTLY: a flow-mapping
 *   step (`- { run: npm run lint }`), a quoted key (`"run": npm run lint`)
 *   and a space before the colon (`run : npm run lint`), each of which
 *   js-yaml reads as `npm run lint` and this reads as nothing. Since #253
 *   that silence has a boundary, and the boundary is the `- `: those two
 *   key spellings are skipped only where the key is the FIRST thing on a
 *   sequence-item line, which the idle rule accepts whole. Measured: `-
 *   "run": npm run lint` and `- run : npm run lint` parse to nothing, while
 *   the same two lines under `- name: x` now throw. Nothing in `ci.yml` uses
 *   them; refusing them by shape is a key-spelling change rather than one of
 *   #241's block-scalar gaps.
 * - A sequence item is accepted whole, so a step written without its colon
 *   is read as nothing and does not throw: `- run npm run gate-b` parses to
 *   [] (measured). It is valid YAML, a plain-scalar sequence item, so it is
 *   outside "a line YAML cannot place" that the idle rule refuses on, but
 *   GitHub Actions rejects a step that is not a mapping, so it is the same
 *   confusing green in a shape the idle rule does not reach (review of #253).
 * - Until #253 the structural rule was applied ONLY at a value's close, so a
 *   line that is invalid YAML while nothing was pending was simply ignored.
 *   That one is closed, by the idle refusal listed above; it is named here
 *   because the list is a record of what was found, not a claim about what is
 *   left.
 *
 * And three places where it is deliberately WRONG in the loud direction,
 * which is the trade this repo prefers — but only if written down:
 *
 * - The `\` refusal is `/\\\s*$/`, which is broader than a shell line join.
 *   Verified in `sh -e` and `bash -e`: a doubled `npm run x \\`, a backslash
 *   followed by trailing whitespace, and a backslash ending a single-quoted
 *   argument are each TWO commands or one unjoined command — no join at all —
 *   and this parser throws on all three. Three shapes that would have run
 *   fine, refused.
 * - The closer predicate accepts a bare key, a sequence item or a comment, so
 *   it throws on four closers that are valid YAML: a quoted key (`"env":`), a
 *   space before the colon (`env :`), an explicit key (`? env`) — all three of
 *   which js-yaml places happily — and a `...` document-end marker, which
 *   js-yaml LOADS when it is the file's last line and rejects only when
 *   content follows it. So the `...` refusal is a false throw in the terminal
 *   position and the right answer in the other; four, not the three an earlier
 *   draft of this note claimed. Valid YAML called invalid, on shapes no
 *   workflow uses.
 * - The idle refusal accepts a key whose first character is anything the
 *   closer class allows except `-`, and the rest of the name from that same
 *   class, so five shapes js-yaml places happily are refused: a mapping key
 *   whose name really does begin with `-` (`-run: x` inside a MAPPING is a
 *   key named `-run`; at a sequence's indent, which is where a workflow puts
 *   steps, it is the invalid line this exists to catch), a quoted key
 *   (`"env": x`) or a space before the colon (`env : x`) anywhere but first
 *   on a `- ` line, a plain scalar folded over two lines under a key other
 *   than `run:` (`if: a &&` / `b`), a flow collection spread over two lines
 *   (`needs: [a,` / `b]`), and a key spelled with anything outside the class
 *   at all: `a/b: x`, `$FOO: x` and `ÜBER: x` under `env:` each throw
 *   (measured), and YAML reads all three. The closer predicate's class is
 *   the same one, so its note above has that last shape too. No Actions
 *   identifier can take it: a job, step, input, output or environment name
 *   is `[A-Za-z_][A-Za-z0-9_-]*` (review of #253).
 *   `_FOO: bar` and `.foo: bar` are NOT among the five: an earlier draft of
 *   the class started at `[A-Za-z0-9]` and refused a leading `_`, which
 *   `env:` may legitimately carry, so the class now excludes the one
 *   character the rule is about (review of #253). `ci.yml` uses none of the
 *   five, and a step's own `run:` folding is refused anyway by the rule
 *   above.
 * - It is a line scanner, not a YAML parser: quoting, anchors, aliases and
 *   flow style are not resolved. The shapes it does claim were checked against
 *   js-yaml's own parse of the same bytes (recorded in #241's PR; js-yaml is
 *   not a declared dependency of this repo, so the cross-check is not
 *   committed here).
 */
function workflowCommands(yaml: string): Map<string, string[]> {
  const byJob = new Map<string, string[]>();
  let inJobs = false;
  let job: string[] | undefined;
  let pending: Pending | null = null;

  // The last key written with no inline value, so a bare `run:` can be told
  // from its parent: only `defaults:` two columns left of it makes `run:` a
  // mapping rather than a step's value (review of #241).
  let lastKey: { column: number; name: string } | null = null;

  // Reached when the value's indented region is over: the last chance to
  // refuse one that turned out to hold nothing, or one closed by a line that
  // cannot legally close it. `closing` is null at end of file, which closes
  // anything.
  const closed = (p: Pending, closing: string | null): void => {
    if (p.kind === "block" && p.content === 0)
      throw new Error(
        `empty run: block scalar in ${CI_WORKFLOW}. Content must be indented past column ${p.column}, where \`run:\` starts`,
      );
    if (p.kind === "plain" && p.value === "")
      throw new Error(
        `run: with no value in ${CI_WORKFLOW} at column ${p.column}`,
      );
    // A value's region can only be ended by structure: a mapping key, a
    // sequence item, or a comment. Anything else dedented to or past the
    // `run:` column is a line YAML cannot place — js-yaml rejects the file
    // ("can not read an implicit mapping pair") — and this parser used to
    // close the block and walk on, dropping that line's command in silence
    // whenever the block already had content (review of #241).
    if (
      closing !== null &&
      !/^([A-Za-z0-9_.-]+:(\s|$)|-(\s|$)|#)/.test(closing.trimStart())
    ) {
      // Named for the key that opened the region. Reported as a `run:` value
      // it would describe something the file does not contain, and a wrong
      // diagnosis is the defect class #253 exists to remove.
      if (p.kind === "otherBlock")
        throw new Error(
          `${p.key}: block scalar in ${CI_WORKFLOW} closed by ${JSON.stringify(closing.trim())}. That is neither a key, a sequence item nor a comment, so YAML cannot place it either. Indent it past column ${p.column} to keep it inside the block, or write it as a key, a sequence item or a comment.`,
        );
      throw new Error(
        `run: value in ${CI_WORKFLOW} closed by ${JSON.stringify(closing.trim())}, which is neither a key, a sequence item nor a comment. It is invalid YAML, and a line this parser cannot read`,
      );
    }
  };

  for (const text of yaml.split("\n")) {
    const indent = text.length - text.trimStart().length;
    if (pending !== null && text.trim() !== "") {
      if (indent > pending.column) {
        if (pending.kind === "map" || pending.kind === "otherBlock") continue;
        if (pending.kind === "block") {
          pending.content += 1;
          // A step commented out inside the block is not a command the runner
          // runs. Collected, it fails parity by the name of something somebody
          // deliberately disabled (#241). Stripped FIRST, before the `\` check
          // below: a commented-out line is not a line join either, and taking
          // the parser down over one is the very complaint that made this
          // strip a fix (delta review of #241).
          if (/^\s*#/.test(text)) continue;
          // A line ending in `\` is continued by the next one — `sh -e` and
          // `bash -e` both run `npm run \` + `j-gate` as `npm run j-gate`
          // (verified). So a literal block is NOT always one command per line,
          // and this is the exact analogue of the folded `>` refused above:
          // scanned per line, that command is invisible. Refused for the same
          // reason (review of #241).
          if (/\\\s*$/.test(text))
            throw new Error(
              `line continuation (trailing \\) in a run: block in ${CI_WORKFLOW}: ${JSON.stringify(text.trim())}. The shell joins it with the next line, so no line-wise scan can read the command`,
            );
          job?.push(...commandsIn(text));
          continue;
        }
        // A deeper line under a plain `run:` is that scalar continuing, and
        // YAML folds it into the command — so the command this parser would
        // report is not the one that runs. Refused, never guessed at.
        // With an empty value there is one legal reading — a nested mapping —
        // and only under `defaults:`, whose `run:` names no command. Keyed on
        // the PARENT key, not on the next line's shape: keyed on the shape, a
        // step's `- run:` followed by `name:`/`run: npm run lint` entered the
        // mapping branch and every deeper line was skipped, including the
        // nested `run:` — turning the base's loud wrong answer into a silent
        // one, which is the one trade this repo does not accept (review
        // of #241).
        if (
          pending.value === "" &&
          pending.underDefaults &&
          /^[A-Za-z0-9_.-]+:(\s|$)/.test(text.trim())
        ) {
          pending = { kind: "map", column: pending.column };
          continue;
        }
        throw new Error(
          `folded run: value in ${CI_WORKFLOW} (${JSON.stringify(pending.value)} continued by ${JSON.stringify(text.trim())}). Use a literal block scalar (\`|\`), whose lines are commands one by one`,
        );
      }
      closed(pending, text);
      pending = null;
    }
    if (/^jobs:\s*$/.test(text)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    // A comment is not structure: it neither opens a job nor leaves `jobs:`.
    // Tested at column 0 because that is `ci.yml`'s own house style for the
    // block above a top-level key, and `/^\S/` alone read one as a top-level
    // key — dropping every later step AND every later job in silence, which
    // is exactly the escape this parser exists to prevent (delta review
    // of #241).
    if (/^\s*#/.test(text)) continue;
    if (/^\S/.test(text)) {
      // Back to a top-level key: out of `jobs:`.
      inJobs = false;
      job = undefined;
      continue;
    }
    const header = text.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/)?.[1];
    if (header) {
      job = [];
      byJob.set(header, job);
      continue;
    }
    if (!job) continue;
    // A key with no inline value, remembered so the NEXT line's bare `run:`
    // can be told from its parent. `- run:` never matches this: the `- ` puts
    // a space where the key would be.
    const bareKey = text.match(/^\s*([A-Za-z0-9_.-]+):\s*$/)?.[1];
    const parent = lastKey;
    if (bareKey !== undefined) lastKey = { column: indent, name: bareKey };
    const inline = text.match(/^\s*(?:-\s+)?run:\s*(.*)$/)?.[1]?.trim();
    if (inline === undefined) {
      if (text.trim() === "") continue;
      // Nothing is pending, so this line neither continues a value nor
      // closes one: it is the job's own structure, and the only structure
      // inside a job is a mapping key or a sequence item (comments were
      // skipped above). Anything else is a line YAML cannot place, and
      // walking past it called a workflow readable that GitHub Actions would
      // refuse to load — the same confusing green that block content at the
      // `run:` column used to produce, and the whole diagnosis a contributor
      // gets before a push (#253).
      //
      // Deliberately not the closer predicate in `closed()` and not a
      // widening of it: that rule answers "this pending value's region
      // ended", this one "nothing is pending and this line is not
      // structure". The closer predicate ALONE would accept `-run:`, since
      // its key class allows a leading `-`; the line then falls through to
      // here, where a key may be anything the closer allows EXCEPT a leading
      // `-`, and is refused. Two rules, two states, and the second is what
      // makes the shape refusable at all (#253).
      const key = text.match(
        /^(\s*(?:-\s+)?)([A-Za-z0-9_.][A-Za-z0-9_.-]*):(\s.*)?$/,
      );
      if (key === null) {
        // A sequence item whose entry is a plain scalar (`- checks` under
        // `needs:`) carries no key and is structure all the same.
        if (/^-(\s|$)/.test(text.trimStart())) continue;
        throw new Error(
          `unreadable line in ${CI_WORKFLOW}: ${JSON.stringify(text.trim())}. That is neither a mapping key nor a sequence item, so it is a line YAML cannot place and one this parser must not skip. Put a space after the \`-\` if it is a step, or indent it past the key it belongs to if it is a value.`,
        );
      }
      // A key other than `run:` opening a block scalar: its content is not
      // structure either, and `restore-keys: |` is this repo's own `ci.yml`.
      // Skipped as a region, keyed on the key's column like every other
      // continuation rule here, and carrying the key's name so a closer it
      // cannot place is reported against the right key.
      const [, lead = "", name = "", value = ""] = key;
      if (/^[|>]/.test(value.trim()))
        pending = { kind: "otherBlock", column: lead.length, key: name };
      continue;
    }
    const column = text.indexOf("run:");
    if (inline === "")
      pending = {
        kind: "plain",
        column,
        value: "",
        // `defaults:` is the only parent that makes a valueless `run:` a
        // mapping; two columns left of it, since that is where its child sits.
        underDefaults:
          parent?.name === "defaults" && parent.column === column - 2,
      };
    else if (inline.startsWith("|") || inline.startsWith(">")) {
      // Only a literal `|` (with an optional chomping/indent indicator and a
      // trailing comment) is a block this parser can read line by line. `>`
      // folds its lines into one command a line-wise scan cannot see, so it is
      // refused by the same header check every other unreadable value gets:
      // the regex matches `|` and never `>`. Widening it back to `[|>]` is the
      // exact reversion the folded-`>` seed below watches for (#241).
      if (!/^\|[-+]?\d*[-+]?(\s*#.*)?$/.test(inline))
        throw new Error(
          `unrecognized run: block header in ${CI_WORKFLOW}: ${JSON.stringify(inline)}. Use \`|\`, whose lines are commands one by one`,
        );
      pending = { kind: "block", column, content: 0 };
    } else {
      job.push(...commandsIn(inline));
      pending = { kind: "plain", column, value: inline, underDefaults: false };
    }
  }
  // A value the file ended inside still has to answer for itself. End of file
  // closes anything, so there is no closing line to vet.
  if (pending !== null) closed(pending, null);
  return byJob;
}

/**
 * The commands the parser reads out of a one-job workflow whose body is given
 * line by line, leading spaces and all. Written out rather than dedented from
 * a template, because every case below is ABOUT a column: `- run: |` puts
 * `run:` two columns right of the line's own indent, and a fixture whose
 * indentation a formatter could reflow would prove nothing.
 */
function parseChecks(...jobBody: string[]): string[] {
  const jobs = workflowCommands(
    ["jobs:", "  checks:", ...jobBody, ""].join("\n"),
  );
  expect([...jobs.keys()]).toEqual(["checks"]);
  return jobs.get("checks")!;
}

describe("ci.yml parity parser: the shapes it reads, and the shapes it refuses", () => {
  // Every case here pairs a shape with a control that differs in ONE thing —
  // the block header, one column of indent, a `#` — so a throw or an empty
  // list can only have come from that difference. A parser asserted on alone
  // ("it threw") is a parser that could be throwing on everything (#241).

  it("reads inline run:, under `- run:` and under `- name:` alike", () => {
    expect(
      parseChecks(
        "    steps:",
        "      - uses: actions/checkout@v7",
        "      - run: npm run lint",
        "      - name: Audit",
        "        run: npm run audit:prod",
        "      - run: node scripts/flaky-report.mjs",
      ),
    ).toEqual([
      "npm run lint",
      "npm run audit:prod",
      "node scripts/flaky-report.mjs",
    ]);
  });

  it("ends a `- run: |` block at the step's own sibling keys, not at the line's indent", () => {
    // The keying seed. `- run: |` leaves `run:` at column 8 while the line's
    // leading whitespace is 6, and `env:`/`if:` sit at exactly 8. Keyed on the
    // whitespace, the block swallows the step's own env — and `CMD` is a
    // value, not a command anybody runs, so it would be reported as a gate CI
    // runs and the hook does not. Round one of #236's review used `run: |`
    // under `- name:`, where the two measures coincide, and could not have
    // seen this (#241).
    expect(
      parseChecks(
        "    steps:",
        "      - run: |",
        "          npm run gate-a",
        "        env:",
        "          CMD: npm run swallowed",
        "        if: always()",
        "      - run: npm run gate-b",
      ),
    ).toEqual(["npm run gate-a", "npm run gate-b"]);
  });

  it("keeps a blank line inside a block, and ends the block at the next step", () => {
    expect(
      parseChecks(
        "    steps:",
        "      - name: Gate",
        "        run: |",
        "          npm run gate-a",
        "",
        "          npm run gate-b",
        "      - name: After",
        "        with:",
        "          key: npm run not-a-step",
        "        run: npm run gate-c",
      ),
    ).toEqual(["npm run gate-a", "npm run gate-b", "npm run gate-c"]);
  });

  it("refuses a folded `run: >`, and reads the byte-identical `|` without complaint", () => {
    const split = (header: string) => [
      "    steps:",
      `      - run: ${header}`,
      "          npm run",
      "          j-gate",
    ];

    // `>` folds: YAML and the runner both see one command, `npm run j-gate`,
    // and no line-wise scan can see it. Measured at 53 green before this
    // throw.
    expect(() => parseChecks(...split(">"))).toThrow();
    // The control differs by exactly one character. `|` is lines, one shell
    // command each: `npm run` with no script does not run one, and neither
    // does `j-gate` on its own — so an empty list here is faithful, not a
    // miss, which is why `|` needs no refusal.
    expect(parseChecks(...split("|"))).toEqual([]);
  });

  it("throws on block content at the `run:` column, and reads it one column further in", () => {
    const content = (indent: number) => [
      "    steps:",
      "      - run: |",
      `${" ".repeat(indent)}npm run gate-a`,
      "      - run: npm run gate-b",
    ];

    // Column 8 is where `run:` starts. That is invalid YAML — js-yaml rejects
    // it — and it leaves the block with nothing in it.
    expect(() => parseChecks(...content(8))).toThrow();
    expect(parseChecks(...content(9))).toEqual([
      "npm run gate-a",
      "npm run gate-b",
    ]);
  });

  it("throws on a `run: |` block with nothing in it, at a sibling and at end of file", () => {
    expect(() =>
      parseChecks("    steps:", "      - run: |", "      - run: npm run lint"),
    ).toThrow();
    expect(() => parseChecks("    steps:", "      - run: |")).toThrow();
    // Control: the same pair of steps, with one line of content.
    expect(
      parseChecks(
        "    steps:",
        "      - run: |",
        "          npm run gate-a",
        "      - run: npm run lint",
      ),
    ).toEqual(["npm run gate-a", "npm run lint"]);
  });

  it("strips a commented-out step inside a block, and collects the same line uncommented", () => {
    const second = (prefix: string) => [
      "    steps:",
      "      - run: |",
      "          npm run gate-a",
      `          ${prefix}npm run gate-b`,
    ];

    // Someone comments a step out inside a block; parity used to fail by the
    // name of the thing they disabled (#241).
    expect(parseChecks(...second("# "))).toEqual(["npm run gate-a"]);
    expect(parseChecks(...second(""))).toEqual([
      "npm run gate-a",
      "npm run gate-b",
    ]);

    // And the strip runs BEFORE the `\` refusal: a commented-out line that
    // happens to end in a backslash is still just a comment, and taking the
    // parser down over one is the complaint this strip exists to answer. The
    // real `\` join is still refused — the case below this one.
    expect(
      parseChecks(
        "    steps:",
        "      - run: |",
        "          npm run gate-a",
        "          # npm run gate-b \\",
        "          npm run gate-c",
      ),
    ).toEqual(["npm run gate-a", "npm run gate-c"]);
  });

  it("does not mistake an all-comment block for an empty one, and still reads a trailing comment", () => {
    // The strip must not feed the empty-block throw: those lines ARE content,
    // they just name no command.
    expect(
      parseChecks("    steps:", "      - run: |", "          # npm run gate-b"),
    ).toEqual([]);
    // And a comment AFTER a command on the same line is still collected —
    // stated as a limitation above, asserted here so the note stays true. A
    // wrong answer that fails parity out loud is the tolerable kind.
    expect(
      parseChecks(
        "    steps:",
        "      - run: |",
        "          npm run gate-a # npm run gate-b",
      ),
    ).toEqual(["npm run gate-a", "npm run gate-b"]);
  });

  it("refuses a plain `run:` scalar that folds onto the next line", () => {
    expect(() =>
      parseChecks("    steps:", "      - run: npm run", "          j-gate"),
    ).toThrow();
    // Control: a sibling key at the `run:` column is not a continuation, and
    // its value is not a command.
    expect(
      parseChecks(
        "    steps:",
        "      - run: npm run lint",
        "        env:",
        "          CMD: npm run swallowed",
      ),
    ).toEqual(["npm run lint"]);
  });

  it("reads `defaults: run:` as the mapping it is, and refuses a bare `run:` in a step", () => {
    expect(
      parseChecks(
        "    defaults:",
        "      run:",
        "        shell: bash",
        "        working-directory: .",
        "    steps:",
        "      - run: npm run lint",
      ),
    ).toEqual(["npm run lint"]);
    // A step's bare `run:` is no mapping: it is a plain scalar over two lines,
    // which folds exactly like `>`.
    expect(() =>
      parseChecks(
        "    steps:",
        "      - run:",
        "          npm run",
        "          j-gate",
      ),
    ).toThrow();
    // And one with nothing under it is a step with no command at all.
    expect(() =>
      parseChecks("    steps:", "      - run:", "      - run: npm run lint"),
    ).toThrow();
  });

  it("refuses a block header it does not recognize, and reads the chomping forms", () => {
    expect(() =>
      parseChecks("    steps:", "      - run: |x", "          npm run lint"),
    ).toThrow();
    for (const header of ["|", "|-", "|+", "|2", "| # keep"])
      expect(
        parseChecks(
          "    steps:",
          `      - run: ${header}`,
          "          npm run lint",
        ),
      ).toEqual(["npm run lint"]);
  });

  it("throws when a dedented non-key line closes a block, and reads the three that legally can", () => {
    // Found in review of #241, and the reason the empty-block throw was not
    // enough on its own: this block has content, so `p.content === 0` never
    // fired, the block just ended and the walk went on — dropping `gate-b`
    // and returning ["npm run gate-a","npm run gate-c"] in silence. js-yaml
    // rejects all three columns outright ("can not read an implicit mapping
    // pair", "bad indentation of a mapping entry", "…of a sequence entry").
    for (const column of [6, 7, 8])
      expect(() =>
        parseChecks(
          "    steps:",
          "      - run: |",
          "          npm run gate-a",
          `${" ".repeat(column)}npm run gate-b`,
          "      - run: npm run gate-c",
        ),
      ).toThrow();

    // Controls: the closers YAML does allow there. Same block, same content,
    // only the closing line's SHAPE differs — so the throws above cannot be
    // "throws whenever a block ends".
    const closedBy = (closer: string) => [
      "    steps:",
      "      - run: |",
      "          npm run gate-a",
      closer,
      "      - run: npm run gate-b",
    ];
    for (const closer of ["        env:", "      - name: Next", "      # note"])
      expect(parseChecks(...closedBy(closer))).toEqual([
        "npm run gate-a",
        "npm run gate-b",
      ]);
  });

  it("refuses a step's bare `run:` with a mapping under it, and still reads `defaults: run:`", () => {
    // The regression this pins, found in review of #241: the mapping branch
    // was keyed on the next line's SHAPE, so a step's `- run:` followed by
    // `name:` looked like `defaults: run:`, and every deeper line was skipped
    // — including the nested `run:`. Head returned [] where the base returned
    // ["npm run lint"]: loud turned silent, the one trade this repo refuses.
    expect(() =>
      parseChecks(
        "    steps:",
        "      - run:",
        "          name: Lint",
        "          run: npm run lint",
      ),
    ).toThrow();

    // Control: the shape that legally IS a mapping — same bare `run:`, same
    // key-shaped line under it, but parented by `defaults:` — still reads the
    // job's real command and does not throw.
    expect(
      parseChecks(
        "    defaults:",
        "      run:",
        "        shell: bash",
        "    steps:",
        "      - run: npm run lint",
      ),
    ).toEqual(["npm run lint"]);
  });

  it("refuses a `\\`-continued line in a block, and reads the same two lines without it", () => {
    // `|` is not "one command per line" after all: a trailing backslash makes
    // the shell join the two, and `sh -e` and `bash -e` both run `npm run \`
    // + `j-gate` as `npm run j-gate` (verified by hand). Scanned per line the
    // command is invisible — the exact analogue of the folded `>` above, and
    // silent on the base too (review of #241).
    const block = (tail: string) => [
      "    steps:",
      "      - run: |",
      `          npm run${tail}`,
      "          j-gate",
    ];

    expect(() => parseChecks(...block(" \\"))).toThrow();
    // Control: drop the backslash and the same two lines are two commands —
    // `npm run` with no script and `j-gate` alone, neither of which runs a
    // script, so an empty list is faithful.
    expect(parseChecks(...block(""))).toEqual([]);
    // And a real command in a block still reads, backslash-free.
    expect(
      parseChecks("    steps:", "      - run: |", "          npm run lint"),
    ).toEqual(["npm run lint"]);
  });

  it("does not leave `jobs:` at a column-0 comment, the style ci.yml is written in", () => {
    // Found by the delta review of #241, and the worst of the lot: `/^\S/`
    // read a column-0 comment as a top-level key, so `inJobs` went false and
    // EVERY later step and later job vanished — silently, and green. A `npm
    // run` added under one of `ci.yml`'s own column-0 comment blocks escaped
    // parity entirely, which is the single thing this parser exists to stop.
    const withComment = (indent: string) =>
      [
        "jobs:",
        "  checks:",
        "    steps:",
        "      - run: npm run format:check",
        `${indent}# a house-style note`,
        "      - run: npm run added-later",
        "  e2e:",
        "    steps:",
        "      - run: npm run also-added",
        "",
      ].join("\n");

    // Column 0 — the shape ci.yml uses above its top-level keys.
    const flush = workflowCommands(withComment(""));
    expect(flush.get("checks")).toEqual([
      "npm run format:check",
      "npm run added-later",
    ]);
    // The whole job disappeared before the fix, not just a step.
    expect(flush.get("e2e")).toEqual(["npm run also-added"]);
    expect([...flush.keys()]).toEqual(["checks", "e2e"]);

    // Control: the same comment indented inside the step list, which always
    // worked — so the assertions above turn on the comment's COLUMN and
    // nothing else.
    const indented = workflowCommands(withComment("      "));
    expect(indented.get("checks")).toEqual([
      "npm run format:check",
      "npm run added-later",
    ]);
    expect(indented.get("e2e")).toEqual(["npm run also-added"]);
  });

  it("throws on `-run:` while nothing is pending, and reads the same line with the space back", () => {
    // `-run:` is a sequence item with no space after the `-`. At the indent a
    // workflow puts steps at, js-yaml rejects the file outright, and this
    // parser used to skip the line and walk on — so a workflow GitHub Actions
    // could not load read as parseable, and the `npm run` it was meant to add
    // was invisible to parity (#253). Asserted as a decision, like every
    // other refusal here: the message quotes the offending line, and the
    // place that is checked is the seeded-fault transcript on the PR, not a
    // regex here that a rewording would break.
    expect(() =>
      parseChecks(
        "    steps:",
        "      - uses: actions/checkout@v7",
        "      -run: npm run gate-b",
      ),
    ).toThrow();

    // Control: one space, and the same three lines are a checkout and a step.
    expect(
      parseChecks(
        "    steps:",
        "      - uses: actions/checkout@v7",
        "      - run: npm run gate-b",
      ),
    ).toEqual(["npm run gate-b"]);
  });

  it("throws on a non-key line indented under `uses:`, and reads the step without it", () => {
    // The other shape #253 measured. Nothing is pending after an inline
    // `uses:` value, so this line met the idle scanner, which had no rule for
    // it and dropped it.
    expect(() =>
      parseChecks(
        "    steps:",
        "      - uses: ./.github/actions/setup",
        "        npm run gate-a",
        "      - run: npm run gate-b",
      ),
    ).toThrow();

    // Control: drop that one line and the step after it still reads.
    expect(
      parseChecks(
        "    steps:",
        "      - uses: ./.github/actions/setup",
        "      - run: npm run gate-b",
      ),
    ).toEqual(["npm run gate-b"]);
  });

  it("accepts the structure a job is made of, including an `_`-led key and a non-`run:` block scalar", () => {
    // The idle refusal has to let a job's own shapes through: keys, keys
    // nested under a sequence item, a sequence item whose entry is a plain
    // scalar, a key led by `_` (a legal environment variable name, and the
    // shape an earlier draft of the key class refused), and the content of a
    // block scalar opened by a key that is not `run:`. That last one is not
    // hypothetical — `restore-keys: |` is in this repo's `ci.yml` — and its
    // content lines are not structure, so without the region skip the
    // refusal would reject the real workflow. The real file is not read
    // here: the parity describe below parses the tracked `ci.yml` at describe
    // time, so a refusal there takes the whole file down, and pinning that
    // file's contents twice is how a sibling's edit turns into a red #253.
    expect(
      parseChecks(
        "    needs:",
        "      - lint",
        "    env:",
        "      _FOO: bar",
        "    steps:",
        "      - uses: actions/cache@v6",
        "        with:",
        "          path: .next/cache",
        "          restore-keys: |",
        "            ${{ runner.os }}-next-",
        "      - run: npm run gate-a",
      ),
    ).toEqual(["npm run gate-a"]);
  });

  it("reads `-run:` inside a pending block as block content, and refuses it at the block's closer", () => {
    // The two states stay separate (#253's constraint, and #236's keying bug
    // before it). Indented past the `run:` column this line is a line of
    // shell, not structure, and it keeps the behavior it has always had.
    expect(
      parseChecks(
        "    steps:",
        "      - run: |",
        "          npm run gate-a",
        "          -run: npm run gate-b",
      ),
    ).toEqual(["npm run gate-a", "npm run gate-b"]);

    // Dedented to the block's own column the same line is a closer, and the
    // two rules meet there: the closer predicate reads it as a key named
    // `-run` and lets the block end, then the idle rule refuses it. Loud
    // either way, and this is the boundary between the states.
    expect(() =>
      parseChecks(
        "    steps:",
        "      - run: |",
        "          npm run gate-a",
        "      -run: npm run gate-b",
      ),
    ).toThrow();

    // And under a plain `run:` a deeper line is still the fold refusal, which
    // is a third state again.
    expect(() =>
      parseChecks(
        "    steps:",
        "      - run: npm run gate-a",
        "          -run: npm run gate-b",
      ),
    ).toThrow();
  });
});

/** The jobs whose steps this hook claims to stand in for. */
const GATED_JOBS = ["checks", "e2e", "coverage"] as const;

/**
 * The one CI step deliberately absent from the hook, and why. Off CI there can
 * be no retried-but-passed test to report — playwright.config.ts sets
 * `retries: 0` and drops the json reporter when $CI is unset, so a flake fails
 * the push outright — and a results.json left by an earlier CI=1 run would be
 * re-read and reported as today's flakes. Named here so the exception is a
 * decision with a reason, not a gap.
 */
const EXCEPTIONS: Record<string, string> = {
  "node scripts/flaky-report.mjs":
    "reports retried-but-passed tests; inert off CI, where retries are 0",
};

describe("pre-push parity: every gate ci.yml runs", () => {
  const jobs = workflowCommands(readFileSync(CI_WORKFLOW, "utf8"));
  const inCi = [...new Set(GATED_JOBS.flatMap((job) => jobs.get(job) ?? []))];

  it("accounts for every job in the workflow, not just the ones it knows", () => {
    // GATED_JOBS is an allowlist, so a FOURTH job — `- run: npm run
    // visual-gate` in a job of its own — would otherwise walk straight past
    // parity, which is exactly the drift parity exists to catch. Adding a job
    // to ci.yml must force a decision here: gate it locally, or name it.
    // Sorted both sides: a job REORDER is a harmless edit, and a tripwire
    // that fires on one is a tripwire someone deletes.
    expect([...jobs.keys()].sort()).toEqual([...GATED_JOBS].sort());
    for (const job of GATED_JOBS) {
      // And a parser that silently stopped matching would make the parity
      // assertion below pass on an empty list.
      expect(
        jobs.get(job)!.length,
        `no commands parsed for "${job}"`,
      ).toBeGreaterThan(0);
    }
    expect(inCi.length).toBeGreaterThan(5);
  });

  it("runs every command those jobs run, bar the named exception", () => {
    // The authority for "the hook runs it" is the stub log from the passing
    // run above, not a grep of the file: a command named only in a comment or
    // a printf would satisfy a grep and prove nothing.
    const invoked = outcome(HAPPY_PATH).log;
    const missing = inCi.filter(
      (command) =>
        EXCEPTIONS[command] === undefined &&
        !invoked.some(
          (got) => got === command || got.startsWith(`${command} `),
        ),
    );

    expect(
      missing,
      `in ${GATED_JOBS.join("/")} of ci.yml but never run by the hook: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("keeps the flake report as the single, still-real exception", () => {
    const invoked = outcome(HAPPY_PATH).log;

    expect(Object.keys(EXCEPTIONS)).toEqual(["node scripts/flaky-report.mjs"]);
    for (const [command, why] of Object.entries(EXCEPTIONS)) {
      // An exception for something CI no longer runs, or that the hook now
      // runs anyway, is a stale allowlist entry — delete it, don't carry it.
      expect(inCi, `${command} is no longer in ci.yml`).toContain(command);
      expect(invoked).not.toContain(command);
      expect(why.length).toBeGreaterThan(20);
    }
  });
});

// ─────────────────────────────── parity with the example apps' workflows

/**
 * The hook runs the examples through scripts/example-gate.mjs (steps 11 and
 * 14), and each example's own workflow is off with the rest of Actions. When
 * Actions comes back, turning a workflow on must change nothing about what
 * runs (#1288), so each workflow's commands are held equal to the script's:
 * its static checks in order, then its Playwright suite. `npm ci` and
 * `npx playwright install` are setup, and not collected.
 */
describe("pre-push parity: each example's workflow runs what the gate runs for it (#1288)", () => {
  for (const example of EXAMPLES)
    it(`${example.workflow} runs ${example.dir}'s checks, then its e2e suite`, () => {
      const yaml = readFileSync(join(ROOT, example.workflow), "utf8");
      const jobs = workflowCommands(yaml);

      expect([...jobs.keys()]).toEqual(["verify"]);
      expect(jobs.get("verify")).toEqual(
        [...CHECKS, E2E_SCRIPT].map(({ script }) => `npm run ${script}`),
      );
      // The same commands in another package would be a different check.
      expect(yaml).toContain(`working-directory: ${example.dir}\n`);
    });
});

// ───────────────────────────────────── delivery: does git run this hook at all?
//
// Everything above runs the hook directly, which answers "does it decide
// correctly" and cannot answer "does git ever call it". #288 is the second
// question, and for four of the #274 stack's five PRs the answer was no.
//
// `core.hooksPath` used to be husky's `.husky/_`: a RELATIVE path, resolved
// against each worktree's root, to a directory husky's `prepare` generates
// during `npm install` and `.gitignore`s. Config is shared between
// worktrees, so a linked worktree that was never installed had the setting
// and not the directory: git looked for `<worktree>/.husky/_/pre-push`, found
// nothing, and pushed in silence — exit 0, no output, no gates. Every agent
// worktree in this repo is created without an install (the populated-data-dir
// gate borrows `node_modules` by symlink), so that was the normal state here
// rather than an accident.
//
// Nothing inside a hook can catch that; the hook is what did not run. So this
// section pushes FOR REAL — from a scratch clone and from a linked worktree
// of it that was never installed — and reads the stub log to see whether the
// fourteen gates ran. The husky layout is kept as the seeded fault: same
// repository, same push, and the log stays empty.

/**
 * husky 9's `_/h`, reduced to the two lines that decide this: it resolves the
 * real hook relative to `$0`, and exits 0 when that file is missing. Written
 * rather than imported because the point of the case is a directory that is
 * NOT in the repository, and this one has to exist in the main checkout only.
 */
const HUSKY_SHIM = [
  "#!/usr/bin/env sh",
  'n=$(basename "$0")',
  's=$(dirname "$(dirname "$0")")/$n',
  '[ ! -f "$s" ] && exit 0',
  'export PATH="node_modules/.bin:$PATH"',
  'sh -e "$s" "$@"',
  "",
].join("\n");

/** One repository with `layout`'s hooks, plus a linked worktree of it. */
async function deliveryRepo(
  layout: "tracked" | "husky",
): Promise<{ checkout: string; worktree: string }> {
  const checkout = await scratchRepo("clean");
  const worktree = `${checkout}-worktree`;
  mkdirSync(join(checkout, ".husky"), { recursive: true });
  const hook = join(checkout, ".husky", "pre-push");
  writeFileSync(hook, readFileSync(HOOK, "utf8"));
  // Committed 100755, because that is what has to survive a clone and a
  // `worktree add`: git ignores a hook file that is not executable.
  chmodSync(hook, 0o755);
  // Committed BEFORE core.hooksPath is set, so no hook runs during setup.
  await git(checkout, "add", ".husky/pre-push");
  await git(checkout, "commit", "--quiet", "-m", "hooks");
  if (layout === "tracked") {
    await git(checkout, "config", "core.hooksPath", ".husky");
  } else {
    // The generated directory, in the main checkout only: untracked, so a
    // worktree of this commit does not get it. Exactly what `npm install`
    // leaves behind, and exactly what a worktree lacks.
    mkdirSync(join(checkout, ".husky", "_"), { recursive: true });
    for (const name of ["pre-push", "h"]) {
      const path = join(checkout, ".husky", "_", name);
      writeFileSync(
        path,
        name === "h"
          ? HUSKY_SHIM
          : '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n',
      );
      chmodSync(path, 0o755);
    }
    await git(checkout, "config", "core.hooksPath", ".husky/_");
  }
  await git(checkout, "worktree", "add", "--quiet", "-b", "wt", worktree);
  return { checkout, worktree };
}

/**
 * The repository's own `prepare` script, the string `npm install` runs. Read
 * rather than restated, so what the cases below execute is what ships.
 */
function prepareScript(): string {
  const manifest = JSON.parse(
    readFileSync(join(ROOT, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  const script = manifest.scripts.prepare;
  if (script === undefined)
    throw new Error("package.json has no prepare script");
  return script;
}

let pushes = 0;

/** A real `git push` of HEAD onto its own branch, and what the gates logged. */
async function pushFrom(
  cwd: string,
): Promise<{ code: number; stderr: string; log: string[] }> {
  const log = join(logDir, `push-${pushes++}.log`);
  const { code, stderr } = await exec(
    "git",
    ["push", "--quiet", "origin", `HEAD:refs/heads/pushed-${pushes}`],
    {
      cwd,
      env: gitSandboxEnv({
        PATH: `${stubDir}:${process.env.PATH ?? ""}`,
        STUB_LOG: log,
        STUB_FAIL: "",
      }),
    },
  );
  return {
    code,
    stderr,
    log: existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean)
      : [],
  };
}

describe("hook delivery: this checkout's hooks are the tracked ones", () => {
  it("resolves core.hooksPath to the directory the hooks are committed in", async () => {
    // The migration check, and the one assertion that speaks for the machine
    // it runs on: a clone that has not reinstalled since #288 still points at
    // `.husky/_`, where nothing regenerates the shims any more. `npm install`
    // (the `prepare` script) is the fix, and this is what says so.
    const hooks = await git(
      ROOT,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "hooks",
    );

    expect(
      hooks,
      "git hooks are not the tracked .husky directory: run `npm install` once, whose `prepare` script sets core.hooksPath (#288)",
    ).toBe(join(ROOT, ".husky"));
    // Executable on disk, or git skips it with a hint and pushes anyway.
    expect(statSync(join(hooks, "pre-push")).mode & 0o111).toBeGreaterThan(0);
  });

  it("tracks both hooks executable, so a clone and a worktree get them", async () => {
    // `git ls-files -s` is the mode in the INDEX: what a fresh checkout and
    // `git worktree add` write out. An exec bit that only exists on this
    // machine is not delivery.
    const staged = await git(ROOT, "ls-files", "-s", ".husky");
    const tracked = staged
      .split("\n")
      .map((line) => {
        const [meta = "", path = ""] = line.split("\t");
        return { mode: meta.split(" ")[0], path };
      })
      .sort((a, b) => a.path.localeCompare(b.path));

    expect(tracked).toEqual([
      { mode: "100755", path: ".husky/pre-commit" },
      { mode: "100755", path: ".husky/pre-push" },
    ]);
  });

  it("wires the tracked directory when `prepare` runs in a checkout", async () => {
    // Run the real script rather than reading it: an assertion on the string
    // passes for `"prepare": "echo core.hooksPath .husky"`, which wires
    // nothing. What has to be true is the config AFTER it runs, in a
    // repository that is not this one.
    const clone = await scratchRepo("clean");

    const { code } = await exec("sh", ["-c", prepareScript()], { cwd: clone });

    expect(code).toBe(0);
    expect(
      await git(
        clone,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "hooks",
      ),
      // realpath both sides: macOS puts temp directories under /var, a
      // symlink to /private/var, so git's answer never matches textually.
    ).toBe(join(realpathSync(clone), ".husky"));
  });

  it("wires nothing, and says so, in a tree that has no .git of its own", async () => {
    // The failure this guard exists for. `git rev-parse --git-dir` answers
    // from ANY enclosing repository, so a copy of this tree without its own
    // `.git` (a downloaded zip, a `git archive` export, a copy inside
    // another checkout or a git-managed home directory) had `npm install`
    // point the ENCLOSING repository's hooks at a `.husky` it does not have,
    // disabling every hook it owns, silently: exactly the failure class this
    // commit removes, exported to a bystander. Reported in review of #288.
    const enclosing = await scratchRepo("clean");
    const inner = join(enclosing, "vendored-copy");
    mkdirSync(inner, { recursive: true });

    const { code, stdout } = await exec("sh", ["-c", prepareScript()], {
      cwd: inner,
    });

    expect(code).toBe(0);
    expect(stdout).toContain("no .git here");
    // The bystander is untouched. `--get` exits 1 on an unset key, so `git()`
    // throwing IS the assertion.
    await expect(
      git(enclosing, "config", "--get", "core.hooksPath"),
    ).rejects.toThrow();
  });
});

describe("hook delivery: a real push", () => {
  it("runs the advisory and the fourteen gates from the checkout that was set up", async () => {
    const { checkout } = await deliveryRepo("tracked");

    const push = await pushFrom(checkout);

    expect(push.code).toBe(0);
    expect(push.log).toEqual(ALL_INVOCATIONS);
  }, 60_000);

  it("runs them from a linked worktree that was never installed", async () => {
    // The case #288 is about. No `npm install` ever ran in this directory:
    // the hook is there because it is tracked, and the config it is found
    // through is the one the main checkout set.
    const { worktree } = await deliveryRepo("tracked");

    const push = await pushFrom(worktree);

    expect(push.code).toBe(0);
    expect(push.log).toEqual(ALL_INVOCATIONS);
  }, 60_000);

  it("is refused loudly from a worktree when a gate fails", async () => {
    // Running is only half of it: the worktree's push has to be ABORTED by a
    // failure, not merely observed by it. Seeded on step 1 so the assertion
    // is about the abort rather than about the ordering above.
    const { worktree } = await deliveryRepo("tracked");
    const log = join(logDir, "worktree-fail.log");
    const { code } = await exec(
      "git",
      ["push", "--quiet", "origin", "HEAD:refs/heads/refused"],
      {
        cwd: worktree,
        env: gitSandboxEnv({
          PATH: `${stubDir}:${process.env.PATH ?? ""}`,
          STUB_LOG: log,
          STUB_FAIL: "npm run format:check",
        }),
      },
    );

    expect(code).toBeGreaterThan(0);
    expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual([
      NODE_CHECK,
      ADVISORY,
      "npm run format:check",
    ]);
    // And the branch never reached the remote.
    await expect(
      git(
        await scratchRepo("clean"),
        "rev-parse",
        "--verify",
        "origin/refused",
      ),
    ).rejects.toThrow();
  }, 60_000);

  it("ran nothing at all under the layout this issue is about", async () => {
    // The seeded fault, which is also the reproduction: husky's generated
    // directory exists in the checkout and cannot exist in the worktree. The
    // checkout push proves the layout works where it was installed, so the
    // empty log below is the worktree's doing and not a broken fixture.
    const { checkout, worktree } = await deliveryRepo("husky");

    const installed = await pushFrom(checkout);
    const uninstalled = await pushFrom(worktree);

    expect(installed.log).toEqual(ALL_INVOCATIONS);
    expect(uninstalled.code).toBe(0);
    expect(uninstalled.log).toEqual([]);
    // Silent, which is what made it survive five pull requests: git says
    // nothing about a hooks directory that is not there.
    expect(uninstalled.stderr).not.toMatch(/hook/i);
  }, 60_000);

  it("is ignored, with only a hint, when the hook loses its exec bit", async () => {
    // Why the tracked mode is asserted above rather than assumed. This is the
    // other way to make the gate advisory, and git's answer to it is a hint
    // on a push that succeeds.
    const { checkout } = await deliveryRepo("tracked");
    chmodSync(join(checkout, ".husky", "pre-push"), 0o644);

    const push = await pushFrom(checkout);

    expect(push.code).toBe(0);
    expect(push.log).toEqual([]);
    expect(push.stderr).toMatch(/not set as executable/);
  }, 60_000);
});
