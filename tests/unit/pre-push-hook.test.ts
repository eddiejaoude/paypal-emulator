/**
 * Tests for `.husky/pre-push` — the machine of record (#170, #232).
 *
 * With GitHub Actions disabled, that hook is the only thing between a commit
 * and `main`, and it was the one file in the repo with no test. The failure it
 * has to be protected from is not "a gate is missing" but "a gate stopped
 * aborting": someone wraps a step in `|| true`, or moves a `run` call into a
 * pipeline where the exit status no longer propagates, and the hook keeps
 * printing that ten gates passed while proving less every push.
 *
 * So the hook is run for real — the file in `.husky/`, under `sh -e` exactly as
 * `.husky/_/h` runs it, and under `bash -e` as well, because #225's review
 * verified both by hand and the two must not diverge. What is faked is only the
 * three programs it drives: `npm`, `npx` and `node` are replaced by stubs on
 * PATH that append their argv to a log and exit 0, except for one chosen
 * command which exits 1. Every assertion below is on the DECISION the hook made
 * — its exit status and which commands it actually invoked — never on the text
 * it printed. A test of banner strings gets deleted the first time someone
 * rewords a message, and takes the real coverage with it.
 *
 * `git` is deliberately NOT stubbed. The preamble's whole job is reading a real
 * repository (`git rev-parse HEAD`, `git diff HEAD --`, `git ls-files`), so
 * every case runs against a scratch clone with two commits and an `origin` it
 * can fetch, and answers the question a real push asks.
 *
 * Out of scope, by the issue: the hook's own bypasses. `--no-verify` is git's
 * and `HUSKY=0` is husky's `_/h`; neither is this file's to control.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitSandboxEnv, initSandboxRepo } from "../support/git-sandbox";

const ROOT = resolve(__dirname, "../..");

/**
 * The files under test, overridable so the seeded-fault runs this repo's
 * standard demands — break the guard, watch it go red, restore it — can be
 * done against a scratch COPY rather than by editing the tracked hook, which
 * is how a break gets committed. Unset, these are the real files.
 *
 * The override is refused whenever npm is the caller ($npm_lifecycle_event is
 * set by `npm run test:unit`, and by the hook's step 6): a stale export in
 * somebody's profile would otherwise have all 44 hook runs prove a file the
 * repo does not ship, silently, inside the gate. The seeded runs go through
 * `npx vitest run` directly, which sets it to "npx" — hence the exact test
 * for the one value npm scripts use.
 */
function fileUnderTest(variable: string, tracked: string): string {
  const override = process.env[variable];
  if (override === undefined) return join(ROOT, tracked);
  if (process.env.npm_lifecycle_event === "test:unit")
    throw new Error(
      `${variable} is set (${override}) while running under npm run test:unit — the gate must test the tracked ${tracked}`,
    );
  console.warn(`[pre-push spec] ${variable} honoured: ${override}`);
  return override;
}

const HOOK = fileUnderTest("PRE_PUSH_HOOK_UNDER_TEST", ".husky/pre-push");
const CI_WORKFLOW = fileUnderTest(
  "CI_WORKFLOW_UNDER_TEST",
  ".github/workflows/ci.yml",
);

/**
 * Every command the hook runs, in order, with the step it belongs to. Step 10
 * is two commands because `coverage_merge_and_gate` chains merge into gate.
 * This list is not documentation: the happy-path case asserts the invocation
 * log EQUALS it, so a gate added, removed, reordered or renamed lands here.
 */
const GATES = [
  { step: 1, command: "npm run format:check" },
  { step: 2, command: "npm run check:docs" },
  { step: 3, command: "npm run lint" },
  { step: 4, command: "npm run typecheck" },
  { step: 5, command: "npx playwright test --forbid-only --list" },
  { step: 6, command: "npm run test:unit -- --allowOnly=false" },
  { step: 7, command: "npm run build" },
  { step: 8, command: "npm run audit:prod" },
  { step: 9, command: "npm run test:e2e:coverage" },
  { step: 10, command: "npm run coverage:merge" },
  { step: 10, command: "npm run coverage:gate -- origin/main" },
] as const;

const ALL_GATES = GATES.map((g) => g.command);

/** Husky runs `sh -e`; #225 verified bash by hand, so both are held here. */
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
}

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
  /** One line per stubbed command, in invocation order: `npm run lint`. */
  log: string[];
}

// ─────────────────────────────────────────────────────── sandbox: stubs & repos

const sandbox = mkdtempSync(join(tmpdir(), "studio-pre-push-"));
const stubDir = join(sandbox, "bin");
const logDir = join(sandbox, "log");
const repoDir = join(sandbox, "repo");
const template = join(sandbox, "template");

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
 * their argv and exit 0, unless the line matches $STUB_FAIL exactly. `node` is
 * stubbed too even though the hook never calls it directly: with all three
 * captured the log is a complete account of what ran, so the happy-path
 * equality assertion catches a step added as a bare `node scripts/…` as well.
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
        '[ "$line" = "$STUB_FAIL" ] && exit 1',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(path, 0o755);
  }
}

let headSha = "";
let parentSha = "";

/** Two commits on `main`, and an `origin` that step 10 can really fetch. */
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
 * A fresh clone per invocation. Not an extravagance: step 10 runs a real
 * `git fetch`, which takes a lock on FETCH_HEAD, so two hook runs sharing a
 * repository would fight each other once these all run in parallel.
 */
async function scratchRepo(tree: Tree): Promise<string> {
  const dir = join(repoDir, String(repos++));
  await git(repoDir, "clone", "--local", "--quiet", template, dir);
  if (tree === "modified" || tree === "staged")
    writeFileSync(join(dir, "tracked.txt"), "uncommitted\n");
  if (tree === "staged") await git(dir, "add", "tracked.txt");
  if (tree === "untracked") writeFileSync(join(dir, "scratch.md"), "notes\n");
  return dir;
}

async function runHook(inv: Invocation): Promise<Outcome> {
  const cwd = await scratchRepo(inv.tree ?? "clean");
  const log = `${cwd}.log`;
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
      }),
    },
  );
  return {
    code,
    stdout,
    stderr,
    log: existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean)
      : [],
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
 * unreachable rather than the real `git@github.com:…` — the hook does not use
 * `$2` today, and if an edit ever does, it must not be able to reach GitHub
 * from inside the gate. The `origin` the hook's step 10 fetches is the scratch
 * clone's own, which points at the local template.
 */
const GIT_ARGS = ["origin", "file:///nonexistent/paypal-dev-studio.git"];

interface Preamble {
  name: string;
  /** What the hook must DECIDE, which is all a caller can observe. */
  decision: "gates" | "skip" | "refuse";
  args?: string[] | null;
  stdin?: () => string;
  tree?: Tree;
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
  // at once: 44 five-minute gates, stubbed, in about a second.
  const plan: [string, Invocation][] = [];
  for (const shell of SHELLS) {
    GATES.forEach((gate, index) =>
      plan.push([
        `fail:${shell}:${index}`,
        { shell, args: GIT_ARGS, stdin: headLine(), fail: gate.command },
      ]),
    );
    for (const c of PREAMBLE)
      plan.push([
        `pre:${shell}:${c.name}`,
        {
          shell,
          args: c.args === null ? null : (c.args ?? GIT_ARGS),
          stdin: c.stdin?.() ?? "",
          tree: c.tree,
        },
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
        expect(run.log).toEqual(ALL_GATES.slice(0, index + 1));
        for (const later of ALL_GATES.slice(index + 1))
          expect(run.log).not.toContain(later);
      });

  // "The hook's pinned order" — this asserts the GATES list above, which is
  // the hook's own sequence. Nothing here enforces ci.yml's ordering; parity
  // below only requires that every CI command is present.
  it("runs all ten steps, in the hook's pinned order, when every one passes", () => {
    for (const shell of SHELLS) {
      const run = outcome(`pre:${shell}:a ref line at HEAD`);
      expect(run.code).toBe(0);
      expect(run.log).toEqual(ALL_GATES);
    }
    expect(new Set(GATES.map((g) => g.step)).size).toBe(10);
  });
});

// ─────────────────────────────────────────────────────────────────── preamble

describe("pre-push preamble: what is actually being pushed", () => {
  for (const shell of SHELLS)
    for (const c of PREAMBLE)
      it(`${shell}: ${c.name} -> ${c.decision}`, () => {
        const run = outcome(`pre:${shell}:${c.name}`);

        if (c.decision === "gates") {
          expect(run.code).toBe(0);
          expect(run.log).toEqual(ALL_GATES);
        } else if (c.decision === "skip") {
          // Nothing to prove: allowed, and not one gate spent on it.
          expect(run.code).toBe(0);
          expect(run.log).toEqual([]);
        } else {
          // Refused before step 1 — no gate is allowed to have measured a tree
          // or a commit the hook cannot speak for.
          expect(run.code).toBeGreaterThan(0);
          expect(run.log).toEqual([]);
        }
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
 * Commands per job, read from the workflow's `run:` steps — inline, and block
 * scalars (`run: |`). Both continuation rules are keyed on the COLUMN of
 * `run:`, not on the line's leading whitespace: for `- run: |` those differ by
 * two, and sibling keys of the same step (`env:`, `if:`) sit at exactly the
 * `run:` column, so the looser measure would swallow them into the block.
 *
 * Anything this parser cannot read THROWS. It exists to not miss a command, so
 * a shape it silently drops is worse than no parser: that is how the census
 * this repo learned the lesson from came back clean on a file it never looked
 * at.
 */
function workflowCommands(yaml: string): Map<string, string[]> {
  const byJob = new Map<string, string[]>();
  let inJobs = false;
  let job: string[] | undefined;
  // Column of the `run:` whose value continues below — a block scalar's lines
  // are collected, a plain scalar's are refused.
  let block: number | null = null;
  let plain: { column: number; value: string } | null = null;
  for (const text of yaml.split("\n")) {
    const indent = text.length - text.trimStart().length;
    if (text.trim() !== "" && plain !== null) {
      // A deeper-indented line after `run: <command>` is that scalar
      // continuing, and YAML folds it into the command. Refused rather than
      // guessed at: `run: npm run x` + a continuation line is a command this
      // parser would otherwise report as `npm run x` alone.
      if (indent > plain.column)
        throw new Error(
          `multi-line plain run: scalar in ${CI_WORKFLOW} (${JSON.stringify(plain.value)} continued by ${JSON.stringify(text.trim())}) — use a block scalar`,
        );
      plain = null;
    }
    if (block !== null) {
      if (text.trim() === "") continue;
      if (indent > block) {
        job?.push(...commandsIn(text));
        continue;
      }
      block = null;
    }
    if (/^jobs:\s*$/.test(text)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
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
    const inline = text.match(/^\s*(?:-\s+)?run:\s*(.*)$/)?.[1]?.trim();
    if (inline === undefined) continue;
    const column = text.indexOf("run:");
    if (inline === "") block = column;
    else if (inline.startsWith("|") || inline.startsWith(">")) {
      if (!/^[|>][-+]?\d*[-+]?(\s*#.*)?$/.test(inline))
        throw new Error(
          `unrecognised run: block header in ${CI_WORKFLOW}: ${JSON.stringify(inline)}`,
        );
      block = column;
    } else {
      job.push(...commandsIn(inline));
      plain = { column, value: inline };
    }
  }
  return byJob;
}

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
