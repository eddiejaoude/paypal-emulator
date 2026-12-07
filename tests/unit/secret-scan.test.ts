/**
 * What the REAL gitleaks decides, run by the real hooks against this
 * repository's `.gitleaks.toml` (#834).
 *
 * tests/unit/pre-push-hook.test.ts stubs gitleaks and holds the pre-push
 * hook's decisions: which range it hands the scanner, that a found secret or
 * a missing scanner refuses before any gate, and that a deletion needs
 * neither. What a stub cannot answer is whether the rules and the triage in
 * the config refuse a realistic secret and pass a documented placeholder, so
 * this spec runs the binary itself. Only `npm`, `npx` and `node` are stubbed,
 * because the steps after the scan are not what is under test here.
 *
 * gitleaks is a hard requirement of this spec for the same reason it is one
 * of the hooks: a missing scanner fails, with the install line, rather than
 * skipping. A skipped secret-scan spec reads exactly like a passing one.
 *
 * No secret is written into this file. Every credential-shaped value is
 * generated per run with `randomBytes`, so this spec cannot itself be the leak
 * it tests for, and our own pre-commit scan passes it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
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

/** What the hooks run, copied into every scratch repository as committed. */
const SHIPPED = [".gitleaks.toml", ".husky/pre-commit", ".husky/pre-push"];

const sandbox = mkdtempSync(join(tmpdir(), "paypal-emulator-secret-scan-"));
const stubDir = join(sandbox, "bin");
const template = join(sandbox, "template");
const origin = join(sandbox, "origin.git");

/** See tests/support/git-sandbox.ts for why no git child inherits GIT_*. */
const CHILD_ENV = gitSandboxEnv();

/**
 * The time each case gets, and setup too. Every case here runs the real
 * hooks or gitleaks, in two populations (unloaded, measured):
 *
 *   - the hook cases run a real hook, most of them with gitleaks and the gate
 *     stubs behind it: up to about 0.5 s each;
 *   - the gitleaks-only cases scan a directory in well under a second, except
 *     the history scan, about 3 s, which has its own bound.
 *
 * The pre-push gate runs this file while other worktrees' suites share the
 * machine, and under that load a case ran past Vitest's default 5 s and
 * refused a push (#1449). A timeout, not a retry: a case that fails still
 * fails, it just gets the time a loaded machine needs.
 */
const REAL_TOOLS_TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: REAL_TOOLS_TIMEOUT_MS });

interface Result {
  code: number;
  /**
   * stdout and stderr together: git hands a hook's output to either. With
   * terminal escape sequences removed, because gitleaks colors its log
   * whenever `NO_COLOR` is unset, pipe or not (measured, gitleaks 8.30.1):
   * the count line arrives as `\x1b[1m1 commits scanned.\x1b[0m`, and with
   * the sequence's `m` right before the digit, `/\b1 commits scanned/` finds
   * no word boundary there. That is what refused commits from a
   * contributor's shell (#1426, #1305).
   */
  output: string;
  /**
   * The same bytes before stripping. Only the leak checks read it
   * (`expectNoLeak`): stripping removes whatever an escape sequence carries,
   * so a value printed inside one would vanish from `output` and pass a
   * check it should fail.
   */
  raw: string;
}

/** The secret appears nowhere in what the hook printed, stripped or not. */
function expectNoLeak(run: Result, secret: string): void {
  expect(run.output).not.toContain(secret);
  expect(run.raw).not.toContain(secret);
}

async function exec(
  file: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<Result> {
  const { promise, resolve: done, reject } = Promise.withResolvers<Result>();
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? CHILD_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (output += chunk));
  child.stderr.on("data", (chunk: string) => (output += chunk));
  child.on("error", reject);
  child.on("close", (code, signal) => {
    if (code === null) reject(new Error(`${file} killed by ${signal}`));
    else done({ code, output: stripVTControlCharacters(output), raw: output });
  });
  return promise;
}

/** git in a scratch repository, or a throw carrying git's own output. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { code, output } = await exec("git", args, { cwd });
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${output}`);
  return output.trim();
}

/**
 * The environment a hook runs in: the npm/npx/node stubs first, so the gates
 * after the scan log their argv and pass, then this machine's PATH, which is
 * where the real gitleaks comes from.
 *
 * `NO_COLOR` is removed so every run sees what a contributor's terminal sees:
 * colored gitleaks output. Inheriting it made the result depend on the shell
 * the suite ran from, and the shell that sets it (an agent harness) is the
 * one where the assertions happened to pass (#1426).
 */
function hookEnv(log: string): NodeJS.ProcessEnv {
  const env = gitSandboxEnv({
    PATH: `${stubDir}:${process.env.PATH ?? ""}`,
    STUB_LOG: log,
  });
  delete env.NO_COLOR;
  return env;
}

function logLines(path: string): string[] {
  return existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean)
    : [];
}

/**
 * A value with a real PayPal credential's shape and entropy: 80 characters of
 * [A-Za-z0-9_-]. Fresh per call, so no run reuses one.
 */
function credentialShaped(): string {
  return randomBytes(60).toString("base64url");
}

let repos = 0;

/** A clone of `origin` with the shipped hooks wired, and its stub log path. */
async function scratchClone(): Promise<{ dir: string; log: string }> {
  const dir = join(sandbox, `clone-${repos++}`);
  await git(sandbox, "clone", "--quiet", origin, dir);
  await git(dir, "config", "core.hooksPath", ".husky");
  return { dir, log: `${dir}.log` };
}

beforeAll(async () => {
  if (spawnSync("gitleaks", ["version"]).status !== 0)
    throw new Error(
      "gitleaks is not on PATH, and both git hooks require it (#834). Install it with `brew install gitleaks`, or the release binary from https://github.com/gitleaks/gitleaks/releases, then run this spec again.",
    );
  mkdirSync(stubDir, { recursive: true });
  for (const name of ["npm", "npx", "node"]) {
    const path = join(stubDir, name);
    writeFileSync(
      path,
      `#!/bin/sh\nprintf '%s\\n' "${name} $*" >>"$STUB_LOG"\nexit 0\n`,
    );
    chmodSync(path, 0o755);
  }
  mkdirSync(join(template, ".husky"), { recursive: true });
  initSandboxRepo(template, CHILD_ENV);
  for (const file of SHIPPED)
    copyFileSync(join(ROOT, file), join(template, file));
  writeFileSync(join(template, "README.md"), "scratch\n");
  // Committed before core.hooksPath exists anywhere, so setup runs no hook.
  await git(template, "add", "--all");
  await git(template, "commit", "--quiet", "-m", "scratch");
  await git(sandbox, "clone", "--quiet", "--bare", template, origin);
}, REAL_TOOLS_TIMEOUT_MS);

afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

// ─────────────────────────────────────────────────────────────── pre-commit

describe("pre-commit: the staged changes are scanned before anything else", () => {
  // Each a file a contributor really writes: an env file, and a response body
  // pasted into a fixture. The rule is named because the refusal must say
  // WHICH check fired, and these are the two the config adds for PayPal.
  const SECRETS = [
    {
      what: "a client secret in an env file",
      file: "config.env",
      rule: "paypal-client-secret",
      body: (value: string) => `PAYPAL_CLIENT_SECRET=${value}\n`,
    },
    {
      what: "an access token in a pasted response body",
      file: "token-response.json",
      rule: "paypal-access-token",
      body: (value: string) =>
        `${JSON.stringify({ scope: "openid", access_token: `A21AA${value}`, token_type: "Bearer" })}\n`,
    },
  ];

  for (const c of SECRETS)
    it(`refuses ${c.what}, naming the file and the rule, never the value`, async () => {
      const { dir, log } = await scratchClone();
      const value = credentialShaped();
      const before = await git(dir, "rev-parse", "HEAD");
      writeFileSync(join(dir, c.file), c.body(value));
      await git(dir, "add", c.file);

      const commit = await exec("git", ["commit", "--quiet", "-m", "leak"], {
        cwd: dir,
        env: hookEnv(log),
      });

      expect(commit.code).toBeGreaterThan(0);
      expect(commit.output).toMatch(new RegExp(`RuleID:\\s+${c.rule}\\b`));
      expect(commit.output).toMatch(
        new RegExp(`File:\\s+${c.file.replace(".", "\\.")}\\b`),
      );
      expectNoLeak(commit, value);
      expect(await git(dir, "rev-parse", "HEAD")).toBe(before);
      // Refused before lint-staged, so nothing rewrote or re-staged the file.
      expect(logLines(log)).toEqual([]);
    });

  // The placeholders CONTRIBUTING.md documents. Same file, same variable:
  // the only difference from the refusal above is the value.
  for (const placeholder of [
    "paypal-emulator-mock",
    "<sandbox secret>",
    "$PAYPAL_CLIENT_SECRET",
    "",
  ])
    it(`passes the documented placeholder ${JSON.stringify(placeholder)}`, async () => {
      const { dir, log } = await scratchClone();
      const before = await git(dir, "rev-parse", "HEAD");
      writeFileSync(
        join(dir, "config.env"),
        `PAYPAL_CLIENT_SECRET=${placeholder}\n`,
      );
      await git(dir, "add", "config.env");

      const commit = await exec("git", ["commit", "--quiet", "-m", "safe"], {
        cwd: dir,
        env: hookEnv(log),
      });

      expect(commit.code, commit.output).toBe(0);
      expect(await git(dir, "rev-parse", "HEAD")).not.toBe(before);
      expect(logLines(log)).toEqual([
        "npx lint-staged",
        "npm run typecheck",
        "npm run test:unit",
      ]);
    });

  it("stops with the install line when gitleaks is not on PATH", async () => {
    // The hook checks for the scanner before it calls anything else, so a
    // PATH of the stubs alone (plus the /usr/bin:/bin gitSandboxEnv adds)
    // is a machine without it.
    const { dir, log } = await scratchClone();
    const env = gitSandboxEnv({ PATH: stubDir, STUB_LOG: log });
    expect(
      ["/usr/bin", "/bin"].filter((d) => existsSync(join(d, "gitleaks"))),
    ).toEqual([]);

    const hook = await exec("sh", ["-e", ".husky/pre-commit"], {
      cwd: dir,
      env,
    });

    expect(hook.code).toBeGreaterThan(0);
    expect(hook.output).toContain("gitleaks is not installed");
    expect(hook.output).toContain("brew install gitleaks");
    expect(hook.output).toContain(
      "https://github.com/gitleaks/gitleaks/releases",
    );
    expect(logLines(log)).toEqual([]);
  });
});

// ───────────────────────────────────────────────────────────────── pre-push

describe("pre-push: the pushed range is scanned, and only the pushed range", () => {
  /** A real push of HEAD to a new branch on the scratch origin. */
  async function push(dir: string, log: string, branch: string) {
    return exec(
      "git",
      ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`],
      {
        cwd: dir,
        env: hookEnv(log),
      },
    );
  }

  /** Whether `branch` reached the scratch origin. */
  async function published(branch: string): Promise<boolean> {
    const { code } = await exec(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
      { cwd: origin },
    );
    return code === 0;
  }

  it("refuses a range holding a secret that pre-commit never saw", async () => {
    // `--no-verify` is how a commit skips pre-commit; a rebase, a
    // cherry-pick and a merge never run it at all. This is the second look.
    const { dir, log } = await scratchClone();
    const value = credentialShaped();
    writeFileSync(join(dir, "config.env"), `PAYPAL_CLIENT_SECRET=${value}\n`);
    await git(dir, "add", "config.env");
    await git(dir, "commit", "--quiet", "--no-verify", "-m", "leak");

    const run = await push(dir, log, "leaky");

    expect(run.code).toBeGreaterThan(0);
    expect(run.output).toMatch(/RuleID:\s+paypal-client-secret\b/);
    expect(run.output).toMatch(/File:\s+config\.env\b/);
    expectNoLeak(run, value);
    expect(await published("leaky")).toBe(false);
    // Refused at second zero: not one gate, not even the advisory, ran.
    expect(logLines(log)).toEqual([]);
  });

  it("passes a branch with no new commits: an empty range", async () => {
    const { dir, log } = await scratchClone();

    const run = await push(dir, log, "no-new-commits");

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/\b0 commits scanned/);
    expect(await published("no-new-commits")).toBe(true);
  });

  it("does not rescan what the remote already has", async () => {
    // A secret already published (with --no-verify, on both hooks) is the
    // remote's history, which a push cannot take back: rotation is the
    // remedy, not refusing every later push. The range excludes it, and a
    // clean commit on top goes through.
    const { dir, log } = await scratchClone();
    writeFileSync(
      join(dir, "config.env"),
      `PAYPAL_CLIENT_SECRET=${credentialShaped()}\n`,
    );
    await git(dir, "add", "config.env");
    await git(dir, "commit", "--quiet", "--no-verify", "-m", "old leak");
    await git(
      dir,
      "push",
      "--quiet",
      "--no-verify",
      "origin",
      "HEAD:refs/heads/main",
    );
    writeFileSync(join(dir, "notes.md"), "clean\n");
    await git(dir, "add", "notes.md");
    await git(dir, "commit", "--quiet", "--no-verify", "-m", "clean");

    const run = await push(dir, log, "on-top");

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/\b1 commits scanned/);
    expect(await published("on-top")).toBe(true);
  });

  it("refuses a secret added while resolving a merge", async () => {
    // `git log -p` prints no diff for a merge commit, so without
    // --remerge-diff gitleaks scanned this merge as nothing and the push went
    // through (review of #884, measured on 8.30.1). Both parents are clean;
    // only the merge commit itself adds the secret.
    const { dir, log } = await scratchClone();
    await git(dir, "checkout", "--quiet", "-b", "side");
    writeFileSync(join(dir, "side.md"), "side\n");
    await git(dir, "add", "side.md");
    await git(dir, "commit", "--quiet", "--no-verify", "-m", "side");
    await git(dir, "checkout", "--quiet", "main");
    writeFileSync(join(dir, "main.md"), "main\n");
    await git(dir, "add", "main.md");
    await git(dir, "commit", "--quiet", "--no-verify", "-m", "main");
    await git(dir, "merge", "--quiet", "--no-ff", "--no-commit", "side");
    const value = credentialShaped();
    writeFileSync(join(dir, "config.env"), `PAYPAL_CLIENT_SECRET=${value}\n`);
    await git(dir, "add", "config.env");
    await git(dir, "commit", "--quiet", "--no-verify", "-m", "merge side");

    const run = await push(dir, log, "evil-merge");

    expect(run.code).toBeGreaterThan(0);
    expect(run.output).toMatch(/RuleID:\s+paypal-client-secret\b/);
    expect(run.output).toMatch(/File:\s+config\.env\b/);
    expectNoLeak(run, value);
    expect(await published("evil-merge")).toBe(false);
    expect(logLines(log)).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────── the config

describe("this repository's config", () => {
  // The history scan reads every commit HEAD reaches, so its cost grows with
  // the repository: about 3 s unloaded at about 2,000 commits. Throttled to
  // background QoS, two runs took 28.4 s and 34.6 s, and a third was stopped
  // at the 60 s it had then, so its cost is unknown (#1464). Its bound is
  // 120 s, about 40 times its unloaded cost and over three times the slowest
  // throttled run that finished, without making a hang wait long to fail.
  // Written as a number literal because prettier keeps a test call's layout
  // only for one: a named constant there reflows the whole case.
  it("finds nothing in HEAD's history, merge resolutions included", async () => {
    // The acceptance check of #834, held: an allowlist entry deleted, or a
    // rule added that the triaged fixtures trip, fails here rather than on
    // the next push. HEAD's history rather than `--all`, so a local branch
    // somebody else is working on cannot decide this run, and with
    // --remerge-diff because that is how the pre-push scan reads a merge.
    // Read-only: gitleaks runs `git log` and writes nothing.
    const run = await exec(
      "gitleaks",
      [
        "git",
        "--config=.gitleaks.toml",
        "--redact",
        "--no-banner",
        "--verbose",
        "--log-opts=--remerge-diff HEAD",
        ".",
      ],
      { cwd: ROOT },
    );

    expect(run.code, run.output).toBe(0);
    expect(run.output).toMatch(/no leaks found/);
  }, 120_000);

  // The emulator-cert allowlist entry covers a private-key match that runs
  // from one bare PEM header literal to another. A key pasted between them
  // moves the end of that match, and an entry that only checked how the
  // match starts, or that it ends at a quoted header, allowed it (review of
  // #884). Both a bare block and a string literal must still be reported.
  // The markers are assembled at run time, like every other credential-shaped
  // value here: written out whole, this file would trip its own scan.
  const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const end = ["-----END", "PRIVATE KEY-----"].join(" ");
  const keyBody = randomBytes(96).toString("base64");
  for (const [what, pasted] of [
    ["a bare PEM block", `${begin}\n${keyBody}\n${end}`],
    [
      "a PEM string literal",
      `    const key = "${begin}\\n${keyBody}\\n${end}";`,
    ],
  ] as const)
    it(`reports ${what} pasted inside the allowlisted emulator-cert span`, async () => {
      const file = "tests/unit/emulator-cert.test.ts";
      const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
      const open = lines.findIndex((line) => line.includes(`"${begin}",`));
      expect(open, "the allowlisted header literal moved").toBeGreaterThan(0);
      const copy = join(sandbox, `pasted-key-${repos++}`);
      mkdirSync(join(copy, "tests/unit"), { recursive: true });
      writeFileSync(
        join(copy, file),
        [...lines.slice(0, open + 3), pasted, ...lines.slice(open + 3)].join(
          "\n",
        ),
      );
      const asCommitted = join(sandbox, `as-committed-${repos++}`);
      mkdirSync(join(asCommitted, "tests/unit"), { recursive: true });
      copyFileSync(join(ROOT, file), join(asCommitted, file));

      const scan = (dir: string) =>
        exec(
          "gitleaks",
          [
            "dir",
            `--config=${join(ROOT, ".gitleaks.toml")}`,
            "--redact",
            "--no-banner",
            "--verbose",
            ".",
          ],
          { cwd: dir },
        );
      const [pastedRun, committedRun] = await Promise.all([
        scan(copy),
        scan(asCommitted),
      ]);

      expect(pastedRun.code).toBeGreaterThan(0);
      expect(pastedRun.output).toMatch(/RuleID:\s+private-key\b/);
      // And the entry still does its job on the file as committed.
      expect(committedRun.code, committedRun.output).toBe(0);
    });
});
