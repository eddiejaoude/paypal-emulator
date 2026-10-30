# Contributing to PayPal Emulator

Thanks for wanting to help! PayPal Emulator is a local developer dashboard + PayPal
API emulator; the bar for changes is that they keep the zero-setup offline
promise intact and never make the emulator lie about how real PayPal behaves.

## Getting started

PayPal Emulator needs **Node.js 24 (the Active LTS line) and npm 11**. `.nvmrc` pins
the exact version the pre-push gate and CI run, so `nvm use` (or `fnm use`)
gives you the same runtime and the same bundled npm as every check below. The
gate refuses to start on any other Node major ("Run `nvm use`: the gate runs
on Node 26.8.2, `.nvmrc` pins 24.20.0."). `engines` requires `node >=24` and
`npm >=11`, and `.npmrc` sets `engine-strict`, so an install on an older Node
stops with `EBADENGINE` instead of warning: Node 20 went end-of-life in March
2026 and 22 is in maintenance.

The repository is private, so cloning needs a GitHub account the maintainer
has given access to; without access the clone fails at authentication. Over
SSH, `git@github.com:eddiejaoude/paypal-emulator.git` works the same way.

```bash
git clone https://github.com/eddiejaoude/paypal-emulator.git paypal-emulator && cd paypal-emulator
nvm use                  # or: fnm use. Selects the version in .nvmrc; `nvm install` first if it is missing
brew install gitleaks    # required: both git hooks scan for secrets with it
npm install              # must not change package-lock.json
npx playwright install --with-deps chromium webkit   # required for `npm test` and the pre-push gate
npm run tunnel:install   # optional — only needed to work on the tunnel feature
npm run dev          # http://localhost:2999 — works with no credentials
```

The e2e suite, and so the pre-push gate, runs Chromium and WebKit projects,
so it needs both browser engines. Install them once per machine (and again
after a Playwright upgrade); without them `npm test` and the gate build the
app first and then fail on a missing browser executable.

Both git hooks scan for secrets with [gitleaks](https://github.com/gitleaks/gitleaks)
(8.25 or later; the config was measured with 8.30.1), so install it once per
machine before your first commit. Off macOS, put the release binary for your
platform from the [releases page](https://github.com/gitleaks/gitleaks/releases)
on your PATH. Without it, a commit or a push stops with that instruction
instead of skipping the scan. See [Secret scanning](#secret-scanning).

No PayPal account is needed for most development: offline mode seeds a full
sample dataset and serves the emulator at `/api/mock`.

A first run with an empty data directory lands on the setup wizard rather than
the dashboard, because PayPal Emulator holds no credentials until you give it some.
Click **Start offline instead** to get the sample dataset, or export
`PAYPAL_EMULATOR_OFFLINE=1` to pin offline and skip the wizard for good. That is also
what the test servers and CI do.

Publishing or forking this template? Stamp your repository URL into the
README's clone line, `package.json` and the issue templates in one go:

```bash
npm run set-repo-url -- https://github.com/you/your-repo
```

The `cloudflared` binary is **not** downloaded automatically. The upstream
package fetches whatever release is newest and verifies nothing, so PayPal
Emulator does the download itself against a per-platform SHA-256 pin and
deletes any binary the dependency planted without that provenance.
`npm run tunnel:install` fetches the pinned release from Cloudflare's GitHub
releases once (or set `CLOUDFLARED_AUTO_INSTALL=1` during `npm install`, for
example on a CI runner). Everything except the tunnel works without it.

## Before you open a PR

GitHub Actions is **off for this repository** (the monthly allowance is spent,
which is a decision rather than an outage), so nothing runs on your pull
request and no green check guards `main`. The
workflows under `.github/workflows/` are kept for the month the allowance
comes back; until then this list is the gate, it runs on your machine, and
`.husky/pre-push` runs it for you:

```bash
npm run format:check      # prettier
npm run check:docs        # documentation drift (the Configuration page, .env.example, known PAYPAL_EMULATOR_* names, module-load env reads, the project tree, links, anchors, architecture citations)
npm run lint              # eslint
npm run typecheck         # tsc --noEmit
npx playwright test --forbid-only --list      # refuses a focused e2e test; loads every spec, runs none
npm run test:unit -- --allowOnly=false        # Vitest, refusing a focused unit test; V8 coverage → coverage/unit
npm run test:unit:populated                   # the same suite in a throwaway worktree whose .paypal-emulator/ has data in it
npm run build             # next build
npm run audit:prod        # advisories in PayPal Emulator's and examples/nextjs-checkout's production dependencies (scripts/audit-gate.mjs)
npm run test:e2e:coverage # COVERAGE=1 build, the Playwright suite, then coverage/e2e
git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
npm run coverage:merge                        # both raw dumps → coverage/merged
npm run coverage:gate -- origin/main          # the floors and the 80% patch gate
```

Those are the gates `.github/workflows/ci.yml` runs, in its order, and one
pair CI has no need of: neither runner refuses a focused test locally
(Playwright's `forbidOnly` and Vitest's `allowOnly` are both keyed on `$CI`),
so a stray `test.only` would let the e2e step pass on a handful of tests and
an `it.only` would let the unit step pass on one, with a coverage "regression"
at the last step as the only symptom. `--list` loads the config and every
spec without starting a server, so that guard costs under a second. Both
halves are enforced by the runners rather than by a pattern over the test
files, and the seeded `it.only` that walked through the pattern is the
standing example under
[Seeded faults](#seeded-faults-attack-your-guards). CI's
`flaky-report` step is deliberately absent in the other direction: with
`retries: 0` off CI a flake fails the push outright, and there is no fresh
`playwright-report/results.json` for the report to read.

A full run is about five minutes on an M4 Pro, four of them Playwright. The
hook prints `[pre-push N/11]` before each step and aborts the push on the
first failure, so the thing that broke is the last line on your terminal
rather than something to scroll back for. It also refuses rather than
pretends: the gates measure the working tree, so a dirty tracked tree or a
push of anything but HEAD is turned away with the reason, while a deletion, a
tag and an already-up-to-date ref are waved through because there is nothing
for the gates to speak for. The hook adds no bypass of its own: no `SKIP=`,
no per-step opt-out. Git's `--no-verify` is the only one there is, and it is
for a WIP branch nobody will merge.

The gate also refuses to run on a Node major other than the one `.nvmrc`
pins, before the first gate starts, because every step would otherwise
measure a runtime CI does not use. It compares majors only, so a different
patch or minor passes, and a missing, empty or non-numeric `.nvmrc` is refused
rather than skipped (`scripts/check-node-version.mjs`). The fix it prints is
`nvm use`.

Before the eleven gates, the hook runs one online check that is a note rather
than a gate: whether PayPal has changed any of the OpenAPI documents the
emulator is pinned to. It cannot abort a push, and it cannot report an
unreachable upstream as current. See
[Refreshing the pinned PayPal documents](#refreshing-the-pinned-paypal-documents).
Before even that, and before the dirty-tree check, it scans the commits the
push would publish for secrets, which costs well under a second for a
branch's own commits and refuses the push outright on a hit. See
[Secret scanning](#secret-scanning).

The gates leave output behind: `.next/`, `coverage/`, `.coverage/`,
`playwright-report/`, `test-results/` and the unit suite's `.tmp-*` scratch
directories. `npm run clean` (`scripts/clean.mjs`) deletes exactly those
directories at the repository root, prints each one it removed, and exits 0
when there was nothing to remove. It never touches `.paypal-emulator/` (your developer
data) or `.paypal-emulator-e2e/` (the e2e suite's disposable data, one child per test
server), which is why it exists rather than `git clean -fdX`: that also
deletes `.paypal-emulator/`, including `state.json` with your sandbox credentials, and
`.env.local`. Do not run it
while the unit suite is running, because the catalog tests keep their scratch
files in those `.tmp-*` directories.

**How the hook reaches you, including in a linked worktree.**
`core.hooksPath` is `.husky`, a tracked directory, and both hooks are
committed mode 100755, so the hook exists wherever the repository does. `npm
install` sets that config once per clone through the `prepare` script; it
generates nothing, and there is nothing to install per worktree. One thing
husky did provide is gone with it: its shim put `node_modules/.bin` on PATH
and sourced `~/.config/husky/init.sh`. These hooks call only `npm` and `npx`,
so a terminal is unaffected, but a GUI git client that found `npm` through
that init file will now refuse the push with `npx: not found` and exit 127.
Loud rather than silent, and the fix is that client's own PATH.

It used to be husky, and this is worth knowing because of what it cost.
`core.hooksPath` pointed at `.husky/_`, a gitignored directory husky's
`prepare` writes during `npm install`. The path is relative and git config is
shared between worktrees, so a linked worktree that was never installed had
the setting and not the directory: git looked for a hook file, found none,
and pushed with no output and exit 0. Four of the five PRs in the #274 stack
landed that way, and the coverage floor they broke went unmeasured for a
week (#288). If you are on a clone from before that change, `npm install`
once is the whole migration; `tests/unit/pre-push-hook.test.ts` fails with
the reason if you have not. Everything else about working in a linked
worktree is under
[Working in a linked worktree](#working-in-a-linked-worktree).

Those five minutes are now the cost of `git push` itself, which matters to
anything that runs one on a deadline: a wrapper, an editor integration or an
agent with the usual 300-second command timeout kills the push mid-gate and
buys you another five minutes on the retry, so raise the timeout above the
run rather than discovering it at the last step.

**An interrupted run cleans up after itself, and the next one clears what it
could not.** A wrapper that kills the push mid-gate is how this machine ended
up with eighteen `next start` processes and five support fakes still holding
suite ports, all reparented to init: Playwright spawns every `webServer` in
its own process group, and the only hooks that stop those groups are SIGINT
and a normal exit, so a SIGTERM, a closed terminal or a timed-out wrapper
leaves them all running. The next run then failed on whichever port they held,
with a Playwright refusal that reads exactly like a regression in the branch
under test, and that was misread as one on three separate handoffs (#450).
Two things now happen instead:

- The suite installs its own SIGTERM and SIGHUP handlers, so an interrupted
  run stops the servers it started. Measured: SIGTERM mid-boot with eleven
  servers up, and nothing left listening in the window afterwards.
- Every run starts with a preflight sweep of the ports `e2e/support/ports.ts`
  derives, and says what it found either way:
  `[e2e preflight] reaped 3 orphaned suite processes from an earlier run:`,
  one line per process with its port, PID and command line, or
  `[e2e preflight] no leftover suite servers on ports 3982 to 3999` when the
  window is clear. A silent preflight would be indistinguishable from one
  that did not run.
- It kills only a LEFTOVER: the holder has to be a `next start` on the port
  it is holding, a file under `e2e/support/`, or a cloudflared publishing one
  of those ports, AND nothing may own it. Ownership is what the row above the
  suite's own wrappers says, and there are three answers. This run owns it,
  in which case Playwright's `reuseExistingServer` decides rather than the
  reaper. Nothing owns it, which is a leftover and is reaped. Or another live
  process owns it, which means a run is still going: its servers are named
  with the runner that owns them and never signalled, and the message says to
  wait for that run or to take a window of your own. So two runs on one
  machine cannot kill each other, and the second one to start is the one that
  stops.
- Anything else listening on a suite port is named with its PID and its
  command line and the run stops, because a process the suite cannot
  attribute to itself is not the suite's to kill.
- `E2E_PORT` moves the whole map, which is how you run the suite beside
  something that is staying where it is, including another run of the suite.

Both halves live in `e2e/support/orphan-reaper.ts`, which the config lists
first in its reporter arrays: a reporter's constructor is the last hook that
runs before the first server boots, and `globalSetup` is already too late by
eleven servers.

**Push over SSH with keepalives, or the hook turns you away at second zero.**
git dials the remote BEFORE it runs the hook and holds that connection open
for the whole gate, so over SSH those five minutes are five minutes of an idle
socket. GitHub's sshd closes it first and git then dies writing to a
connection that is already gone. Twice recorded on #307: once as
`send-pack: unexpected disconnect while reading sideband packet` with exit
128, and once with no error line at all and exit 141 (SIGPIPE) after
`All 11 gates passed`, no `To github.com:` line, and a branch that had not
moved. Keepalives only apply at the dial, which has already happened by the
time a hook runs, so the hook cannot set them; it reads the effective value
with `ssh -G` for the remote's own destination and refuses immediately rather
than spending the gate on a connection that will not be there at the end. Two
lines, once per machine:

```text
Host github.com
    ServerAliveInterval 20
    ServerAliveCountMax 30
```

`GIT_SSH_COMMAND="ssh -o ServerAliveInterval=20 -o ServerAliveCountMax=30" git
push` does the same for one push, and so does `core.sshCommand`: the probe
runs whichever of those git would have dialled with, in git's own precedence,
so a keepalive carried there counts. The destination it asks about includes
the URL's user, because `Match user git` is a real place to keep this and only
matches when the user is there. An HTTPS, `git://` or local remote holds no
idle connection and is not checked, and an ssh wrapper with no `-G` to ask
(plink, a corporate shim) is named in a warning, with the command that shows
why, and the gate runs anyway: not knowing is not a reason to refuse a push.

The patch gate needs a base to diff against, which a runner reads from
`GITHUB_BASE_REF`. There is no runner, so the hook passes `origin/main` as an
argument instead (`scripts/coverage-gate.mjs` falls back to `argv[2]`), and
both halves of the gate (the floors and the patch percentage) measure
locally with no PR and no token. The fetch above is part of that and not a
formality: against a stale `origin/main` the diff includes lines `main`
already has, and the explicit refspec is there because a bare
`git fetch origin main` can exit 0 without writing `origin/main` at all, and
the gate answers a missing base by skipping the patch half.

`coverage:merge` trusts whatever is sitting in `coverage/unit`, which used to
make the hand-run list above a trap: a partial `npx vitest run <file>` rewrote
that directory with a report of just the file you ran, and the gate then
printed a plausible percentage computed from the wrong population with nothing
to say it did. Coverage is opt-in now: `vitest.config.ts` enables the provider
only under `COVERAGE=1`, which the `test:unit` script sets, exactly as
`test:e2e:coverage` does, so a scoped `npx vitest run <file>` measures
nothing, writes nothing, and says on the way out which floor it did not
enforce (#231). Run `npm run test:unit` before the gate: that is the run whose
numbers it reads, and running it in order every time is why the hook's numbers
can be trusted.

Three edges worth knowing rather than rediscovering.

- **`npm run test:unit -- tests/unit/foo.test.ts` still writes a subset.** The
  script supplies `COVERAGE=1` and npm appends your filter, so the provider
  runs over the files you named, and both of the unit floor's advisory lines,
  the "bump the floor" nudge and the "no headroom for the next merge" warning,
  are computed from those files alone. Neither says anything about the whole
  suite. Same for an explicit `npx vitest run --coverage <file>`.
  Use `npx vitest run <file>` while iterating, which measures nothing, and
  finish with a full `npm run test:unit` before the gate.
- **A full run that FAILS a test writes no report at all.** Vitest cleans
  `coverage/unit` at startup and skips report generation on failure, leaving
  only its `.cache` there. The run stays quiet about the floor, because the
  failures are the thing to read.
- **`coverage:merge` refuses a half with no dumps.** It names the empty one and
  the command that writes it, and exits 1. That check is this repo's, not
  monocart's: monocart skips a missing `inputDir` with a log line and reports
  the survivor, which is how a wiped unit half once produced a percentage over
  the e2e half alone and exited 0.

The **pre-commit** hook is deliberately smaller: a gitleaks scan of the staged
changes first (see [Secret scanning](#secret-scanning)), then `lint-staged`
(prettier and `eslint --fix` over the staged files, re-staged afterwards),
then `typecheck` and `test:unit`. Those two cannot be narrowed to a file list
(`tsc` checks the program, and a staged edit breaks its importers), and the
unit suite is a couple of seconds. Whole-tree `format:check` and `lint` were
taken back out of it: they cost seconds on every commit and reported files the
commit never touched. The expensive run belongs where the code leaves your
machine, which is the push.

### Secret scanning

PayPal Emulator handles sandbox client secrets, and request and response bodies get
pasted into fixtures, tests and docs, so both hooks run
[gitleaks](https://github.com/gitleaks/gitleaks) with the repository's
`.gitleaks.toml` (#834). GitHub secret scanning and push protection are not
enabled on this repository and Actions is off, so these two hooks are the
only control; [SECURITY.md](./SECURITY.md#secret-scanning) records that.

- **pre-commit** runs `gitleaks git --staged` before anything else, so a
  secret never enters a commit.
- **pre-push** runs `gitleaks git --log-opts="--remerge-diff <pushed tips>
--not --remotes=<remote> <remote tips>"` before anything else: every commit
  the push would publish, and none the remote already has. That is the only
  look a commit gets that pre-commit never saw (`--no-verify`, a rebase, a
  cherry-pick, a merge). `--remerge-diff` is what covers the merge: gitleaks
  reads `git log -p`, which shows no diff for a merge commit at all, so a
  secret added while resolving one was invisible to it. With the flag, a merge
  shows only what its resolution changed. That needs git 2.36 or later, and
  an older git (Ubuntu 22.04 ships 2.34) is refused with an upgrade line
  rather than scanned: gitleaks treats the `git log` that fails on the
  unknown option as "no leaks found", so a scan there would pass with nothing
  scanned. A branch with no new commits is an empty range, which is scanned
  as 0 commits and passes. Tags are scanned too: they spend no gates, but
  they can publish a commit no branch has.

Both pass `--config=.gitleaks.toml` explicitly, so a `GITLEAKS_CONFIG` in your
shell profile cannot replace the triage, and both run with `--redact
--verbose`: a refusal names the file, line and rule, and never prints the
value. The config extends gitleaks' default rules with two PayPal ones,
`paypal-client-secret` and `paypal-access-token`.

A hit is a decision, never a line to delete:

- **A real credential**, sandbox included, is compromised the moment it is in
  a commit. Rotate it in the PayPal developer dashboard first, then rewrite the
  unpushed commit. If it was already pushed, the history still has it, so
  rotation is the fix and removal is cleanup. Tell the maintainer as
  [SECURITY.md](./SECURITY.md) describes.
- **A test value that only looks like one** gets a documented placeholder
  instead: `paypal-emulator-mock` (what the emulator accepts and the docs use),
  `<sandbox secret>` in prose, `$PAYPAL_CLIENT_SECRET` or
  `{{PAYPAL_CLIENT_SECRET}}` for a reference, or an empty value. A test that
  needs a credential's shape builds it at run time
  (`tests/unit/secret-scan.test.ts` uses `randomBytes`) rather than
  committing one.
- **A value that has to stay** gets an `[[allowlists]]` entry in
  `.gitleaks.toml`, scoped to one rule, to the files it names (never a
  directory or a glob) and, where it has one, the value's shape, with the
  reason in `description`. The existing entries are the triage of the 14 hits
  the first full-history scan found. A later file that hits for the same cause
  widens the matching entry's `paths` rather than adding a second entry; the
  MCP docs page (#1036) was the first.

The acceptance check for the config, which `tests/unit/secret-scan.test.ts`
also runs over HEAD's history, with `--remerge-diff` so merge resolutions are
read the way the pre-push scan reads them:

```bash
gitleaks git --config=.gitleaks.toml --redact --no-banner --verbose --log-opts="--remerge-diff --all" .
```

### Working in a linked worktree

Agents work this repository in linked worktrees (`git worktree add`), one
per branch, and so does anyone with more than one branch checked out. Every
worktree of a clone shares **one config and one object store**: a config
change made from any of them, such as `core.bare` or `core.hooksPath`, lands
in all of them at once. What each one keeps to itself is its working tree: it
needs its own `npm install`, it has its own `.paypal-emulator/`, and its `npm run dev`
wants port 2999 like every other worktree's, so run one at a time.
`E2E_PORT` moves the e2e suite's port window off another run's.

The hazard is the hook environment. In a linked worktree, git exports
`GIT_DIR` (and an absolute `GIT_INDEX_FILE` for `pre-commit`) into every
hook it runs; in a plain checkout it exports no `GIT_DIR`. Both hooks run
`npm run test:unit`, and an inherited `GIT_DIR` outranks a child's cwd, so a
`git init` in a temp directory re-initializes the calling worktree's gitdir.
That happened here: scratch commits landed on the wrong branch, and
`core.bare=true` was written into the shared config, which broke
`git status` in every worktree at once. It never reproduces under a bare
`npm run test:unit`, because only a hook has a `GIT_DIR` to inherit.
`tests/support/git-sandbox.ts` carries the measured table. So the rules are:

- **A test that shells out to git scrubs `GIT_*` first.** Use
  `gitSandboxEnv()` from `tests/support/git-sandbox.ts` for every git call,
  and `initSandboxRepo()` for anything that creates a repository. A script
  under `scripts/` that a hook runs, and whose git calls should see the
  checkout rather than whatever the hook exported, wraps them in
  `scrubGitEnv()` from `scripts/git-env.mjs`, as `scripts/coverage-gate.mjs`
  does. One that addresses the calling repository on purpose, such as
  `scripts/populated-data-dir-gate.mjs` adding its throwaway worktree, can
  inherit the hook's `GIT_DIR`.
- **Nothing repairs shared `.git` state.** A flipped `core.bare`, a gitdir
  on the wrong branch, a stray entry under `.git/worktrees`: report it on the
  issue you are working, with the command output, and let the owner of the
  clone fix it. A repair run from one worktree lands in all of them.

Remove a worktree once its pull request merges, from any other worktree of
the clone:

```bash
git worktree list                 # every worktree and the branch it holds
git worktree remove <path>        # refuses while it holds untracked or modified files
git worktree prune                # drops registrations whose directory is already gone
```

`git worktree remove` deletes ignored files with the directory and does not
ask, so copy anything you want out of its `.paypal-emulator/` first, including
`state.json`, which holds that worktree's sandbox credentials. A worktree whose
branch is merged is not evidence of live work: nothing removes one when its
pull request merges, so a stale one looks exactly like a busy one. Check the
pull request's state
(`gh pr list -R eddiejaoude/paypal-emulator --head <branch> --state merged`),
not `git branch --merged`: a pull request squash merged straight to `main`
never shows as merged to git, and one that went through an integration
branch shows only when that integration branch reached `main` with a merge
commit.

## Project structure

The tree below is checked: `npm run check:docs` fails on a path it draws that
the repository does not have, and on a count it states that the tree does not
hold (see [Documentation checks](#documentation-checks)).

```
paypal-emulator/
├── proxy.ts                     # Host gate: tunnel traffic may only POST the webhook route
├── paypal.catalog.ts            # Catalog-as-code source (override with PAYPAL_EMULATOR_CATALOG_FILE)
├── playwright.config.ts         # One e2e PayPal Emulator server per environment a spec needs, and the projects
├── app/
│   ├── page.tsx                 # Landing page
│   ├── error.tsx                # Route error boundary
│   ├── global-error.tsx         # The root boundary — a crash in the layout itself
│   ├── actions/                 # 29 Server Action modules + the shared result helper
│   ├── api/
│   │   ├── paypal/[...path]/    # Recording proxy — the one base URL your app points at
│   │   ├── mock/[...path]/      # PayPal API emulator (what the proxy forwards to offline)
│   │   ├── mcp/                 # MCP server over Streamable HTTP, off by default
│   │   ├── catalog/[action]/    # What the `npm run catalog:*` CLI talks to (PAYPAL_EMULATOR_URL)
│   │   ├── webhooks/paypal/     # Receives tunnel events, verifies, forwards to your app
│   │   ├── paypal-emulator/              # sync-status, search, activity (+ seen), health, workflows (+ run), csp-report, and the SSE stream
│   │   └── health/              # forward-target and example-store: is your app, or the bundled store, up?
│   ├── approve/                 # Buyer approval page — offline's stand-in for paypal.com
│   ├── setup/                   # Optional credential wizard (offline needs none)
│   ├── docs/                    # The MDX docs served at /docs — an index plus 30 pages
│   ├── paypal-emulator-throw/            # Throws on render, to prove the boundary; see PAYPAL_EMULATOR_E2E
│   ├── paypal-emulator-csp-probe/        # Renders a stored payload unescaped, to prove the CSP refuses it; see PAYPAL_EMULATOR_E2E
│   └── dashboard/
│       ├── page.tsx             # Overview stats
│       ├── @modal/              # Parallel slot: /approve intercepted as a dialog
│       ├── activity/            # Full activity feed, grouped by payment or subscription, paginated
│       ├── connect/             # Point your app at PayPal Emulator; offline → sandbox
│       ├── payments/            # Payments list + timeline (+ detail pages)
│       ├── subscriptions/       # Billing plans + subscribers (+ per-subscription pages)
│       ├── customers/           # Customer profiles (payments + subs joined on email), with their vault
│       ├── disputes/            # Disputes list + the responses each one accepts
│       ├── invoices/            # Invoicing v2 list (+ per-invoice pages)
│       ├── payouts/             # Payout batches and their items (+ per-batch pages)
│       ├── webhooks/            # Event feed, payload inspector, endpoint manager
│       ├── requests/            # Recording proxy log + error explainer
│       ├── journeys/            # Recorded journeys: the list, the guided recording, one saved journey
│       ├── sandbox/             # Test Lab: API tester + webhook simulator
│       ├── explorer/            # API Explorer: any published PayPal operation, as a form
│       ├── workflows/           # Saved API workflows: the list, one workflow's runs and definition
│       ├── catalog/             # Catalog-as-code browser, editor and apply
│       ├── accounts/            # Sandbox buyer/seller accounts, test cards
│       ├── health/              # Readiness checks (mode-aware) and behavior history
│       ├── logs/                # Sync run history
│       ├── paypal-emulator-throw/        # The same throw, inside the dashboard layout
│       └── settings/            # Credentials, sync controls, chaos, cassettes, data management
├── components/
│   ├── landing/                 # The landing page's flow diagram (@xyflow/react)
│   ├── layout/
│   │   ├── sidebar.tsx          # Grouped nav with foldable sections + activity feed + unseen badges
│   │   ├── activity-icon.tsx    # One icon + color map per feed item type
│   │   ├── nav-items.ts         # The nav pages, labels and groups — one definition
│   │   ├── header/              # The top bar: search, sync chip, relay + MCP toggles
│   │   └── command-palette.tsx  # Cmd+K search over pages, actions and records
│   ├── dashboard/               # Page-specific client components
│   │   ├── test-lab/            # Test Lab: one module per panel + the shared console
│   │   ├── explorer/            # API Explorer: operation picker, schema form, response
│   │   ├── workflows/           # Workflows: create, run controls, run view, definition editor
│   │   ├── webhooks/            # Event feed, payload drawer, endpoints, coverage strip
│   │   └── catalog/             # Catalog editor state, validation and generated code
│   ├── approval/                # The approval card and its Approve / Cancel buttons
│   ├── docs/                    # The docs nav + the matrix /docs/features renders
│   ├── dev/                     # throw-on-render, what the two throw routes render
│   └── ui/                      # Badge, StatCard, empty states, shared primitives
├── lib/
│   ├── emulator/
│   │   ├── handlers.ts          # Public entry — re-exports the router
│   │   ├── handlers/            # One module per PayPal API (orders, payments, …) + router.ts
│   │   ├── events.ts            # Webhook envelopes, delivery, lifecycle transitions
│   │   ├── openapi/             # PayPal's published request contracts (pinned) + the validator
│   │   └── seed.ts              # Sample dataset seeding for offline mode
│   ├── catalog/                 # Catalog-as-code: load, diff, apply, codegen, lockfile
│   ├── explorer/                # The generated operation catalog + request building
│   ├── workflow.ts              # Saved workflows: the declarative format, templates, assertions
│   ├── workflow-runner.ts       # Runs a workflow: pauses, resumes, retries with the same request ids
│   ├── workflow-store.ts        # Workflow definitions as files, runs per environment
│   ├── mcp/                     # The MCP server, its tools and their validation
│   ├── db.ts                    # LibSQL (SQLite) singleton + schema
│   ├── env.ts                   # Mode resolution (offline/sandbox) + config helpers
│   ├── paypal.ts                # Data layer — reads SQLite after sync, falls back to mock
│   ├── paypal-api.ts            # PayPal REST API client (real HTTP, used by sync + sandbox)
│   ├── sync-store.ts            # SQLite read/write + sync_meta tracking
│   ├── webhook-store.ts         # Received-event persistence + forward attempts
│   ├── tunnel.ts                # cloudflared process manager
│   ├── activity.ts              # Activity feed builder — sidebar panel and page
│   ├── activity-groups.ts       # Correlates the feed into the Activity page's expandable groups
│   ├── activity-store.ts        # Ingest-time unseen count + the seen watermark
│   ├── event-bus.ts             # In-process events → SSE stream
│   ├── format.ts                # Date, currency, duration formatters
│   └── mock.ts                  # Static fallback sample data (pre-sync only)
├── scripts/
│   ├── check-docs.mjs           # npm run check:docs — the documentation drift gate
│   ├── populated-data-dir-gate.mjs  # npm run test:unit:populated: the unit suite against a data dir with data in it
│   ├── audit-gate.mjs           # npm run audit:prod: production dependency advisories, PayPal Emulator and the checkout demo
│   ├── coverage-merge.mjs       # npm run coverage:merge — unit + e2e into one report
│   ├── coverage-gate.mjs        # npm run coverage:gate — the floors and the patch gate
│   ├── git-env.mjs              # Child environment without inherited GIT_* variables
│   ├── coverage-e2e.mjs         # Builds coverage/e2e once the servers have flushed, then checks e2e.lines
│   ├── coverage-common.mjs      # Shared configuration for the three coverage scripts
│   ├── flaky-report.mjs         # Names the specs that failed and then passed on retry
│   ├── catalog.mjs              # npm run catalog:status | plan | apply
│   ├── vendor-openapi.mjs       # npm run paypal:vendor | paypal:check, the pinned PayPal documents
│   ├── openapi-drift.mjs        # npm run paypal:drift, is the pin still what upstream main serves?
│   ├── set-repo-url.mjs         # npm run set-repo-url — stamps a fork's own URL
│   ├── clean.mjs                # npm run clean: removes build, test and coverage output, never .paypal-emulator
│   ├── demo.mjs                 # npm run demo: PayPal Emulator and the checkout demo together, offline
│   ├── route-bundle.mjs         # npm run bundle:routes: First Load JS per route, read from an existing .next/
│   ├── postinstall.cjs          # Opt-in cloudflared download (npm run tunnel:install)
│   └── workflows-run.mjs        # npm run workflows:run: saved workflows, headless, for local CI
├── tests/
│   ├── unit/                    # Vitest project `unit` — logic, stores, policies, scripts
│   ├── component/               # Vitest project `component` — one component or hook
│   ├── contract/                # Opt-in contracts against PayPal's sandbox (credentials)
│   └── support/                 # Shared helpers: temp data dirs, indexed reads
├── e2e/
│   ├── support/                 # The port map, the coverage fixture, the loopback fakes
│   └── visual.spec.ts-snapshots/ # The committed macOS and Linux baselines
└── types/
    └── index.ts                 # Shared types — incl. the Order / PaymentTransaction split
```

## Refreshing the pinned PayPal documents

The emulator validates requests against slices of PayPal's published OpenAPI
documents, pinned to one commit in `scripts/vendor-openapi.mjs` (`SPEC_COMMIT`)
and vendored under `lib/emulator/openapi/specs/`. Two different claims are made
about that pin, by two different checks, and keeping them apart is the point:

- **The slices match the pin.** `npm run paypal:check` downloads the documents
  at the pinned commit and compares, byte for byte, the committed slices, the
  Explorer catalog and `upstream.json` with what that commit generates. It
  reads the pin, never upstream `main`, so the answer is deterministic, but it
  needs the network. The offline guard is the unit suite:
  `tests/unit/emulator-openapi.test.ts` checks the shape of the committed
  slices, and `tests/unit/vendor-openapi.test.ts` holds the generated slices
  README to its template (`readmeOf`).
- **The pin matches upstream.** `npm run paypal:drift` resolves
  PayPal's `main` to an immutable SHA and compares the git blob id of the ten
  documents PayPal Emulator consumes against `lib/emulator/openapi/specs/upstream.json`.
  It reads, it names what moved, and it never writes a tracked file: its only
  write is the untracked cache below. Exit 0 is current, 1 is
  drift with every changed document named, and 2 is "upstream could not be
  read", which is deliberately not the same answer as 0.

`.husky/pre-push` runs the freshness check on every push, as a **note rather
than a gate**: two GitHub API reads, about 7.4 kB, roughly half a second. It
prints every step it took, one line per document, and closes on the score:
`✓ 10/10 pinned documents are what main serves, 3 ignored`, or a red `✗` with
how many changed and how many are gone. A run that checked all ten is not
indistinguishable from one that skipped some. It cannot
refuse the push, because upstream drift is not a property of the commit you are
pushing and the remedy is a reviewed refresh, not a fix in your branch. A gate
whose only escape is `--no-verify` would take the eleven real gates down with
it. The last successful answer is cached in `.cache/openapi-drift.json`
(untracked), so an offline push reports how old that answer is instead of going
quiet.

`.github/workflows/openapi-drift.yml` is the same check on a weekly schedule,
where failing hurts nobody's work, and it is **disabled**: the job runs on
manual dispatch, and on schedule only once the repository variable
`OPENAPI_DRIFT_SCHEDULE` is set to `enabled`. Turn it on when the allowance is
back:

```bash
gh variable set OPENAPI_DRIFT_SCHEDULE --body enabled -R eddiejaoude/paypal-emulator
gh workflow run openapi-drift.yml -R eddiejaoude/paypal-emulator   # or run it now
```

When drift is real, the refresh is a reviewed change, because a newly
`required` field becomes a 400 for every user of the emulator:

1. Bump `SPEC_COMMIT` in `scripts/vendor-openapi.mjs` to the SHA the check
   named.
2. `npm run paypal:vendor`, then read the diff: the slices, the
   catalog, and `upstream.json`.
3. Run the offline gates (`.husky/pre-push` covers them).
4. Run `npm run test:contract` when the document and sandbox disagree about a
   rule. That suite needs credentials and creates sandbox resources, so it
   stays a deliberate, separate step: see PayPal sandbox contract suite below.

### The PayPal Server SDK model

The **TypeScript SDK** tab of **Show code** generates calls to
`@paypal/paypal-server-sdk` from a second pinned artifact,
`lib/sdk-code/paypal-server-sdk.json`, which `scripts/vendor-paypal-sdk.mjs`
writes from one release of the SDK. `SDK_VERSION` names that release and
`SDK_INTEGRITY` is its npm `dist.integrity`, checked against the downloaded
tarball before anything is parsed. The SDK is not a dependency of PayPal Emulator, so
nothing tells you a new release shipped: a bump starts from
`npm view @paypal/paypal-server-sdk version`. What a developer sees of this
is described in "The request as code" in `app/docs/api-explorer/page.mdx`.

`npm run paypal:vendor-sdk -- --check` downloads the pinned release and fails
when the committed model is not what it generates. It never writes.

A bump is a reviewed change, because a renamed property, a removed enum
member or a newly required field changes what every snippet says:

1. Bump `SDK_VERSION` and `SDK_INTEGRITY` in `scripts/vendor-paypal-sdk.mjs`
   together. `npm view @paypal/paypal-server-sdk@<version> dist.integrity`
   prints the integrity; a version bumped alone fails the integrity check.
2. `npm run paypal:vendor-sdk`, then read the diff of
   `lib/sdk-code/paypal-server-sdk.json`.
3. Type-check the generated code against the new release before the bump
   lands. In a scratch project outside the repository, install that release
   and TypeScript with `strict` on, write the `lib/paypal.ts` setup snippet
   and the snippet the generator produces for every Explorer example the SDK
   covers, and run `tsc --noEmit`. No gate here can do it, because the SDK is
   not installed; the pull request for #362 records the run for 2.5.0.
4. `npx vitest run tests/unit/sdk-code.test.ts tests/unit/vendor-paypal-sdk.test.ts`,
   then the offline gates (`.husky/pre-push` covers them).

## Indexed reads (`noUncheckedIndexedAccess`)

`tsconfig.json` runs `strict` plus `noUncheckedIndexedAccess`, so `array[i]`,
`record[key]` and a destructured element are typed `T | undefined`. That is
the truth (the index may be past the end), and it is the flag that finds the
reads which really can miss.

Fix such an error by making the read honest, never by hiding it:

- a fallback that is the value the caller already meant: `?? 0`, `?? ""`,
  `?? []`, or `charAt(i)` for a character;
- a check on the VALUE instead of on the length: read the element first, then
  `if (!first) return …`; that is the same test the `length === 0` was;
- a type that says the index is known: `as const` tuples, a
  `Record<Union, T>`, or a type predicate (see `hasSegments` in
  `lib/emulator/handlers/router.ts`).

In tests, read through the shared helpers instead of asserting:

```ts
import { at, key } from "../support/at"; // e2e: "@/tests/support/at"

expect(at(body.details, 0).issue).toBe("ORDER_NOT_APPROVED");
expect(key(headers, "paypal-transmission-sig")).toBe(signature);
```

`at()`/`key()` throw naming the index (and the length) or the key (and the
keys there were), so a spec that reads one row too many fails saying so
instead of `Cannot read properties of undefined`.

`!` and `as` are not fixes: they assert what the flag asked you to check. If
a value genuinely cannot be missing, say why in a comment next to the guard.

## Tests

Three layers run offline, on every change, three homes:

| Layer         | Lives in                        | Runner                                      | Use it for                                                                              |
| ------------- | ------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------- |
| **unit**      | `tests/unit/**/*.test.ts`       | Vitest project `unit` (node)                | pure logic, stores, policies, scripts: anything that needs no DOM                       |
| **component** | `tests/component/**/*.test.tsx` | Vitest project `component` (jsdom)          | one React component or hook, driven with `@testing-library/react` + `user-event`        |
| **e2e**       | `e2e/**/*.spec.ts`              | Playwright, one project per server / device | a route, a server action, a whole flow: the real Next server against a throwaway SQLite |

```bash
npx vitest run --project unit                 # just the node project
npx vitest run --project component            # just the jsdom project
npx vitest run tests/component/toast.test.tsx # one file
```

None of those narrowed runs touches `coverage/unit`, and none of them enforces
the unit floor: both need `COVERAGE=1`, which `npm run test:unit` sets, and a
run without it says so on the way out. Narrowing through the script instead
(`npm run test:unit -- tests/component/toast.test.tsx`) does measure, and
writes a subset report. Either way, finish with a full `npm run test:unit`
before touching the coverage gate; see
[Before you open a PR](#before-you-open-a-pr).

A fourth layer is **opt-in and needs credentials**: the PayPal sandbox
contract suite (`tests/contract/`, `npm run test:contract`). It is not in
`npm test`, `npm run test:unit` or PR CI; see
[PayPal sandbox contract suite](#paypal-sandbox-contract-suite).

A component test belongs in `tests/component/` when the thing under test is a
**component or a browser hook**: a click, a keypress, focus, a listener, a
timer that flips a label. It does not replace the e2e spec for the page that
uses it: the component project proves the widget's own contract, the e2e suite
proves the page wired it up. The primitives everything fans in through
(`ui/pagination`, `ui/copy-button`, `ui/toast`, `ui/route-modal`,
`lib/use-outside-click`) are covered there because a regression in one of them
is a regression on six pages at once.

`tests/component/setup.ts` unmounts every tree between tests and supplies the
one API jsdom lacks and the components need (`matchMedia`). Add to it only what
jsdom genuinely does not implement, because a shared fixture is a shared assumption.

### A focused e2e run

The e2e suite narrows the same way. Build once, then name the spec and its
project:

```bash
npx next build                                                # once: every server waits for .next/BUILD_ID
npx playwright test e2e/disputes.spec.ts --project=chromium   # boots the offline server and nothing else
npm test -- e2e/disputes.spec.ts --project=chromium           # the same, with the build in front (pretest)
```

Playwright's `webServer` list is global, so `playwright.config.ts` picks it
from the command line (`e2e/support/server-selection.ts`, #539). A spec file
belongs to the project whose `testMatch` claims it, that project needs the
server on its `baseURL` port, and a server brings whatever its own
environment dials: the fake PayPal behind `PAYPAL_EMULATOR_PAYPAL_API_BASE`, the
forward sink behind `PAYPAL_EMULATOR_FORWARD_URL`. `--project` alone, a test filter
alone, or both all narrow it, and the run says what it picked before the
first test:

```text
[e2e servers] starting 1 of 17 web servers for this selection: http://localhost:3999. …
```

A bare `npm test`, `npm run test:e2e:coverage` (and so the pre-push hook) and
UI mode (`npm run test:ui`, where other projects can be ticked later) still
start all seventeen.

A spec that reaches a server other than its project's own, by importing that
server's port from `e2e/support/ports.ts`, needs a row in `CROSS_SERVER_SPECS`
in `playwright.config.ts`. Without one, a focused run of it starts without
that server and fails on a refused connection; the `[e2e servers]` line names
the table. `tests/unit/e2e-server-selection.test.ts` reads every spec's
imports and fails on the missing row, and on a project whose `baseURL` port
no `webServer` entry binds.

### Waiting for a navigation

A click, tap or keypress on a `next/link`, or a `router.push`, is a soft
navigation: the URL moves only once the router has the target's RSC payload,
which is a server round trip. `expect(page).toHaveURL` gives that round trip
the 5 second `expect` budget meant for DOM state, and on a loaded full gate it
lost (#816). So a spec waits for a navigation it caused with
`waitForSoftNavigation(page, url)` from `e2e/support/navigation.ts`. It holds
`page.waitForURL` (the navigation budget `page.goto` gets), then waits for any
`app/dashboard` loader to leave. There is no dashboard-wide loading fallback
(#1200), so under `/dashboard` the URL commits with the page itself, except on
the routes that keep a loader of their own: Accounts and Sandboxes, whose
`loading.tsx` commits the URL before the page has rendered (#508). A slow
navigation
anywhere shows the delayed progress bar above `<main>`
(`components/layout/navigation-progress.tsx`), which is not a loader and is not
waited for.

A URL change that never leaves the document, a hash-only link or a control
that rewrites the query with `window.history.pushState` (the Test Lab tabs,
the API Explorer's `?op=`), is asserted with `expectSameDocumentURL` instead.
So is a URL the action must leave in place: after a click, tap or press that
must not move the page (a key the route ignores, a control that only opens
something in place), the unchanged URL is a same-document URL and is asserted
with `expectSameDocumentURL` too. ESLint refuses `expect(page).toHaveURL` as
the statement right after a click, tap or press in `e2e/`, so one of the two
has to be chosen by name (#930).

### Pull request evidence

A pull request that changes something a user sees carries a before and after
pair from the same scenario. `PW_PR_EVIDENCE=1` is the mode that captures it
(`e2e/support/pr-evidence.ts`, #498). Only the string `1` turns it on, and a
run without it is the run described above: the same retries, reporters and
projects, no video, and a trace only on a retry.

With it, every project records a video and a trace of every test it runs, and
the inputs that move pixels without being the change are pinned by the mode
rather than by the spec:

- the viewport is the project's device viewport (1280x720 on the desktop
  projects), and the video is recorded at that size;
- the color scheme is dark and motion is reduced in the browser; the
  timezone is UTC in the browser and on every PayPal Emulator server;
- the clock is frozen at `EVIDENCE_NOW` on every PayPal Emulator server (through
  `e2e/support/frozen-clock.cjs`) and fixed at the same instant in the
  browser (through the coverage fixture every spec imports). The `visual`
  server and spec keep the pins their baselines were taken under.

A frozen clock gives every write the same timestamp, so a test whose claim is
about order in time ("an item ingested after the feed was seen is unseen")
cannot hold under it, however correct the product is. Such a test calls
`advanceEvidenceClock(page, ms)` from `e2e/support/pr-evidence.ts` between
the two writes: in evidence mode it moves the page's PayPal Emulator server forward by
`ms` (and only forward) and pins the browser to the same new instant; in a
normal run it does nothing, because both clocks are real (#990).

Write the scenario as a throwaway spec, for example
`e2e/pr-evidence.spec.ts`, that imports `test` from the coverage fixture as
every spec does and calls `captureEvidence` at the state that shows the
change:

```ts
import { test, expect } from "./support/coverage-fixture";
import { captureEvidence } from "./support/pr-evidence";

test("dashboard overview", async ({ page }) => {
  await page.goto("/dashboard");
  await expect(
    page.getByRole("main").getByRole("heading", { name: "Overview" }),
  ).toBeVisible();
  await captureEvidence(page, "dashboard-overview");
});
```

Then capture each half with one focused command, at the SHA that half
belongs to:

```bash
npx next build && PW_PR_EVIDENCE=1 PW_PR_EVIDENCE_PHASE=before npx playwright test e2e/pr-evidence.spec.ts --project=chromium
```

Run it at the base SHA with `PW_PR_EVIDENCE_PHASE=before`, then at the pull
request's head with `PW_PR_EVIDENCE_PHASE=after`. The images land in
`pr-evidence/before/dashboard-overview.png` and
`pr-evidence/after/dashboard-overview.png`; the video and trace land in
`test-results/`, which the next run clears, so copy them out first. Both
directories are ignored by git, so a capture leaves the clean-tree reporter
green. Attach the files to the pull request and never commit them. Delete
the throwaway spec before you commit: a full run picks it up and
`captureEvidence` fails outside the mode, and the pre-push hook only warns
about untracked files, so nothing else stops it reaching a commit.

An after image is evidence of the SHA it was captured at and of no other. A
capture for a published SHA happens at that SHA, so any commit pushed after
the capture, a review fix included, means capturing the after half again and
replacing it in the pull request. Name the SHA beside the images.

Evidence mode is for the one scenario the pull request changes. Running the
whole suite with it records a video of every test, which is only right when
the whole suite is the changed surface.

### Mocking policy

**A test may not mock the module it is nominally protecting**, and every
mocked module owes a direct test of its own.

`tests/unit/poller.test.ts` mocking `@/lib/forward` is legitimate: it is
testing poller orchestration, and the forward call is a boundary it stands in
for. What made that a problem was that `forward.ts` then had no test at all, so
the mock was the only thing anyone had ever asserted about it. If you mock
`X` in order to test `Y`, either `X` already has its own test or your PR adds
one.

Third-party boundaries are fair game (`next/navigation` in a component test is
the seam under test, since closing a modal IS `router.back()`), but the component
itself is never mocked.

### Negative tests for every gate

Anything that verifies, refuses or allows needs a test from **both** sides. A
signature check that only ever sees a valid signature proves the door opens,
never that it stays shut. So for each gate (`lib/emulator/signature.ts`,
`lib/request-origin.ts`, `proxy.ts`, `lib/webhook-policy.ts`), there is a
tampered body, a wrong key, a replayed transmission id and a missing header.
New gate, same rule: the refusal is the test that matters.

### Seeded faults: attack your guards

The guards this repo leans on were each verified by breaking the thing they
guard, watching them go red, then restoring: the `check:docs` rules, the
coverage gate, the clean-tree reporter, the pre-push matrix, the emulator's
vocabulary guards. Do the same for yours, and put the transcript in the PR.
Across two recent batches eleven defects were found and **not one surfaced
from a suite going red on its own**: a coverage key that named no file, a
patch gate that skipped in silence, two server filters that failed open. A
guard that has stopped checking is precisely the thing a green suite cannot
report. The worked example is #225 (closing #170): its author seeded an
`it.only` to prove the pre-push hook's first-draft `grep` guard, watched the
guard report "no focused tests" while the suite below passed on 2315 of 2324
tests, found the pattern ended in a `\b` this git's ERE does not implement,
and moved the enforcement to the runners instead. That reasoning is the
comment above step 5 of `.husky/pre-push`, which is where someone would
otherwise simplify it back into a grep.

The method has failure modes of its own, and they do not announce themselves,
because a red test feels like proof.

- **Seed the mistake a future reader would plausibly make.** Breaking the code
  in a way nobody would break it proves the test _executes_; reproducing the
  next reasonable edit proves it _guards_. Adding an Orders v2 row to
  `FAMILY_ISSUES` in `lib/emulator/openapi/index.ts` (giving it the one
  family whose vocabulary this repo has measured) is what filling in that
  table looks like, and it turns fifteen tests red across
  `tests/unit/emulator-money-path.test.ts` and
  `tests/unit/emulator-openapi.test.ts`. Deleting a function is red too, and
  worth almost nothing: the failure it models has no author.
- **Check the seed failed for the reason you aimed at.** A seed meant to prove
  hash-based tree comparison wrote its scratch file from a subdirectory, so it
  created a _new_ file instead of rewriting the pre-seeded one. The run went
  red on an `appeared` line, which the line-only code that PR was replacing
  would have produced just as well. It demonstrated nothing, and looked like
  success. The same discipline applies to the sentence you write about a
  mechanism: measure it, or you will be correcting it for the third time in
  review.
- **Read the failure as evidence about the seed**, not as confirmation that
  something went red. Ask what else could have produced exactly that output;
  if the answer is "several things", it is not yet a proof. The corrected seed
  above prints the same path in both `+` and `-` with different hashes, which
  only an in-place rewrite of a pre-existing file can produce, so the artefact
  tells a good seed from a bad one without anyone's account of what they ran.
  That defense came out of review rather than from the author, and it was
  already sitting in output the author had produced and not read as evidence,
  which is the recoverable version of this mistake. A hang is failure output
  too: a seed that took four minutes instead of going red was read as a
  result rather than as flakiness, and what it exposed was a loop that never
  yielded: every `await` in the cycle resolved synchronously, so the test's
  timer starved and no stack ever formed to point at. So keep the output: a
  run that failed and was piped to `tail` is a run nobody can attribute
  afterwards.
- **Include a control.** "Nothing changed" is indistinguishable from "the path
  was never real". PR #236 proved a sandboxed `git init` no longer touches the
  real checkout by measuring its git config unchanged in mtime and size **and**
  showing the same call genuinely re-initialising a repo it was pointed at.
  `tests/support/git-sandbox.ts` is where that isolation lives.
- **Name the artefact that makes a green run evidence.** "It passed" and "it
  checked" are different claims, and every one of those eleven defects was the
  first sentence being read as the second. A credentialed contract step that
  compared clean is a measurement (`driftEntries` compares the projection
  exactly, so an undeclared difference fails), but a step also passes when the
  emulator chain broke earlier and the comparison was skipped with a
  `console.warn`. So cite one only with the thing that rules that out: a
  printed diff for that step, or the offline runner
  (`tests/unit/contract-emulator.test.ts`) green at the same commit. The rule
  is written at the top of `tests/contract/support/scenarios.ts`.
- **Pin expectations against the file as it exists on the base.** A test
  carrying an assertion about another file's contents should be runnable
  against the base's copy of that file, and run that way whenever `main` has
  moved under your branch. While PR #236 was in review, `main` changed one
  comment line in the hook and rewrote the `test:unit` script whose argv that
  spec pins; aiming its existing override knobs at
  `git show origin/main:.husky/pre-push` cost one command and verified the
  merged shape before the merge existed. File ownership does not catch this
  class, because nothing conflicts.
- **Commit before you seed, and restore the bytes you replaced.**
  `git checkout` and `git restore` cannot tell the patch you applied from the
  work in progress underneath it. Two people lost uncommitted work to exactly
  that in one session, and the second adopted the habit only after paying for
  it. Where the code under test takes a path override, seed a copy under
  `/tmp` and leave the tree alone.

### The npm scripts

Every script the suites and the gate use, in one place:

```bash
npm test                  # full Playwright e2e suite
npm run test:ui           # interactive Playwright UI mode
npm run test:unit         # vitest unit + component projects (status mappings, currency-safe aggregates)
npm run test:unit:populated # the unit suite in a throwaway worktree whose .paypal-emulator/ has data: the case #285 broke
npm run test:e2e:coverage # the e2e suite under coverage — what the coverage gate merges
npm run check:docs        # documentation drift: the Configuration page + .env.example, the known PAYPAL_EMULATOR_* names, module-load env reads, the project tree, links, routes, anchors, placeholders, architecture citations
npm run test:contract     # opt-in: contracts against PayPal's sandbox + emulator drift (needs credentials)
npm run clean             # removes .next, coverage, .coverage, playwright-report, test-results, .tmp-*; never .paypal-emulator
npm run bundle:routes     # First Load JS per route from the build manifests (raw, gzip, page only); defaults to the two journeys routes
```

`npm run bundle:routes` measures whatever `.next/` holds and never builds, so
run `npm run build` first; a stale build gives stale numbers, and a missing
build or route exits non-zero naming the missing file. Pass routes as their
`app/` page paths to measure others, quoting any with brackets so the shell
leaves them alone:
`npm run bundle:routes -- /dashboard/webhooks '/dashboard/payments/[id]'`.
Sizes are in kB of 1024 bytes. Next.js 16 no longer prints First Load JS in
`next build` output, so this is the number to quote before and after a bundle
change.

### Test servers and their data

The e2e suite runs one PayPal Emulator server per environment a spec needs,
each on its own port. Two data directories sit side by side at the repository
root and have different owners: `.paypal-emulator/` is your developer data
(databases, webhook history, cassettes, the offline signing key and your
sandbox credentials), and `.paypal-emulator-e2e/` is disposable test data.
Each of the 12 servers owns one child of `.paypal-emulator-e2e/`
(`.paypal-emulator-e2e/offline/`, `.paypal-emulator-e2e/switch/`,
`.paypal-emulator-e2e/visual/`, …, named in `e2e/support/data-dirs.mjs`) and
wipes it when it boots. The wipe refuses, before deleting anything, every path
that is not one of those children: `.paypal-emulator/` and anything in it, the
repository root, `.paypal-emulator-e2e/` itself, its siblings, a `..` path,
and a symbolic link. So nothing the suite does touches your real
`.paypal-emulator/` data, nor your working tree: each server's catalog file
and catalog lockfile are pointed inside that same throwaway directory, and a
reporter compares `git status --porcelain` from before the run to after and
fails the run if anything moved. `.paypal-emulator-e2e/` can be deleted
whenever no e2e run is going. A machine that ran the suite before #830 also
carries stale test data that no reset touches now, because the wipe refuses
`.paypal-emulator-e2e/` itself: the flat `.paypal-emulator-*` directories at
the root (`.paypal-emulator-switch/`, `.paypal-emulator-visual/`, …), and the
old offline server's data directly in `.paypal-emulator-e2e/`, which is every
entry there that is not one of the 12 children (`offline.db` and its
`-wal`/`-shm` files, `state.json`, `paypal.catalog.generated.ts`,
`paypal.catalog.lock.json`, `cassettes/`). All of it is disposable and stays
gitignored; delete it once no test server is running. Nothing migrates those
databases.

Most specs run against the offline server on port 3999. Four more carry dummy
credentials with every PayPal call routed to a loopback fake
(`e2e/support/fake-paypal.mjs`), the only way a successful sync, a registered
tunnel webhook, cassette recording and a _failed_ first sync can each be
proven. So the suite never reads your credentials and never leaves the
machine. The environment-switch server used to be the exception, and it made
more calls than anyone had counted: two token exchanges per forward switch
(the first-sync attempt, plus the Overview's balance card, whose one-entry
60-second cache the mode flip invalidates) and one more per uncached
`/dashboard` render. It now gets those same 401s from a fake of its own
(#229). `playwright.config.ts` explains each server, and `E2E_PORT` shifts the
whole port window when 3999 is busy.

### What the suites cover

The e2e suite covers the dashboard pages, the stateful emulator lifecycle (create →
approve → capture → refund, including the real 422 error shapes and the
subscription APPROVAL_PENDING → approve → ACTIVE flow), the webhook
receive/replay/retry route, the tunnel host gate, the MCP endpoint (enable
from the toolbar → initialize → tools/list → tools/call), and the surface
audits: axe over every route the app ships, a Pixel 7 project, a WebKit
project, and the frozen-clock visual baselines. Unit tests cover the PayPal
Transaction Search status mapping, the per-currency revenue/refund/fee
aggregates against a real temporary SQLite database, the order/transaction
split (reporting rows carry no intent, reference id + type survive a round
trip), and the MCP JSON-RPC protocol layer and tool-registry contract.

## PayPal sandbox contract suite

`npm run test:contract` is a fourth, **opt-in** layer: it runs the same
contracts against **PayPal's sandbox** and against the local emulator and
diffs the two answers, so the emulator's fidelity is measured against the real
API instead of against our reading of the docs.

|          |                                                                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Lives in | `tests/contract/**/*.contract.ts`                                                                                                               |
| Runner   | Vitest, its own config (`vitest.contract.config.ts`)                                                                                            |
| Runs     | on demand locally, and (once GitHub Actions is enabled for this repository) the manual **PayPal sandbox contract** Action (`workflow_dispatch`) |
| Needs    | a throwaway sandbox app (skips safely without one)                                                                                              |

It is **not** part of `npm test`, `npm run test:unit`, the pre-commit hook or
PR CI, and it never will be: it needs credentials and the network.
`tests/unit/contract-suite-isolation.test.ts` asserts that separation against
the real config files, in both directions.

### The emulator half runs on every PR

The scenarios in `tests/contract/support/scenarios.ts` are plain data, and
`tests/unit/contract-emulator.test.ts` executes every one of them against the
emulator in the ordinary offline unit suite. So the emulator's side of each
contract is a gate on every pull request; the credentialed run adds PayPal's
side and the diff.

### Setup

1. Sign in at [developer.paypal.com/dashboard](https://developer.paypal.com/dashboard)
   and switch to **Sandbox**.
2. Create a **new sandbox business account** and a **new REST app** on it,
   used for nothing else. The suite creates resources; a throwaway app keeps
   that residue away from the account you demo PayPal Emulator with. The app must
   accept a card `payment_source`: the Orders v2 scenario captures and refunds
   an order paid with a card (see "The money path" below), and an app that
   refuses the card stops that scenario at its card step. **Invoicing** is
   needed too: the app's token must carry the
   `https://uri.paypal.com/services/invoicing` scope, or the first step of the
   Invoicing v2 scenario answers `403 NOT_AUTHORIZED` and the run stops there.
3. Put the app's credentials in `.env.contract.local` in the repo root
   (gitignored):

   ```dotenv
   PAYPAL_CONTRACT_CLIENT_ID=<the sandbox app's client id>
   PAYPAL_CONTRACT_CLIENT_SECRET=<the sandbox app's secret>
   ```

4. `npm run test:contract`

Variables already in the environment win over the file, which is how the
GitHub Action runs from `secrets.PAYPAL_CONTRACT_CLIENT_ID` /
`secrets.PAYPAL_CONTRACT_CLIENT_SECRET` with no file at all.

With no credentials, which is the default on a contributor's machine, every
test is reported **skipped**, the run exits **0**, and the setup instructions
above are printed by `tests/contract/global-setup.ts`. The manual Action is
the one place that does not get that grace: see below.

### When a skip must be a failure

A skipped run and a passing one are the same green tick, which is right for a
contributor's machine and wrong for anyone who asked for the sandbox to be
exercised. Set `PAYPAL_CONTRACT_REQUIRED=1` and the run **fails** instead:

- no credentials fails in configuration resolution, naming the variable that
  is missing (`PAYPAL_CONTRACT_CLIENT_ID`, `PAYPAL_CONTRACT_CLIENT_SECRET`, or
  both) and where to put it;
- credentials that PayPal's sandbox will not accept, or a sandbox this machine
  cannot reach, fail in `tests/contract/global-setup.ts`: one token exchange
  runs before any scenario, so the prerequisite is named once instead of
  arriving as twenty step failures.

Only `1` (must run) and `0` (may skip) are accepted; unset means `0`. Any
other value is refused rather than ignored, so a workflow that templates in
`true` cannot arm nothing and look armed. Both sides of the flag are covered
by `tests/unit/contract-config.test.ts`.

`.github/workflows/contract.yml` sets `PAYPAL_CONTRACT_REQUIRED: "1"` on its
run step, because dispatching that workflow by hand is someone asking for the
sandbox to be exercised. A dispatch whose repository secrets are missing or
rotated fails there, naming the variable, rather than skipping every scenario
and reporting green.

### Every run leaves a report

`contract-report.txt` is written in the repo root by every run, green or red
(`tests/contract/support/report.ts`, registered as a reporter in
`vitest.contract.config.ts`). It holds the date, the commit, the executed and
skipped scenario counts per file, the drift results, and the failures. It is
gitignored, and the manual Action uploads it with `if: always()`, because the
evidence that a comparison **passed** is the thing a release wants and the one
thing a failure-only upload never kept.

It is safe to attach to an issue: every line the run contributes has already
been through `tests/contract/support/redact.ts`, and the report scrubs it in
full again on the way to disk, before it is truncated rather than after, so a
secret straddling the 8,000 character cut cannot survive as a fragment. No
credential, no payer email, no payer name, no card number. Sandbox account
identifiers are a different matter: neither gate masks `merchant_id` or
`payer_id`, so a printed body may name the account the run used.

### Cost and safety

- **Sandbox only.** The API base is hard-coded to
  `https://api-m.sandbox.paypal.com`. `PAYPAL_CONTRACT_API_BASE` exists for a
  local proxy and accepts nothing but a sandbox host: anything else throws in
  configuration resolution, **before any request is made**
  (`tests/unit/contract-config.test.ts` proves it with `fetch` stubbed to
  fail). Nothing about that is special to the suite: PayPal Emulator itself refuses to
  boot when live intent is declared (`PAYPAL_ENVIRONMENT=live`, or
  `PAYPAL_EMULATOR_ALLOW_LIVE` set to anything at all), so a shell that could aim the
  suite at live could not have started PayPal Emulator either.
- A sandbox client id and a live one are indistinguishable by inspection:
  both are opaque 80-character strings, so the **host** is the guard.
  Credentials from the live tab of the developer dashboard, sent to the
  sandbox host, earn a 401 and move nothing.
- **Credentials are never printed.** Everything the suite prints goes through
  `tests/contract/support/redact.ts`, which composes PayPal Emulator's two existing
  gates: `lib/redact.ts` (credentials, by key) and `lib/scrub.ts` (secrets and
  payer identity, by shape). `tests/unit/contract-redaction.test.ts` plants
  real-shaped tokens, card numbers, emails and addresses and asserts none of
  them reach the output.
- **Sandbox money only.** Every capture a run makes is paid with a sandbox
  test card and refunded in full in the same run: the card create's capture
  by two steps, a part and then the rest (and again in cleanup if the run
  stopped first), and the captures of two card authorizations, one whole and
  one in two parts, in cleanup. Two more card authorizations are voided.
  Nothing is paid out, and no sandbox call moves real money.
- **Local state is guarded, not trusted.** The runner loads the same policy
  the offline suites do: `tests/setup.ts` plus the anchored guard aliases in
  `vitest.contract.config.ts`. A contract file that reaches the developer's
  real `.paypal-emulator` is refused by name, rather than reading the credential
  profiles `state.json` holds in plaintext (#304). The suite's own
  `tempDataDir("contract", …)` used to be the only thing keeping it away, and
  a convention is not a guard.
  `tests/contract/data-dir-guards.contract.ts` provokes all three guards,
  needs no credentials, and fails when one is present but inert;
  `tests/unit/contract-suite-isolation.test.ts` fails when this runner's
  guard list drifts from `vitest.config.ts`.
- **No schedule.** Manual dispatch only, one run at a time.

### What a run leaves in the sandbox account

Every resource is named `emulator-contract-<runid>-…` and every
`PayPal-Request-Id` carries the same run id.

| Resource          | Cleanup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhook endpoint  | **Deleted** (`DELETE /v1/notifications/webhooks/{id}`). PayPal caps an app at ten, so this one matters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Billing plan      | **Deactivated**, because PayPal has no plan delete.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Subscription      | Cancelled if it ever became ACTIVE; PayPal refuses to cancel an `APPROVAL_PENDING` one, so it stays until PayPal expires it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Catalog product   | **Cannot be removed.** Catalog Products v1 publishes no `DELETE`, so products accumulate (one per run, recognizable by the name prefix). This is the reason for a throwaway account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Orders (10)       | **No cleanup API.** Each run leaves five orders the buyer never approved: four in `CREATED` (one CAPTURE, one AUTHORIZE, one CAPTURE created with a lower-case currency code, and one CAPTURE created with no `Prefer` header) and one CAPTURE naming `payment_source.paypal`, in `PAYER_ACTION_REQUIRED`; Orders v2 publishes no delete, and an unapproved order simply expires on its own. The sixth is the card order: captured, given one tracker that the run cancels, and refunded in full. The last four are card AUTHORIZE orders: two authorizations are captured, one whole and one in two parts, and those captures refunded in cleanup, and the other two are voided. |
| Draft invoice (4) | **Deleted** (`DELETE /v2/invoicing/invoices/{id}`). Each carries the run's name in `detail.note`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Cleanup runs in `afterAll`, newest first, and never throws: anything it could
not undo is printed as a warning instead of masking the failure you are
reading.

### What it deliberately does NOT cover

- **A capture or an authorize after buyer approval.** Sandbox has no headless
  way to approve an order: the approval leg is a browser flow on paypal.com.
  So a successful `POST /v2/checkout/orders/{id}/capture` or `/authorize` is
  out of reach, and the calls to those routes here are **refusals**:
  capturing the unapproved wallet order must answer `422 ORDER_NOT_APPROVED`,
  capturing the card order, which already captured in its create call, must
  answer `422 ORDER_ALREADY_CAPTURED`, and authorizing a card AUTHORIZE order,
  which already authorized in its create call, must answer
  `422 ORDER_ALREADY_AUTHORIZED`. Their success after approval is covered by
  `tests/unit/emulator-money-path.test.ts` and the Playwright suite.
- **Real webhook delivery.** Proving a delivery arrives needs a public URL, so
  the suite contracts endpoint CRUD, the event-type catalog,
  `simulate-event` and `verify-webhook-signature` (a fabricated signature must
  answer `FAILURE`), and registers a deliberately unreachable
  `https://example.com/emulator-contract/<runid>`.

### The money path

Sandbox has no headless buyer approval, but a CAPTURE order that names a card
`payment_source` captures in its create call and answers `201 COMPLETED` with
the capture inside. The Orders v2 scenario follows that capture: it reads the
order and the capture back, refuses a second capture
(`422 ORDER_ALREADY_CAPTURED`), adds a tracker, patches and cancels it,
refuses two refunds on their decimals (JPY `"10.5"` is
`422 DECIMALS_NOT_SUPPORTED`, USD `"10.000"` is `422 DECIMAL_PRECISION`),
refunds a part of the capture and then the rest, reads the refund, and
refuses a second refund (`422 CAPTURE_FULLY_REFUNDED`).

An AUTHORIZE order that names a card authorizes in its create call the same
way, answering `201 COMPLETED` with a `CREATED` authorization inside. The
scenario refuses the `/authorize` PayPal's
[card testing page](https://developer.paypal.com/tools/sandbox/card-testing/#authorize-payment)
tells an integration to send next (`422 ORDER_ALREADY_AUTHORIZED`), reads the
authorization and captures it, then authorizes a second order and voids that
authorization, because a captured one cannot be voided.

The card is `4012888888881881`, a Visa from PayPal's
[sandbox test card list](https://developer.paypal.com/tools/sandbox/card-testing/#test-card-numbers),
expiry `2030-12`, with a US billing address (`CONTRACT_CARD` in
`tests/contract/support/scenarios.ts`). It is the first approved card in
`lib/test-cards.ts`, so the emulator treats it as a plain card: no 3D Secure
case and no rejection trigger.

Checked on **2026-10-01** against the contract app. Three card creates for
#433 and the requests sent by hand for #624 (a capture, a refund, a card
authorize, an authorization capture and a void) used `4111111111111111`, which
PayPal does not list; six runs of the scenario followed, the last four with the
card above. Sandbox captured, refunded, authorized and voided as asked every
time. Checked again on **2026-10-02** for #691 with the card above: the
authorization steps, and by hand a card carrying the `CCREJECT-REFUSED`
trigger, whose authorization sandbox answers `DENIED`.

What that does not settle is why. The API answers the same whether Advanced
Credit and Debit Card is enabled on the app or sandbox accepts a card without
it, and the app's dashboard settings were not read when it was checked. A
contributor's own throwaway app that refuses the card stops the scenario at
"create a CAPTURE order paid with a card"; enabling Advanced Credit and Debit
Card on the app in the developer dashboard is the first thing to try.

### Reading a drift failure

A failure names the surface, the field and both values, and prints both bodies
with ids, timestamps and hrefs normalized:

```text
Emulator drift — Orders v2 → create a CAPTURE order
  status
    sandbox : 201
    emulator: 200
```

Only five projected fields are compared: status, the response's key PATHS
(recursive: `purchase_units[].amount.currency_code`, arrays collapsed to `[]`
and their elements unioned), `error.name`,
the `details[].field`/`issue` set and the `links[].rel`/`method` set, because
those are what an integration branches on. Ids, timestamps, amounts and hrefs
differ by construction and are normalized, not compared.

The two list steps are the exception: sandbox returns every plan and endpoint
the account holds, so those steps narrow the comparison (`compareSubject`) to
the resource the run itself created and compare that at full depth. The
envelope (`plans[]`, `webhooks[]`) is asserted by the step on both surfaces.

Two ways to answer one:

1. **Fix the emulator** so it answers what PayPal answers. That is the point
   of the suite, and "Emulator fidelity is the product" below.
2. **Record it**, when the difference is deliberate: add a `knownDrift` entry
   for the step in `lib/emulator/known-drift.ts` (the step reads it back with
   `knownDriftFor`), or `sandboxOnly` on the step when the emulator serves no
   such call at all. An entry carries the field, its `sandbox` and `emulator`
   lines copied verbatim from the run's output, and the reason. It matches
   only that difference: if either surface's answer on that field changes,
   the run fails and prints the recorded lines beside the new ones, so an
   entry never absorbs a difference nobody has looked at. A `knownDrift` entry
   and a `sandboxOnly` skip are both printed on every run, so a recorded
   difference stays visible instead of disappearing. The entries live under
   `lib/` because the dashboard's sandbox comparison (API Requests, Compare
   with the emulator) classifies a developer's own recordings with them, and
   a second copy would disagree with the suite.

### Accessibility

`e2e/a11y.spec.ts` runs [`@axe-core/playwright`](https://github.com/dequelabs/axe-core-npm)
over every route the app ships. The route list comes from the filesystem, not
from the navigation: `e2e/support/routes.ts` reads it from `staticPageRoutes()`
in `scripts/check-docs.mjs`, the same walk over `app/` the docs check uses, so
a page added under `app/` is audited whether or not anything links to it. Each
route runs as its own test named after the route, so a failure says which page
broke. Routes in `AUDITED_ELSEWHERE` in `e2e/a11y.spec.ts` are skipped by that
loop because the loop cannot open them as shipped (`/approve` needs an order
to exist; the two `paypal-emulator-throw` routes and `paypal-emulator-csp-probe`
404 unless the server sets `PAYPAL_EMULATOR_E2E`), and each entry says where the
route is audited instead, or why it is not.
Dynamic routes (a segment such as `[id]`) are not in the list at all:
dedicated tests in the same spec open them on seeded sample records,
following a row where that is how a user arrives. The spec also audits the
interactive states axe can only see while they are open, each opened and
asserted visible before the audit runs: among them the webhook payload
drawer, keyboard help, the ⌘K palette, the sandbox switcher, and the
confirmation dialogs. Each is audited in a test in `e2e/a11y.spec.ts` titled
for the state it opens, so the spec's test titles are the list of record, not
this paragraph.

**Serious and critical violations fail the build.** Minor and moderate
findings are printed to the run log instead: they are advisory, and a gate
nobody can pass is a gate everybody turns off. A rule that has to be disabled
goes in `DISABLED_RULES` in `e2e/support/axe.ts` **with its one-line reason**,
because an entry without a justification is exactly the unmeasured claim this
suite exists to remove. The one entry today is `document-title`: Next streams
page metadata, so a page can be untitled for a moment after it renders, and
axe samples the title once. The audit helper asserts the same property with
Playwright's auto-waiting `toHaveTitle` instead (#508).

### Visual baselines

`e2e/visual.spec.ts` (project `visual`) screenshots the surfaces that are
supposed to hold still: the landing page, the dashboard overview, the payments
table, the webhook drawer, the docs, the Test Lab, the empty journeys history
and the journey source chooser. Its PayPal Emulator server runs with a **frozen clock**
(`e2e/support/frozen-clock.cjs`), so the seeded dataset renders identical
pixels on every run. Masking a timestamp cannot do that, because a masked
cell still resizes its column and everything to its right moves with it.

Baselines are committed per platform and Playwright picks the file for the
platform the run is on: **macOS** (`*-darwin.png`), because GitHub Actions is
disabled for this repository so the suite runs on the maintainer's machine,
and **Linux** (`*-linux.png`), taken in the Playwright Docker image. The
macOS set is complete; the Linux set currently covers the landing page and the
payments table only, and a shot with no baseline for the running platform
skips with a message pointing here rather than comparing against a stale
file, so regenerate the Linux set below to bring the rest back. Neither set
stands in for the other, and since #379 they differ along exactly one axis.

That axis is the font rasterizer, which is why the guard in
`e2e/visual.spec.ts` keys on `process.platform`: the payments table is
990x1874 on macOS and 990x1778 on Linux. Every visible Date cell wraps onto
three lines in the Linux render, while macOS takes four for the two rows
whose time spills past the column (`04:30 PM` and `08:05 PM`).

The axis that used to be the second one is pinned now, and it is worth knowing
it was ever there. `lib/format.ts` builds its `Intl.DateTimeFormat` instances
with no `timeZone`, so the frozen clock fixes the instant while the timezone
decides the string: the old darwin set was a Europe/London render, its June
rows reading `03:23 PM` where the Linux set read `02:23 PM`, and a maintainer
whose shell was UTC failed the payments table against it on 16183 pixels and a
16 pixel height change with nothing in the output naming a timezone (#379).
The `visual` project therefore pins UTC on **both** sides of the render, and
both halves are needed because the payments table is a client component
(`components/dashboard/payments-client.tsx`) whose dates are formatted twice:

- `timezoneId: "UTC"` in the project's `use`, for the browser. This is the
  half that decides the pixels, because the hydration re-render is what a
  screenshot catches.
- `TZ: "UTC"` in that project's `webServer` env, beside `PAYPAL_EMULATOR_FROZEN_NOW`,
  for the server. Measured with it removed and the browser still on UTC: the
  HTML says `03:23 PM` where the DOM ends up saying `02:23 PM`, and the page
  throws React error #418, a text hydration mismatch that no screenshot can
  show.

Both are asserted rather than only set, for the reason `reducedMotion` already
is: no type can prove what Playwright and Next delivered. The test reads the
browser's `Intl.DateTimeFormat().resolvedOptions().timeZone`, and then checks
the served HTML against the UTC render of the newest instant in
`.paypal-emulator-e2e/visual/offline.db` rather than against the page's own DOM: the DOM
and the HTML are the same bytes before hydration, so comparing them to each
other can pass on a read that is simply early, while the store cannot agree
with both timezones at once. The darwin set was regenerated under the pins,
so on macOS `TZ=UTC`, `TZ=Australia/Sydney` and an unset `TZ` all pass, every
test in the project each time. The count is deliberately not written here: it
has been wrong twice, once per shot added since.

Be exact about what the Linux set is. It is bytes that reproduce in
`mcr.microsoft.com/playwright`. For `landing-visual-linux.png`, five fresh
containers from the recipe below wrote or matched it, one of those with no
`--update-snapshots` at all and the last two under the #379 timezone pins, one
of which had the container clock on `Asia/Tokyo`. That is why the Linux set
needed no regeneration when the macOS one did. It stopped being true for
`payments-table-visual-linux.png` at #493, which gave the empty Actions cell
the words `no actions` in place of a dash and regenerated only the darwin
file, so the recipe below rewrote the Linux one on every run until #1065
committed the rewrite. That file has two measurements of its own, and they
are different claims. A second recipe run on the committed file wrote
nothing, which is a match within Playwright's `threshold` only, because plain
`--update-snapshots` rewrites a shot only when it fails. A separate render of
the committed tree with `--update-snapshots=all`, which rewrites any shot whose
bytes differ, wrote nothing either, and its output matched the file under
`cmp`: that is the reproduction this paragraph means. The rewrite also
carries the one pixel row #549 added to the top of the table: the
`.bg-zinc-900` hairline in `app/globals.css`, which on its own sits under that
`threshold` and so never failed the shot. `payments-table-visual-darwin.png`
missed it the same way: written at #493, two days before #549, its row 1 was
the plain card background, `srgb(24,24,27)`, until #1099 rewrote it on macOS
with `--update-snapshots=all`. Row 1 is now the hairline's `srgb(33,33,35)`, as
in the Linux file, and the 1000 pixels that rewrite changed all sit in rows 1
to 7: the hairline and the rounded corners it follows, each one lighter by at
most 9 per channel. The Linux set is still not a measured match for the
runner this repository would compare it on.
`.github/workflows/ci.yml` runs the e2e job on a bare `ubuntu-latest` and
installs browsers with `npx playwright install --with-deps chromium webkit`, so
the Chromium build is the same one while the font packages and the fontconfig
configuration are the runner image's rather than this image's. Whether the two
agree is unmeasured, and nothing can measure it while Actions is off.

The intended resolution, recorded here and deliberately not built in the slice
that took these files: when #8 turns Actions back on, the e2e job runs in
`container: mcr.microsoft.com/playwright:<the installed version>`, so capture
and comparison are one environment by construction. The alternative, if that
job has to stay on a bare runner, is to regenerate the Linux set in the runner
environment instead. Either way the rule for a disagreement is the same, and it
is the answer to the first red Actions run that no code change explains:
regenerate in the environment that does the comparing, commit the result and
name that environment in the pull request. Never widen the tolerance to absorb
it, because a per-platform baseline is worth exactly what the environment
behind it is.

Regenerate the macOS set locally, on macOS, after a deliberate visual change:

```bash
npx next build && npx playwright test --project=visual --update-snapshots
```

Rewriting tracked PNGs is the one thing a run is allowed to do to the working
tree, so `--update-snapshots` is the one case the clean-tree reporter excuses:
it excludes changes under `*-snapshots/` on such a run, says how many it
excluded, and still fails the run for anything else it touched.

Regenerate the Linux set in the `mcr.microsoft.com/playwright` image whose tag
matches the installed `@playwright/test`, read from
`node_modules/@playwright/test/package.json` rather than from the `^` range in
`package.json`. The command derives it rather than naming a tag, the way
`ci.yml` resolves its browser cache key, and it runs **under `linux/amd64`**:

```bash
PW=$(node -p "require('@playwright/test/package.json').version")
OUT=$(mktemp -d)
git ls-files -z --cached --others --exclude-standard -- ':(exclude,glob)**/.env*' \
  | tar --no-xattrs --null -T - -cf - \
  | docker run -i --rm --platform linux/amd64 --ipc=host \
      -v "$OUT":/out "mcr.microsoft.com/playwright:v$PW" bash -c '
    mkdir /work && tar -C /work -xf - && cd /work &&
    ! find . \( -name ".env*" -o -name ".paypal-emulator*" -o -name "*.key" -o -name node_modules -o \
      \( -name .npmrc ! -path ./.npmrc ! -path ./examples/nextjs-checkout/.npmrc \) \) -print | grep . &&
    ! grep -lE "_auth|_password" .npmrc examples/nextjs-checkout/.npmrc &&
    { command -v lsof >/dev/null ||
      { apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends lsof; }; } &&
    git init -q && git add -A &&
    git -c user.email=b@l -c user.name=baseline commit -qm copied &&
    npm ci --ignore-scripts && npx next build &&
    npx playwright test --project=visual --update-snapshots &&
    cp e2e/visual.spec.ts-snapshots/*-linux.png /out/' \
  && cp "$OUT"/*-linux.png e2e/visual.spec.ts-snapshots/
```

Eight things in that command are load-bearing. The first four are about the
copy: what goes into it, what is proven about it, why those names and not
others, and why the container gets a copy rather than the working tree itself.

- **`git ls-files` chooses the files, not an exclude list.** The tree goes in
  through a pipe: `--cached --others --exclude-standard` is tracked files plus
  untracked ones that are not ignored, so `.gitignore` decides what is source.
  There is no `-v "$PWD"` mount at all, and nothing for a maintainer to keep in
  sync. This replaced a list of `--exclude` patterns that had been wrong twice
  in review, once with a live credential, because the list only ever knew about
  the paths somebody had thought of. Measured on this tree: 767 paths and
  10.9 MB, against 2933 paths and 639 MB for the exclude-list `tar` it
  replaced, and 65899 paths and 4510 MB for the directory as it sits on disk.
  One `**/.env*` pathspec drops the two tracked `.env.example` files, which
  nothing in the capture reads: the glob form matches at every depth, while the
  plain `.env*` form is root-anchored and matches the root file only, so it
  would have left the example app's copy behind. One case this shape does not
  cover: a submodule is a single gitlink path to `git ls-files`
  while `tar` recurses into the directory, so a tree with submodules needs a
  second thought here. There is no `.gitmodules` today.
- **What the gate proves, in its own terms**: that nothing in the copy is named
  `.env*`, `.paypal-emulator*` or `*.key`, that no `.npmrc` is in it other than the two
  tracked ones, that neither of those two carries a credential key, and that
  no directory in it is called `node_modules`. That is the
  `! find ... | grep .` line and the `! grep -lE` line after it, and they run
  inside the chain before the install and exit 1 printing every offender,
  rather than being a check somebody might remember to run. It is narrower
  than "no credential can enter", and the difference is `--others`: every
  untracked file that no ignore rule covers travels, and `git check-ignore`
  answers NOT ignored for `.npmrc`, `service-account.json`, `id_rsa` and
  `*.key` in this tree. `.npmrc` and `*.key` are named in the gate for the
  same reason: a stray `.npmrc` carrying an `_authToken` would be copied AND
  then read by the `npm ci` inside the copy, which is what makes it worth a
  clause rather than a footnote. No `*.key` exists in this tree today. Two
  `.npmrc` files are tracked since #898, `./.npmrc` and
  `./examples/nextjs-checkout/.npmrc`, and each sets only `engine-strict=true`
  (#836). The name test exempts those two exact paths with `! -path` rather
  than dropping the clause, because without the exemption it refused every
  run on a clean `main` (#1040) and without the clause the untracked `.npmrc`
  it exists for would travel. The two exempt files are checked by content
  instead, for `_auth` (which `_authToken` contains) and `_password`, because
  they are exactly where a project-scoped `npm login` or
  `npm config set ... --location=project` writes. The rest of that uncovered
  set is why the **precondition** is that `git status --short` is empty, or
  that you know what is in it.
- **Why those names in particular.** `.gitignore` covers `.env*` (with
  `!.env.example` negated back), `.paypal-emulator/`, `.paypal-emulator-e2e/` and `node_modules`,
  and each of those has already bitten: this tree has a second application
  under `examples/nextjs-checkout` with its own `.env.local` holding a live
  `PAYPAL_CLIENT_SECRET` on any machine that has run the demo, `.paypal-emulator/` is
  where the wizard stores sandbox profiles, and `next build` loads `.env.local`
  at build time, so a `NEXT_PUBLIC_*` value in one maintainer's file would be
  inlined into the bundle that renders everyone's baselines. Seeded and
  measured, because a gate that cannot fire is a comment: removing the pathspec
  makes it print `./.env.example` and `./examples/nextjs-checkout/.env.example`
  and stop the run with the output directory left empty.
- **A throwaway repository is created in the copy.** The clean-tree reporter
  runs `git status` on every run and throws when there is no repository
  (`e2e/support/clean-tree-reporter.ts`), and a linked worktree's `.git` is a
  pointer to a path the container cannot see. `git init` in the copy answers
  that without the real repository being reachable at all.
- **`lsof` is installed in the container when the image lacks it**, because
  this one has none (`ps` is there, `lsof` is not) and the e2e preflight
  refuses to start a run when it cannot ask `lsof` which processes hold the
  suite's ports (`e2e/support/orphan-reaper.ts`, #450). A fresh container has
  nothing on those ports, but the reaper is deliberately not taught to assume
  so: telling a fresh container from one with a server still up would be a
  guess, and a wrong guess turns its refusal into a silent skip (#1040). The
  `command -v lsof` test skips the apt round trip on a future tag that ships
  it. The image runs as root, so apt needs no `sudo`; an image that does not
  run as root fails at this step. The step comes after `tar` has read the copy
  off stdin, so nothing apt or dpkg starts can consume the piped tree, and
  after the gate, so a refused copy stops before the container touches the
  network.
- `--ignore-scripts`, because the `cloudflared` package's own install script
  downloads an unverified binary (`scripts/postinstall.cjs` says why that is
  not wanted) and every server in the suite is pointed at a missing
  `CLOUDFLARED_BIN` regardless. The install inside the container is also what
  gets the `linux-x64-gnu` binaries (`@next/swc`, `lightningcss`, `@libsql`)
  that the host's darwin arm64 `node_modules` cannot provide.
- `--platform linux/amd64`, because GitHub's `ubuntu-*` runners are x86_64 and
  the snapshot file name comes from `process.platform`, which cannot tell
  x86_64 from arm64. A set taken natively on an arm64 Mac lands under the same
  six file names and would be compared against an x86_64 render on the only
  machine that ever compares it. On Apple silicon that container runs through
  either Rosetta or QEMU, depending on Docker Desktop's "Use Rosetta for
  x86_64/amd64 emulation" setting, and a browser behaves differently under the
  two: that setting is the variable to check when a capture is slow or
  Chromium dies. `grep -c rosetta /proc/self/maps` inside the container says
  which is in play (3 on the machine that took these, so Rosetta).
- `mktemp -d` for the output directory, and `&&` between the container and the
  host `cp`. A fixed path such as `/tmp/linux-baselines` survives between runs,
  so a capture that fails after an earlier one succeeded would have the `cp`
  copy STALE PNGs over the committed baselines, silently and with a plausible
  looking diff. A review of this recipe found exactly that directory still
  holding an earlier run's files.

What is deliberately absent is `-e TZ=UTC`. It was there because the image and
GitHub's runners both default to UTC and a baseline should not rest on a
default going unchanged; since #379 the project pins UTC on both sides of the
render itself, so the container's timezone decides nothing. That is measured
rather than reasoned, and a flagless run on a UTC-default image could not
measure it: the capture was repeated with `-e TZ=Asia/Tokyo`, a zone nine
hours from UTC and with no daylight saving to hide behind, and it reproduced
all six committed Linux PNGs byte for byte. A host build under
`TZ=Asia/Tokyo` likewise leaves all six macOS shots matching.

Then review every changed PNG in the diff and say in the PR **why** it
changed. A baseline updated without an explanation is a regression with a
signature on it.

### Devices and engines

`mobile` (Pixel 7: touch input, a 2.625 device pixel ratio, mobile viewport
emulation) and `webkit` (Desktop Safari) run over the read-only surfaces. They
are not a substitute for `e2e/responsive.spec.ts`, which covers narrow widths
in Chromium: the device project exists for what a resized window cannot show,
such as a control that answers a mouse but not a tap, or a client component
that only throws in Safari.

## Coverage

Both suites emit native V8 coverage; a single merged number is gated before a
PR lands. There is no Codecov, and since GitHub Actions is disabled for this
repository the gate is the last step of `.husky/pre-push` (and a command you
can run yourself, below), not a runner step.

```bash
npm run test:unit           # unit coverage  → coverage/unit  (COVERAGE=1 vitest run: raw + lcov + text-summary)
npm run test:e2e:coverage   # e2e coverage   → coverage/e2e   (COVERAGE=1 build + servers + browser)
npm run coverage:merge      # merge both raw → coverage/merged (v8 html + lcov)
npm run coverage:gate -- origin/main  # the floors + 80% patch gate on coverage/merged
```

`test:e2e:coverage` builds with `productionBrowserSourceMaps` on, runs each Next
server under `NODE_V8_COVERAGE`, and (because `next start`'s SIGTERM handler
flushes the dump) relies on Playwright's `gracefulShutdown: SIGTERM`. The report
is generated by `scripts/coverage-e2e.mjs` AFTER the run, once the servers have
been stopped and their dumps written.

Before it generates anything, that script checks that both halves arrived
whole, and exits 1 naming what is missing instead of reporting over what is
left (#1007):

- every PayPal Emulator server in `e2e/support/data-dirs.mjs` left a dump written by
  `next start` itself in `.coverage/e2e-v8/<server>`. The directory is not
  enough: the reset helper, the wait-for-build step and the npx wrapper write
  three dumps into it whatever happens to the server, and a server Playwright
  had to SIGKILL after its 15 second `gracefulShutdown` timeout writes none.
- every page the coverage fixture measured has a record in
  `.coverage/e2e-browser` whose coverage reached monocart's cache, with no
  interim snapshot lost before a navigation and no final snapshot cut short
  by teardown's 10 second deadline (#1074). An attempt with any of those
  problems is a loss only when no later retry of the same test in the same
  project finished, because a retry measured the same test. Playwright
  retries only a test that failed, so a test that passed and then stalled at
  teardown is not retried, and its loss refuses the run.

Every `COVERAGE=1` Playwright run empties those inputs, and monocart's cache
in `coverage/e2e/.cache`, before any server boots
(`e2e/support/coverage-inputs-reset.ts`), so the script only ever reads what
the run it follows wrote. A focused coverage run
(`COVERAGE=1 npx playwright test <spec>`, then
`node scripts/coverage-e2e.mjs`) boots only the servers its specs reach, so
the script refuses it, listing every other server as not started in this run:
only the whole suite measures the population the merge gates. When the check
fires on a full run, copy `.coverage/` and `coverage/e2e/` aside before
running again, because the next run deletes them.

After generating, the script reads `coverage/e2e/lcov.info` and exits 1 when
its line figure is under `e2e.lines` in `coverage-floors.json`, naming the
e2e half, the figure and the floor. The floor and its margin rule are under
"Floors and the ratchet rule" below.

### Writing an e2e spec

Every spec imports `test` and `expect` from the coverage fixture, never from
Playwright directly:

```ts
import { test, expect } from "./support/coverage-fixture";
import type { Page } from "@playwright/test"; // types are fine
```

That `test` wraps the `page` fixture in `page.coverage.start/stopJSCoverage`,
which is the only route by which anything the spec does in the browser reaches
the merged report. A spec importing `test` from `@playwright/test` still passes
and still drives the UI, but every client-side line it exercises reads as
uncovered, so the patch gate fails the author of the component instead.
`tests/unit/e2e-coverage-fixture.test.ts` enforces this.

### Floors and the ratchet rule

`coverage-floors.json` holds the minimum percentages:

- `unit.lines`: the unit suite alone, enforced in `vitest.config.ts`'s `onEnd`
  and therefore by any run with coverage on, which means `npm run test:unit`.
  Lines only, deliberately: this is the pre-commit inner loop, and the merged
  gate below already holds branches over the same code.
- `e2e.lines`: the e2e half alone, before the merge, enforced by
  `scripts/coverage-e2e.mjs` against `coverage/e2e/lcov.info` as the last step
  of `npm run test:e2e:coverage`. Lines only, like `unit.lines`. It exists so
  a drop in what the e2e suite reaches fails under its own name, rather than
  surfacing as a merged scope under its floor with nothing pointing at the
  e2e half (#976, #1007).
- `total`, and one entry per scope (`lib/**`, `app/**`, `components/**`) on
  the merged report, each gating **`lines` and `branches`** (enforced by the
  gate). The three scopes exist because a single average hides a whole layer:
  the client state machines under `components/**` can rot for a while without
  moving `total` by a point.

**Why branches are gated as well** (#309): line coverage reached 93% while
branch coverage sat at 74%, and a line floor cannot tell the difference. The
clearest case in the tree at the time was `lib/tunnel-webhook.ts`, taken from
18.9% to 100% lines by tests that left it at 44.7% branches: they covered every
path and fewer than half the decisions. Branch floors are set by the same
ratchet rule as line floors (below), and are compared against
`branchesPct` in `scripts/coverage-common.mjs`, which counts one outcome per
`BRDA:` record and treats an outcome the run never reached as missed.

**How the two halves' branches are merged** (#976): by source construct, not
by monocart. monocart keeps both halves' copy of a branch unless the offsets
each half mapped back to the source match exactly, and the unit half (Vitest's
transform) and the e2e half (a minified Turbopack build) rarely agree, so the
merged report counted about unit plus e2e branches: 21742 against 12477 and
13391 on one real run, and a branch floor that moved with what the e2e half
happened to hit. `coverage:merge` therefore rebuilds the `BRDA:` records of
`coverage/merged/lcov.info` with `unionBranches` in
`scripts/coverage-common.mjs`. The population comes from each file's own
syntax tree (if/else, ternaries, logical operands, switch cases, default
values), so one tree always has the same count. It is close to monocart's
count but not identical: `branchConstructs` names the two shapes where they
differ. An outcome is taken when either half reported a taken branch inside
it. The skipped body of an `if` is also taken when a taken branch lies inside
the statement after it, if the `if` sits in a statement list and its body
always leaves. Reported locations that fit no outcome are dropped, and the
merge step prints how many of those had a positive count. On that run's data
the union is 14177 outcomes and every scope's branch figure rose (`total`
77.50 to 86.01); `DA:` records are untouched. monocart's own HTML report still
shows its double count.

The branch floors in `coverage-floors.json` were set against monocart's
double-counted population, so the union left them well below what it
measures. They were re-based to the union population in #1011, as decided on
#976, by the ratchet rule below, from the gate run on `a5d20b76`: `total`
87.59% to a floor of 87 (was 75), `lib/**` 89.99% to 89 (was 77), `app/**`
81.30% to 81 (was 69) and `components/**` 85.04% to 84 (was 75). The line
floors were not part of that decision and were left as they were; raising
`app/**` and `components/**` lines by the same rule is #1145.

Functions are **not** gated. They were 89% when #309 measured them, and a third
metric per scope is three more numbers to maintain without a failure named that
it would have caught; branches are where the untested decisions were. Revisit
with a case, not with a preference.

**Floors only ever ratchet up, and only as far as still leaves headroom.** When
a measured figure can support an integer floor above the current one while
leaving at least 0.25 points clear, the PR prints "bump the floor". Raise the
floor to the greatest such integer: the measured figure's integer part when its
fractional part is at least 0.25, and one less otherwise. Never to the figure it
just measured, and a PR may never lower a floor, except `e2e.lines` under its
own rule below.

The rule is the same for `unit.lines`, on the line `npm run test:unit` prints
after its coverage summary: "bump the floor to 95 in coverage-floors.json
(unit.lines)" names the integer to take, worked out the same way. Both
surfaces read their states and their wording from
`scripts/coverage-common.mjs` (`floorState`, `FLOOR_NOTES`), so the table and
the unit line cannot drift into two sentences for one state (#442).

The 0.25 qualification is the gate's own headroom band (see the paragraph
below), and it is there because an integer floor leaves exactly the fractional
part of the measured figure as headroom. Without it the rule tells a developer
to set a floor the very next run names as a defect: on the merged report this
paragraph was written against, all three rows the gate invited a bump on would
have landed inside the band, `app/**` lines 92.05 leaving 0.05, `total`
branches 76.21 leaving 0.21 and `components/**` branches 76.23 leaving 0.23.
A ratchet that the next push is refused for is #427 one step earlier.

The hint stays advisory rather than becoming a failure, decided in #309: every
line margin in this repository is under one point (`app/**` had 0.40), so a
gate that failed on a floor left below measured would charge the next unrelated
PR for headroom it did not create. Every `coverage.exclude`/source-filter
exemption carries a one-line justification (see `scripts/coverage-common.mjs`).

**The e2e floor keeps a 5 point margin instead** (#1007). The 0.25 point
band does not apply to `e2e.lines`, and the merged gate never reads it. The
e2e figure moves for honest reasons: a pull request whose new code only unit
tests reach lowers it with nothing wrong. So the floor sits 5 points under
the measured e2e figure, rounded down to a whole number
(`E2E_MARGIN_POINTS` in `scripts/coverage-e2e.mjs`). Two healthy runs
differed by 0.37 points, and the run that lost an input sat 22.76 points
under them, so 5 points catches that loss and leaves room for ordinary
movement. The floor may be raised when the figure sits more than 5 points
above it, to the greatest integer that still leaves 5 points clear; the e2e
step prints "the floor may be raised to 81" (or whichever integer) when one
exists. It is never lowered without a recorded reason: a pull request that
lowers it states the measured figure and why in its body.

**A floor with no headroom is named, not refused** (#428). A row within 0.25
points of its floor prints "no headroom for the next merge, add tests" rather
than "ok", because a floor equal to the figure that set it does not gate the
branch that raised it: merging adds that branch's own lines to the population,
so the deficit lands on whoever pushes next. That is #427, where `lib/**`
branches passed at 77.00 against a floor of 77 and the same code measured
76.98 once merged, with `.husky/pre-push` then refusing everybody. The note
names the action that is available whoever reads it: adding tests is, and
lowering the floor never is. It is advisory like "bump the floor", so it
cannot change an exit code and can never refuse a floor somebody raised
correctly.

The unit floor names the same state on every run with coverage on, as a line
reading "Unit line coverage 94.10% is 0.10 points above the floor 94%: no
headroom for the next merge, add tests" (#442). It matters more there, not
less: `.husky/pre-commit` runs `npm run test:unit`, so a `unit.lines` floor
with no headroom refuses the next developer's commit, not their push. The line
is advisory too: the refusal below the floor is still the only path that sets
an exit code, and `tests/unit/coverage-floors.test.ts` holds that for every
state. A figure clear of the band prints nothing, so the inner loop stays
quiet until there is something to do.

The unit band is 0.25 points by measurement, not by copying the merged one:
across the 20 merges to `main` before #442 that touched `lib/`, `app/` or
`components/`, `unit.lines` moved by 0.00 at 13 of them, its largest single
move was a 0.15 drop and its deepest run of drops was 0.17, so 0.25 is the
smallest quarter point that outlasts the worst drawdown seen. The two bands are
separate constants (`UNIT_HEADROOM_POINTS` and `MERGED_HEADROOM_POINTS`) so a
later measurement can move one without the other.

The gate's table names the metric per row and says which file it read, because
`coverage:merge` prints monocart's own line percentage in the same step and the
two differ by over a point: monocart counts the lines its v8-to-source mapping
produced, the gate counts `DA:` records from `coverage/merged/lcov.info`. The
gate's numbers are the authoritative ones. monocart's branch percentage is not
printed at all, because the lcov's branches are the union above, not monocart's.

### Patch gate

New lines this branch adds under `lib/`, `app/` or `components/` must be **≥80%
covered** by the merged report. The gate reads `git diff <base>...HEAD`,
intersects the added lines with the lcov `DA:` records, and fails below 80%.
A changed file it cannot measure is skipped and named under its reason: not in
the merged report at all, or in the report with no `DA:` entry on any added line
(common for JSX-only edits). It writes a markdown table to `GITHUB_STEP_SUMMARY`
and upserts one PR comment when it runs on a GitHub runner; locally it prints
the same table to the terminal.

## Documentation checks

`npm run check:docs` (`scripts/check-docs.mjs`) is the documentation drift
gate: no network, no crawler, no deployment, just the working tree. It is the
`checks` job's second command, straight after prettier, and prints every
problem as `file:line: message`:

| Check          | What it enforces                                                                                                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`          | Every `process.env.<NAME>` read under `lib/`, `app/`, `scripts/`, `e2e/` or a root config has a row in the Configuration table of `app/docs/configuration/page.mdx` (served at `/docs/configuration`), and every row is still read. A variable named in a comment is prose about it, not a read                                 |
| `env-known`    | Every `PAYPAL_EMULATOR_*` name read on that same surface is listed in `lib/env-names.mjs`, the list the boot checks the environment against to warn about an unknown variable, and every name listed there is still read                                                                                                        |
| `env-lazy`     | No module under `lib/`, `app/` or `components/` captures an environment answer as it loads: neither a module-scope `process.env` read nor a module-scope call to a module that answers from one. `ALLOWLIST.envAtLoad` holds the exceptions with the reason each value cannot change within the process                         |
| `env-example`  | Every row in that table is offered in `.env.example` (commented out counts), and every variable `.env.example` offers has a row                                                                                                                                                                                                 |
| `tree`         | Every path a fenced project tree draws exists, and is a file or a directory as drawn                                                                                                                                                                                                                                            |
| `counts`       | Every number a doc states about the tree (the project tree's "N Server Action modules", above) is the number the tree holds; the entries live in `COUNTED_CLAIMS`                                                                                                                                                               |
| `links`        | Relative Markdown/MDX links point at files that exist                                                                                                                                                                                                                                                                           |
| `routes`       | Absolute `/…` links in docs, page routes merely named in prose (`/docs…`, `/dashboard…`, `/setup`), and literal `href` values in `app/`, `components/` and `lib/` all resolve to a real App Router page, route handler or metadata route (this is what covers the landing page's feature cards, wherever their inventory lives) |
| `placeholders` | `OWNER/REPO`, `<your-repo-url>` and `<repo-url>` are gone from the publishing surface                                                                                                                                                                                                                                           |
| `anchors`      | Every `#heading-anchor` referenced in the repo exists in the file (or MDX page) it points at                                                                                                                                                                                                                                    |
| `architecture` | Every source range an architecture diagram cites (any `**/*.architecture.json` in the repository) is inside a file that exists, and still contains the match string its sibling `*.citations.json` names for it. See [Architecture diagram citations](#architecture-diagram-citations)                                          |

So: add an environment variable, document it in the same PR. Rename a
heading, and every link to it is found for you. `http://localhost:2999/…`
examples are checked as PayPal Emulator's own routes; other ports (like the reader's
`http://localhost:3000/api/webhooks/paypal` handler) and all external URLs are
left alone on purpose.

The tree rule reads INSIDE a fence, which no other check does: a project
tree is a claim about the repository, not an example to copy. It is the
inverse of `docs-references.test.ts` below: that test reads the paths a doc
writes in backticks, and a tree is the one place paths are written without
them, which is exactly how the README's structure drifted far enough to need
regenerating (#181). A fence counts as a tree when it opens with a bare root
row (`paypal-emulator/`), which is what keeps the state machines under `/docs` (drawn
with the same box characters) out of it; a tree rooted anywhere else needs
an `ALLOWLIST.tree` entry naming that root, and says so when it fails.

A counted claim is the other half of the same lesson: this PR replaced a
stale list of four action names with a count of the Server Action modules in
`app/actions/`, and a count goes stale exactly as a list does. So the rule
is: enforce the number here, or write the sentence without one. Both are
honest; a number nothing checks is not.

The counter has to measure what the sentence claims, too. "Server Action
modules" counts the files opening with `"use server"`, not the files in the
directory (`app/actions/result.ts` is the shared result helper under
`server-only`), and the docs-page count reads page files, so a metadata
route added under `/docs` cannot inflate it. A checked number that quietly
counts something else is worse than an unchecked one: it looks defended.
(The examples in this section are deliberately written without digits: a
claim is a claim wherever it is written, and these are illustrations.)

In Markdown, a placeholder wrapped in inline code (like `OWNER/REPO` in the
table above) is a term being discussed and is ignored; the same text inside a
fenced block is a command a reader would paste, and fails.

Exceptions live in the `ALLOWLIST` object at the top of the script and each
one carries a `why`: platform-provided variables (`GITHUB_*`, `NODE_ENV`) are
not PayPal Emulator settings, and the `<your-repo-url>` fallback the landing page
renders is product copy. Adding an entry is a normal review conversation;
silently skipping a file is not. When an exception stops matching anything,
the script says so as a `! stale allowlist` warning, so delete the entry.

### Architecture diagram citations

`docs/architecture/paypal-emulator-runtime.architecture.json` is the source of
the runtime diagram, `docs/architecture/paypal-emulator-runtime-architecture.html`,
which the archify diagram skill renders (`<archify>` below is wherever that
skill is installed). Each component can cite up to
three `sources`: a repo-relative `path`, a `line` and optional `end_line`, and
a `label`. A line range goes stale silently when the file around it grows,
so every citation also names a string the range must contain, and
`check:docs` fails when the range no longer contains it, printing the line
the string has moved to.

The match strings live in the sibling
`docs/architecture/paypal-emulator-runtime.citations.json`, keyed by component
id and then by
source label, not in the spec itself: archify's schema rejects any field it
does not define on a source, so a `match` field there would stop the diagram
rendering.

To add or move a citation:

1. Add the source to the component in the `.architecture.json` file. Give it
   a label that is unique within that component.
2. Add the text the range must contain to the `.citations.json` file under
   the same component id and label. Pick the line that makes the label true
   (the function signature, the constant, the heading), not one that happens
   to sit nearby.
3. Set `meta.repository.revision` to a commit on `main` where every cited
   range holds that text, because the diagram's links are permalinks to that
   commit. When a citation points at code your pull request adds, no commit
   on `main` has it yet: commit the code first, set the revision to that
   branch commit, and regenerate in a later commit. GitHub keeps a pull
   request's commits after a squash merge, so the links keep resolving.
   Point the revision back at `main` the next time the diagram changes.
4. Regenerate the HTML and run the check:

```bash
node <archify>/bin/archify.mjs deliver architecture \
  docs/architecture/paypal-emulator-runtime.architecture.json \
  docs/architecture/paypal-emulator-runtime-architecture.html \
  --quality showcase --repo-root .
npm run check:docs
```

A match string with no citation, a citation with no match string, a
citation with no `line` (a whole-file citation can never drift), a range
that ends past the end of its file and a path that is not a file all fail
the check too. Any `*.architecture.json` in the repository is checked, not
only the one under `docs/architecture/`.

The spec's labels are copy: they become the diagram's frame labels,
tooltips and accessible names. `tests/unit/docs-references.test.ts` fails on
an em dash or an en dash anywhere in a `*.architecture.json`, so write a
colon or a full stop and regenerate.

### The claims a path cannot express

`check:docs` sees anything addressable: a link, a route, an anchor, an env
var. What it cannot see is a claim written as prose about a **module** or a
**binding**: a `lib/emulator/handlers.ts` that has been split, a
`g s → Sandbox` row for a page now called Test Lab, a palette verb that was
deleted. `tests/unit/docs-references.test.ts` covers those, off the same doc
surface:

- every file path a doc writes in backticks resolves in `git ls-files`, with
  extension-less module specifiers and `@/` aliases resolved as TypeScript
  resolves them, a pattern by the directory it is rooted in;
- every `g`-chord in `/docs/keyboard` resolves to the page it names, and
  every page in `navItems` has a row (both directions, so a new page cannot
  ship with a secret shortcut);
- every global and in-table key the tables name is in `GLOBAL_SHORTCUTS` or
  `ROW_SHORTCUTS`;
- every Server Action the palette can invoke is described in
  `/docs/command-palette`; the table is keyed by `CommandActionName`, so
  adding or removing a verb without touching the page is a type error;
- no doc, issue templates included, uses an em dash or an en dash outside
  code, and no architecture spec uses one at all;
- no doc gives an `rm` command that deletes the whole data directory, its
  contents or its `state.json` (`.paypal-emulator/`, `.paypal-emulator/*`, `$PAYPAL_EMULATOR_DATA_DIR`
  or `${PAYPAL_EMULATOR_DATA_DIR:-.paypal-emulator}`), because that file holds every stored
  sandbox credential (#902). Name **Reset all data** in Settings, or one
  environment's database files, instead.

It runs in `npm run test:unit`, needs no server, and reads the docs as text
on purpose: the point is to catch the copy, not the code.

## Guidelines

- **Emulator fidelity is the product.** If real PayPal returns
  `422 ORDER_NOT_APPROVED`, the emulator must too. Never add happy-path
  shortcuts that production would refuse, and add an e2e test for every
  lifecycle rule you touch (`e2e/emulator-api.spec.ts`).
- **One name per thing.** The server at `/api/mock` is the **emulator**, the
  seeded rows are **sample data**, and the mode is **offline**: in UI copy,
  in the docs, and in identifiers.

  "Mock" stays wherever renaming it would change bytes that leave this
  process: a URL, a header, a stored value, or an id that lands in somebody
  else's logs or fixtures. **That test is the rule, not the list below**:
  the list has been found incomplete twice, so check with
  `git grep -niP mock` rather than trusting it. Contracts as of #186: the
  `/api/mock` route path; `PAYPAL_EMULATOR_MOCK_URL`; the `dataSource` value `"mock"`
  in `.paypal-emulator/state.json` (it cannot live in a database, because it decides which
  database to open, see `lib/state-store.ts`); the `mock_load` sync kind
  (`sync_runs.kind`); PayPal's own `PayPal-Mock-Response` header; the
  `x-paypal-emulator-mock: 1` forward marker a handler branches on; the `mock-`
  prefixed `debug_id` the emulator mints (`lib/emulator/wire.ts`), which is
  how a developer tells our error from PayPal's in a log; the `MOCK-RCV-`,
  `MOCK-REQ-` and `WH-MOCK-` id prefixes (`lib/sample-ids.ts`,
  `lib/webhook-store.ts`) plus the `MOCK-…` resource ids the emulator
  fabricates, all of which end up in fixtures; the `MOCKPAYER123` PayerID an
  app receives on approve; and the `fire_mock_webhook` MCP tool name.

  `paypal-emulator-mock` is the one that looks like a contract and is not. The token
  handler accepts any non-empty id/secret pair
  (`lib/emulator/handlers/oauth.ts`), so nothing enforces the name; it is a
  suggested value in the Connect wizard's snippet, `README.md` and
  `app/docs/page.mdx`. Renaming it breaks nobody; renaming it in one of those
  three and not the others confuses everybody.

  No gate step rejects the wrong word. `tests/unit/docs-references.test.ts`
  catches a doc quoting a label no surface renders, which is drift, not
  vocabulary, so a new "mock data" label is caught in review or not at all
  (#186).

- **Honest UI.** Errors surface; sample data is always visibly labeled
  (violet = offline everywhere); a control that makes a real sandbox call
  names its target before you press it.
- **Security posture.** Anything reachable through the tunnel is
  internet-facing: keep the `proxy.ts` allowlist to exactly one route, and
  keep the webhook route fail-closed. Server-side modules that touch
  credentials import `server-only`.
- **Tests double as docs.** New features need e2e coverage, and it must never
  need real credentials or a PayPal account: every credentialed server is
  pointed at a loopback fake (`e2e/support/fake-paypal.mjs`), and every server
  has its own throwaway data directory, a child of `.paypal-emulator-e2e/` named in
  `e2e/support/data-dirs.mjs`. Nothing in the suite leaves the machine. The
  `switch` server was the last exception, and it now gets the 401 it used to
  get from `api-m.sandbox.paypal.com` from a fake of its own, started in
  `BAD_CREDENTIALS` mode (#229). A server you add needs the override too, and
  its own entry in `e2e/support/data-dirs.mjs`: `playwright.config.ts` derives
  the server's data dir, catalog file and catalog lockfile from it, the reset
  helper (`e2e/support/reset-data-dir.mjs`) refuses to wipe any directory not
  listed there, and a spec that reads the server's files imports the path
  from the same module rather than typing it. Never put test data under
  `.paypal-emulator/`: that is the developer's own data, and the reset helper refuses
  it by name.
  `tests/unit/e2e-server-isolation.test.ts` refuses a server whose
  paths leave its child, and the run fails if `git status` moved while the
  suite ran. A new
  component or browser hook needs a `tests/component/` test as well, and
  anything that verifies or refuses needs the refusal tested. See
  [Tests](#tests).
- Match the existing code style; the linter and prettier settle formatting
  arguments.

## Tech stack

- [Next.js](https://nextjs.org): App Router, Server Components, Server Actions
- [React 19](https://react.dev)
- [TypeScript 5](https://typescriptlang.org): strict mode
- [Tailwind CSS v4](https://tailwindcss.com)
- [@libsql/client](https://github.com/tursodatabase/libsql-client-ts): local SQLite via LibSQL
- [@next/mdx](https://github.com/vercel/next.js/tree/canary/packages/next-mdx) + [remark-gfm](https://github.com/remarkjs/remark-gfm): every page under `/docs` is MDX, tables and all
- [@xyflow/react](https://reactflow.dev): the landing page's flow diagram
- [Geist](https://vercel.com/font): the typeface, self-hosted from the `geist` package rather than fetched at runtime
- [cloudflared](https://github.com/JacobLinCool/node-cloudflared): tunnel binary, opt-in download via `npm run tunnel:install`

No external database. No auth service. No hosted service behind PayPal Emulator. Credentials live in PayPal Emulator's own data directory, are read server-side only, and are sent nowhere except PayPal's own API.

## Releases

PayPal Emulator is released from the default branch; there are no LTS branches, and
only the latest release receives fixes (see
[SECURITY.md](./SECURITY.md#supported-versions)). Maintainers cut releases by
tagging `main` once the whole pre-push gate (the eleven steps under
[Before you open a PR](#before-you-open-a-pr)) is green on the commit being
tagged.

## Code of Conduct

Participation in this project is covered by the
[Code of Conduct](./CODE_OF_CONDUCT.md).

## Reporting bugs / requesting features

Use the issue templates. For anything security-sensitive, see
[SECURITY.md](./SECURITY.md) instead of opening a public issue.
