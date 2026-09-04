# Contributing to PayPal Studio

Thanks for wanting to help! Studio is a local developer dashboard + PayPal
API emulator; the bar for changes is that they keep the zero-setup offline
promise intact and never make the emulator lie about how real PayPal behaves.

## Getting started

Studio needs **Node.js 24 (the Active LTS line) and npm 11** — the exact
version CI runs is in `.nvmrc`, so `nvm use` (or `fnm use`) gives you the same
runtime and the same bundled npm as every check below. `engines` requires
`node >=24`: Node 20 went end-of-life in March 2026 and 22 is in maintenance.

```bash
git clone https://github.com/eddiejaoude/paypal-dev-studio.git studio && cd studio
nvm use                  # or: fnm use — installs/selects the version in .nvmrc
npm install              # must not change package-lock.json
npm run tunnel:install   # optional — only needed to work on the tunnel feature
npm run dev          # http://localhost:2999 — works with no credentials
```

No PayPal account is needed for most development: offline mode seeds a full
sample dataset and serves the emulator at `/api/mock`.

## Before you open a PR

Run the same checks CI runs:

```bash
npm run format:check      # prettier
npm run check:docs        # documentation drift (links, env table, placeholders)
npm run lint              # eslint
npm run typecheck         # tsc --noEmit
npm run test:unit         # Vitest: unit + component projects, WITH V8 coverage (coverage/unit)
npm run build             # next build
npm test                  # Playwright e2e suite (offline, port 3999, throwaway DB)
```

The pre-commit hook runs `format:check`, `lint`, `typecheck` and `test:unit`
automatically (the unit suite is a couple of seconds).

## Indexed reads (`noUncheckedIndexedAccess`)

`tsconfig.json` runs `strict` plus `noUncheckedIndexedAccess`, so `array[i]`,
`record[key]` and a destructured element are typed `T | undefined`. That is
the truth — the index may be past the end — and it is the flag that finds the
reads which really can miss.

Fix such an error by making the read honest, never by hiding it:

- a fallback that is the value the caller already meant: `?? 0`, `?? ""`,
  `?? []`, or `charAt(i)` for a character;
- a check on the VALUE instead of on the length: read the element first, then
  `if (!first) return …` — that is the same test the `length === 0` was;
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

Three layers, three homes:

| Layer         | Lives in                        | Runner                                      | Use it for                                                                               |
| ------------- | ------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **unit**      | `tests/unit/**/*.test.ts`       | Vitest project `unit` (node)                | pure logic, stores, policies, scripts — anything that needs no DOM                       |
| **component** | `tests/component/**/*.test.tsx` | Vitest project `component` (jsdom)          | one React component or hook, driven with `@testing-library/react` + `user-event`         |
| **e2e**       | `e2e/**/*.spec.ts`              | Playwright, one project per server / device | a route, a server action, a whole flow — the real Next server against a throwaway SQLite |

```bash
npx vitest run --project unit                 # just the node project
npx vitest run --project component            # just the jsdom project
npx vitest run tests/component/toast.test.tsx # one file
```

A component test belongs in `tests/component/` when the thing under test is a
**component or a browser hook** — a click, a keypress, focus, a listener, a
timer that flips a label. It does not replace the e2e spec for the page that
uses it: the component project proves the widget's own contract, the e2e suite
proves the page wired it up. The primitives everything fans in through
(`ui/pagination`, `ui/copy-button`, `ui/toast`, `ui/route-modal`,
`lib/use-outside-click`) are covered there because a regression in one of them
is a regression on six pages at once.

`tests/component/setup.ts` unmounts every tree between tests and supplies the
one API jsdom lacks and the components need (`matchMedia`). Add to it only what
jsdom genuinely does not implement — a shared fixture is a shared assumption.

### Mocking policy

**A test may not mock the module it is nominally protecting**, and every
mocked module owes a direct test of its own.

`tests/unit/poller.test.ts` mocking `@/lib/forward` is legitimate — it is
testing poller orchestration, and the forward call is a boundary it stands in
for. What made that a problem was that `forward.ts` then had no test at all, so
the mock was the only thing anyone had ever asserted about it. If you mock
`X` in order to test `Y`, either `X` already has its own test or your PR adds
one.

Third-party boundaries are fair game (`next/navigation` in a component test is
the seam under test — closing a modal IS `router.back()`), but the component
itself is never mocked.

### Negative tests for every gate

Anything that verifies, refuses or allows needs a test from **both** sides. A
signature check that only ever sees a valid signature proves the door opens,
never that it stays shut. So for each gate — `lib/emulator/signature.ts`,
`lib/request-origin.ts`, `proxy.ts`, `lib/webhook-policy.ts` — there is a
tampered body, a wrong key, a replayed transmission id and a missing header.
New gate, same rule: the refusal is the test that matters.

### Accessibility

`e2e/a11y.spec.ts` runs [`@axe-core/playwright`](https://github.com/dequelabs/axe-core-npm)
over every route the app ships — the dashboard rail's routes and the docs nav's
pages are read from the navigation itself, so a new page is audited the moment
it is linked — plus the landing page, the setup wizard, the buyer approval
interstitial, and the dialogs (payload drawer, keyboard help, ⌘K palette),
which axe can only see while they are open.

**Serious and critical violations fail the build.** Minor and moderate
findings are printed to the run log instead: they are advisory, and a gate
nobody can pass is a gate everybody turns off. A rule that has to be disabled
goes in `DISABLED_RULES` in `e2e/support/axe.ts` **with its one-line reason** —
the list is empty today, and an entry without a justification is exactly the
unmeasured claim this suite exists to remove.

### Visual baselines

`e2e/visual.spec.ts` (project `visual`) screenshots the landing page, the
dashboard overview, the payments table, the webhook drawer, the docs and the
Test Lab. Its Studio server runs with a **frozen clock**
(`e2e/support/frozen-clock.cjs`), so the seeded dataset renders identical
pixels on every run — masking a timestamp cannot do that, because a masked
cell still resizes its column and everything to its right moves with it.

The committed baselines are **macOS** PNGs (`*-darwin.png`): GitHub Actions is
disabled for this repository, so the suite runs on the maintainer's machine,
and a screenshot compared across platforms is a comparison of font
rasterisers. Regenerate them locally, on macOS, after a deliberate visual
change:

```bash
npx next build && npx playwright test --project=visual --update-snapshots
```

If CI ever comes back on Linux, take the baselines there instead (the
`mcr.microsoft.com/playwright` image matching `@playwright/test`'s version)
and commit `*-linux.png` alongside — Playwright picks the file for the platform
it runs on.

Then review every changed PNG in the diff and say in the PR **why** it
changed. A baseline updated without an explanation is a regression with a
signature on it.

### Devices and engines

`mobile` (Pixel 7 — touch input, a 2.625 device pixel ratio, mobile viewport
emulation) and `webkit` (Desktop Safari) run over the read-only surfaces. They
are not a substitute for `e2e/responsive.spec.ts`, which covers narrow widths
in Chromium: the device project exists for what a resized window cannot show —
a control that answers a mouse but not a tap, or a client component that only
throws in Safari.

## Coverage

Both suites emit native V8 coverage; a single merged number is gated before a
PR lands — there is no Codecov, and since GitHub Actions is disabled for this
repository the gate is a command you run (below), not a runner step.

```bash
npm run test:unit           # unit coverage  → coverage/unit  (raw + lcov + text-summary)
npm run test:e2e:coverage   # e2e coverage   → coverage/e2e   (COVERAGE=1 build + servers + browser)
npm run coverage:merge      # merge both raw → coverage/merged (v8 html + lcov)
npm run coverage:gate       # enforce the floors + 80% patch gate on coverage/merged
```

`test:e2e:coverage` builds with `productionBrowserSourceMaps` on, runs each Next
server under `NODE_V8_COVERAGE`, and — because `next start`'s SIGTERM handler
flushes the dump — relies on Playwright's `gracefulShutdown: SIGTERM`. The report
is generated by `scripts/coverage-e2e.mjs` AFTER the run, once the servers have
been stopped and their dumps written.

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
uncovered — so the patch gate fails the author of the component instead.
`tests/unit/e2e-coverage-fixture.test.ts` enforces this.

### Floors and the ratchet rule

`coverage-floors.json` holds the minimum line percentages:

- `unit.lines` — the unit suite alone (enforced by `npm run test:unit`).
- `total.lines` and `lib/**.lines` — the merged report (enforced by the gate).

**Floors only ever ratchet up.** A PR that improves coverage past `floor + 1`
prints "bump the floor" and should raise the number; a PR may never lower a
floor. Every `coverage.exclude`/source-filter exemption carries a one-line
justification (see `scripts/coverage-common.mjs`).

### Patch gate

New lines this branch adds under `lib/`, `app/` or `components/` must be **≥80%
covered** by the merged report. The gate reads `git diff <base>...HEAD`,
intersects the added lines with the lcov `DA:` records, and fails below 80%
(files with no coverage record are skipped and named). It writes a markdown
table to `GITHUB_STEP_SUMMARY` and upserts one PR comment when it runs on a
GitHub runner; locally it prints the same table to the terminal.

## Documentation checks

`npm run check:docs` (`scripts/check-docs.mjs`) is the documentation drift
gate — no network, no crawler, no deployment, just the working tree. It is the
`checks` job's third command, beside prettier and eslint, and prints every
problem as `file:line: message`:

| Check          | What it enforces                                                                                                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env`          | Every `process.env.<NAME>` read under `lib/`, `app/`, `scripts/` and `proxy.ts` has a row in the README Configuration table — and every row is still read                                                                                                                                                                       |
| `links`        | Relative Markdown/MDX links point at files that exist                                                                                                                                                                                                                                                                           |
| `routes`       | Absolute `/…` links in docs, page routes merely named in prose (`/docs…`, `/dashboard…`, `/setup`), and literal `href` values in `app/`, `components/` and `lib/` all resolve to a real App Router page, route handler or metadata route (this is what covers the landing page's feature cards, wherever their inventory lives) |
| `placeholders` | `OWNER/REPO`, `<your-repo-url>` and `<repo-url>` are gone from the publishing surface                                                                                                                                                                                                                                           |
| `anchors`      | Every `#heading-anchor` referenced in the repo exists in the file (or MDX page) it points at                                                                                                                                                                                                                                    |

So: add an environment variable, document it in the same PR. Rename a
heading, and every link to it is found for you. `http://localhost:2999/…`
examples are checked as Studio's own routes; other ports (like the reader's
`http://localhost:3000/api/webhooks/paypal` handler) and all external URLs are
left alone on purpose.

In Markdown, a placeholder wrapped in inline code — like `OWNER/REPO` in the
table above — is a term being discussed and is ignored; the same text inside a
fenced block is a command a reader would paste, and fails.

Exceptions live in the `ALLOWLIST` object at the top of the script and each
one carries a `why`: platform-provided variables (`GITHUB_*`, `NODE_ENV`) are
not Studio settings, and the `<your-repo-url>` fallback the landing page
renders is product copy. Adding an entry is a normal review conversation;
silently skipping a file is not. When an exception stops matching anything,
the script says so as a `! stale allowlist` warning — delete the entry.

### The claims a path cannot express

`check:docs` sees anything addressable — a link, a route, an anchor, an env
var. What it cannot see is a claim written as prose about a **module** or a
**binding**: a `lib/emulator/handlers.ts` that has been split, a
`g s → Sandbox` row for a page now called Test Lab, a palette verb that was
deleted. `tests/unit/docs-references.test.ts` covers those, off the same doc
surface:

- every file path a doc writes in backticks resolves in `git ls-files` —
  extension-less module specifiers and `@/` aliases resolved as TypeScript
  resolves them, a pattern by the directory it is rooted in;
- every `g`-chord in `/docs/keyboard` resolves to the page it names, and
  every page in `navItems` has a row (both directions, so a new page cannot
  ship with a secret shortcut);
- every global and in-table key the tables name is in `GLOBAL_SHORTCUTS` or
  `ROW_SHORTCUTS`;
- every Server Action the palette can invoke is described in
  `/docs/command-palette` — the table is keyed by `CommandActionName`, so
  adding or removing a verb without touching the page is a type error.

It runs in `npm run test:unit`, needs no server, and reads the docs as text
on purpose: the point is to catch the copy, not the code.

## Guidelines

- **Emulator fidelity is the product.** If real PayPal returns
  `422 ORDER_NOT_APPROVED`, the emulator must too. Never add happy-path
  shortcuts that production would refuse — and add an e2e test for every
  lifecycle rule you touch (`e2e/emulator-api.spec.ts`).
- **Honest UI.** Errors surface; sample data is always visibly labeled
  (violet = offline/mock everywhere); "live" is styled as the dangerous mode.
- **Security posture.** Anything reachable through the tunnel is
  internet-facing: keep the `proxy.ts` allowlist to exactly one route, and
  keep the webhook route fail-closed. Server-side modules that touch
  credentials import `server-only`.
- **Tests double as docs.** New features need e2e coverage; the suite runs
  fully offline against `.studio-e2e/` and must never require credentials,
  network, or a PayPal account. A new component or browser hook needs a
  `tests/component/` test as well, and anything that verifies or refuses
  needs the refusal tested — see [Tests](#tests).
- Match the existing code style — the linter and prettier settle formatting
  arguments.

## Releases

Studio is released from the default branch; there are no LTS branches, and
only the latest release receives fixes (see
[SECURITY.md](./SECURITY.md#supported-versions)). Maintainers cut releases by
tagging `main` once the gates above (format, lint, typecheck, check:docs, unit,
build, e2e) are green on the commit being tagged.

## Code of Conduct

Participation in this project is covered by the
[Code of Conduct](./CODE_OF_CONDUCT.md).

## Reporting bugs / requesting features

Use the issue templates. For anything security-sensitive, see
[SECURITY.md](./SECURITY.md) instead of opening a public issue.
