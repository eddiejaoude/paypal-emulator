#!/usr/bin/env node
/**
 * check-docs — the documentation drift gate.
 *
 *   npm run check:docs
 *
 * Fourteen deterministic, repository-local checks. No network, no crawler, no
 * deployment: everything is answered from the files in the working tree, so it
 * runs in CI and in a pre-push loop identically.
 *
 *   env          Every `process.env.<NAME>` read under lib/, app/, scripts/,
 *                e2e/ or a root config has a row in the Configuration table
 *                of app/docs/configuration/page.mdx (/docs/configuration).
 *   env-known    Every `PAYPAL_EMULATOR_*` name read on that same surface is
 *                in lib/env-names.mjs, the list the boot checks the
 *                environment against, and every name there is read.
 *   env-lazy     No module under lib/, app/ or components/ captures an
 *                environment answer as it loads — neither a `process.env`
 *                read nor a call to a module that answers from one — unless
 *                ALLOWLIST.envAtLoad says why it cannot change within the
 *                process (#285, #286).
 *   env-example  Every variable in that table is offered in .env.example,
 *                and every variable .env.example offers has a row.
 *   links        Internal Markdown/MDX links resolve — relative files exist,
 *                app routes exist, and `http://localhost:2999/...` examples
 *                and links to the hosted docs site (DOCS_SITE_URL in
 *                lib/docs-site.mjs) point at a real route. A hosted link must
 *                name a page the site publishes, with the trailing slash its
 *                static export serves (#1451).
 *   routes       Literal `/...` hrefs in app/, components/ and lib/, and page
 *                routes named in Markdown prose, resolve to a real App Router
 *                page, route handler or metadata route (this is what covers
 *                the landing page's feature cards).
 *   placeholders The template placeholders `OWNER/REPO`, `<your-repo-url>`
 *                and `<repo-url>` are gone from the publishing surface.
 *   anchors      Every `#heading-anchor` referenced in the repo exists in the
 *                file (or MDX page) it points at.
 *   tree         Every path a fenced project tree claims exists, and is a
 *                file or a directory as the tree draws it.
 *   counts       Every number a doc states about the tree ("23 Server Action
 *                modules") is the number the tree actually holds.
 *   architecture Every source range an architecture diagram cites (any
 *                `*.architecture.json` in the tree, not only under `docs/`)
 *                is inside an existing file and still contains the string
 *                its sibling `*.citations.json` names for it (#540).
 *   toc          README.md and CONTRIBUTING.md each open with a `## Contents`
 *                list that links every `##` section below it, in order, and
 *                nothing else (#871).
 *   line-length  No line of README.md or CONTRIBUTING.md is longer than
 *                1000 characters (#871).
 *   metadata     Every app/docs page exports a `metadata` title and
 *                description: the docs are a public website, where those are
 *                what a search result shows (#1434).
 *
 * Failures print as `file:line: message` so the fix is one jump away.
 *
 * Exceptions live in ALLOWLIST below, one reason per entry — nothing is
 * skipped silently. An allowlist entry that no longer matches anything is
 * reported as a stale-exception warning (not a failure, so removing the last
 * placeholder in a file never breaks an unrelated PR) and should be deleted.
 *
 * Deliberately NOT checked: external URLs other than the hosted docs site (a
 * link checker that needs the network is a flaky test), and `localhost`
 * ports other than PayPal Emulator's own 2999 —
 * `http://localhost:3000/api/webhooks/paypal` is the reader's app, not a
 * route of ours.
 *
 * This file is also a LIBRARY, on purpose and in two directions. `checkDocs`
 * is what tests/unit/check-docs.test.ts drives, and `staticPageRoutes` is
 * what e2e/a11y.spec.ts audits (through e2e/support/routes.ts): the walk over
 * app/ that answers "is this a route?" is the same question "which routes are
 * there?" asks, and a second copy of it in the e2e suite is how the audit
 * came to be missing a page in the first place. Both exports are contracts —
 * changing their shape means changing those callers, not only this script.
 */
import {
  join,
  resolve,
  dirname,
  relative,
  extname,
  basename,
  sep,
} from "node:path";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { headingSlug } from "../lib/heading-slug.mjs";
import {
  DOCS_SITE_URL,
  docsSiteFromUrl,
  isPublishedPath,
} from "../lib/docs-site.mjs";

// ─── Configuration ──────────────────────────────────────────────────────────

/** Directories never worth walking: build output, deps, local PayPal Emulator data. */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "out",
  ".husky",
  "coverage",
  ".coverage",
  "playwright-report",
  "test-results",
  "blob-report",
  "public",
]);

/**
 * Where `process.env` reads are audited against the Configuration table. `e2e/` is
 * in there because the harness has knobs of its own (the port window, the
 * frozen clock) and they rot the same way; the repo root — proxy.ts included
 * — is audited as a whole rather than by file name, so a new config reading
 * a new variable cannot arrive undocumented (see rootCodeFiles).
 */
const ENV_ROOTS = ["lib", "app", "scripts", "e2e"];

/** How the env failures name the audited surface. */
const ENV_SURFACE = "lib/, app/, scripts/, e2e/ or a root config";

/**
 * The page whose Configuration table the env checks read (#1275). It used to
 * be a section of README.md, which made the README the longest file a new
 * reader opened; the table is a reference, so it lives with the reference
 * pages under /docs and is served at /docs/configuration.
 */
const CONFIG_PAGE = "app/docs/configuration/page.mdx";

/**
 * The files a contributor or a new user opens first (check: toc and
 * line-length, #871). Each opens with a contents list of its `##` sections,
 * and none carries a line too long to read in a diff or an editor.
 */
const OUTLINED_FILES = ["README.md", "CONTRIBUTING.md"];

/** The heading the contents list sits under in each of OUTLINED_FILES. */
const CONTENTS_HEADING = "Contents";

/** The longest line OUTLINED_FILES may carry, in characters (check: line-length). */
const LINE_LIMIT = 1000;

/**
 * Where an environment answer captured at module load is a bug (check:
 * env-lazy): the modules that load inside PayPal Emulator's long-lived process. ESM
 * hoists imports above every statement, so a constant initialized as one of
 * these loads is answered before any caller — a test, a route, a second
 * profile — can say what it should have been (#285, #286).
 *
 * `instrumentation.ts` and `proxy.ts` are named individually because they
 * are the two root modules the server itself loads and keeps. The other root
 * files are configs (next, vitest, playwright), and scripts/ and e2e/ are one
 * shot: a CLI invocation, one build, one test run. A value read as any of
 * those loads cannot outlive the answer it was read for, which is the whole
 * hazard, so auditing them would collect reasons that all say the same thing
 * and bury the ones that matter.
 */
const ENV_LAZY_ROOTS = [
  "lib",
  "app",
  "components",
  "instrumentation.ts",
  "proxy.ts",
];

/**
 * Numbers the docs state about the tree, and how to count them for real.
 *
 * A count rots exactly like the file list it replaced — a module count is
 * true until someone adds the next module — so a number the docs keep is a
 * number the tree has to answer. Either enforce it here or write prose that
 * does not carry it. And each count must measure what the sentence claims:
 * "Server Action modules" is the files carrying the directive, not every
 * file in the directory.
 */
const COUNTED_CLAIMS = [
  {
    pattern: /(\d+) Server Action modules/,
    what: "Server Action modules in app/actions",
    count: ({ root }) =>
      filesUnder(root, ["app/actions"]).filter(
        (f) => CODE_EXT.has(extname(f)) && isServerActionModule(f),
      ).length,
  },
  {
    pattern: /an index plus (\d+) pages/,
    what: "pages under app/docs beside the index",
    // The route table already knows them, so this counts what the `routes`
    // check resolves rather than walking app/docs a second way — narrowed to
    // page files, because a metadata route (an `icon.tsx`, say) answers a URL
    // there too and is not a page anybody reads.
    count: ({ routes }) =>
      routes.filter(
        (r) => r.path.startsWith("/docs/") && PAGE_FILE.test(basename(r.file)),
      ).length,
  },
];

/**
 * Where literal route hrefs are audited (check: routes). `lib/` is included
 * because link inventories live there, not only in the components that render
 * them.
 */
const HREF_ROOTS = ["app", "components", "lib"];

/** Files whose placeholders mean "this fork was never stamped" (check: placeholders). */
const PUBLISH_SURFACE = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "package.json",
  ".github/ISSUE_TEMPLATE",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "app/page.tsx",
  "app/docs",
];

const PLACEHOLDERS = ["OWNER/REPO", "<your-repo-url>", "<repo-url>"];

/**
 * Architecture diagram sources (check: architecture). Each
 * `<name>.architecture.json` is an archify spec whose `components[].sources[]`
 * cite line ranges in the repository; the sibling `<name>.citations.json`
 * holds, per component id and source label, a string that range must
 * contain. A sidecar rather than a `match` field on the source itself because
 * archify's schema closes every source object (`additionalProperties: false`
 * in its architecture.schema.json), so a field it does not define stops the
 * diagram rendering at all (#540).
 */
const ARCHITECTURE_SPEC = /\.architecture\.json$/;
const CITATIONS_SUFFIX = ".citations.json";

/**
 * The hosted docs site without its trailing slash (#1451). Its pages are this
 * tree's own app/docs routes, exported as static files, so a link there is
 * checked against app/ like a localhost one, without the network. Any base
 * path a fork's address carries is part of it, so what follows is the route.
 */
const DOCS_SITE_ORIGIN = docsSiteFromUrl(DOCS_SITE_URL).url.slice(0, -1);

/**
 * PayPal Emulator's own origins — a path here is one of our routes: the dev
 * servers, and the hosted docs site.
 */
const SELF_ORIGINS = [
  "http://localhost:2999",
  "http://127.0.0.1:2999",
  "http://localhost:3999",
  DOCS_SITE_ORIGIN,
];

/**
 * A route named in prose rather than linked. Restricted to the page trees, so
 * a filesystem path (`node_modules/next/dist/docs/…`) or an API base URL a
 * client appends to (`/api/mock`) is never read as a page reference.
 */
const BARE_ROUTE = /(?<![\w./-])(\/(?:docs|dashboard|setup)(?:\/[\w~-]+)*)/g;

const ALLOWLIST = {
  /**
   * Environment variables that must NOT be in the Configuration page's
   * table: they are provided by a platform, not set by a PayPal Emulator user.
   */
  env: {
    NODE_ENV:
      "Set by Next.js/Node, not by the user (lib/db.ts, lib/e2e-only.ts, proxy.ts).",
    NEXT_RUNTIME:
      "Set by Next.js per bundle, not by the user (instrumentation.ts skips the Edge instances, which have no process to exit).",
    NO_COLOR:
      "Cross-tool convention honored by scripts/catalog.mjs output, not a PayPal Emulator setting.",
    GITHUB_STEP_SUMMARY: "GitHub Actions runner variable (coverage gate).",
    GITHUB_ACTIONS:
      "GitHub Actions runner variable (audit gate: switches warnings to ::warning:: annotations).",
    GITHUB_BASE_REF: "GitHub Actions runner variable (coverage patch gate).",
    GITHUB_EVENT_NAME: "GitHub Actions runner variable (coverage gate).",
    GITHUB_EVENT_PATH: "GitHub Actions runner variable (coverage gate).",
    COVERAGE_PR_IS_FORK:
      "Set by CI for fork PRs, where the gate cannot comment; not a PayPal Emulator setting.",
    CI: "Set by the runner; playwright.config.ts reads it for retries and reporters, and lib/startup-wiring.ts to keep the startup wiring block out of CI logs.",
    VITEST_WORKER_ID:
      "Set by vitest inside a test worker; vitest.config.mts reads it so the notice for a run with no coverage (and so no unit floor) is armed in the main process only.",
    COVERAGE:
      "Set by the coverage npm scripts, never by a user; next.config.ts, vitest.config.mts and the e2e fixture branch on it.",
    FAKE_PAYPAL_PORT:
      "Passed to the loopback PayPal stand-in by playwright.config.ts; derived from E2E_PORT.",
    FAKE_PAYPAL_MODE:
      "Passed to the loopback PayPal stand-in by playwright.config.ts, so the env-switch server's instance refuses from its first request; not a PayPal Emulator setting.",
    SINK_PORT:
      "Passed to the forward sink by playwright.config.ts; derived from E2E_PORT.",
    PAYPAL_EMULATOR_FROZEN_NOW:
      "Set by playwright.config.ts for the visual server's frozen clock.",
    PAYPAL_EMULATOR_E2E_VISUAL_PLATFORM:
      "Test seam in e2e/visual.spec.ts so the baseline-platform guard can be exercised on a Mac; nothing in the app reads it.",
    INIT_CWD:
      "Set by npm itself to the shell's directory; scripts/workflows-run.mjs reads it to resolve the paths a developer typed. Nobody configures it.",
  },

  /**
   * Environment answers a module under lib/, app/ or components/ is allowed
   * to capture as it loads, keyed `<file>:<what>`. This is the audit list
   * item 1 of #286 asked for, kept where the check that produces it can call
   * a stale entry out.
   *
   * An entry earns its place by naming a value that CANNOT change within the
   * process: a build/runtime mode the framework fixes before application
   * modules load, not an operator setting. Anything an operator or a test
   * sets belongs inside the function that needs it.
   */
  envAtLoad: {
    "lib/db.ts:NODE_ENV":
      "Decides whether the development hot-reload client cache is retained. Next fixes the build/runtime mode before application modules load, so there is no later answer to miss; the data-directory paths beside it are resolved per call.",
  },

  /**
   * Variables that are deliberately in the Configuration table but NOT in
   * .env.example, or the other way round — because .env.example is what you
   * copy to .env.local, and not every documented variable is read from
   * there.
   */
  envExample: {
    PAYPAL_ENVIRONMENT:
      "Only read by the live-intent boot refusal (lib/env-flags.ts). Offering it in .env.example would advertise a variable whose only remaining value refuses to start. PayPal Emulator takes NO credentials from the environment, which is why PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET have no row in the Configuration table and no exception here.",
    PAYPAL_EMULATOR_URL:
      "Read by the `npm run catalog:*` CLI, which does not load .env.local.",
    CLOUDFLARED_AUTO_INSTALL:
      "Read by `npm install`, before any .env file is in play.",
    CLOUDFLARED_VERSION:
      "Read by `npm run tunnel:install`, from the shell, not from .env.local.",
    CLOUDFLARED_SHA256:
      "Read by `npm run tunnel:install`, from the shell, not from .env.local.",
    E2E_PORT:
      "Exported for a test run; playwright.config.ts reads the shell, not .env.local.",
    PORT: "Written by Next.js once it is listening, from `-p` (lib/env.ts getPayPalEmulatorPort, #1037). Next's CLI reads the port before any .env file loads, and a PORT=4001 in .env.local beside `next dev -p 4000` left process.env.PORT at 4000, so offering it there would advertise a line that does nothing. .env.example says how to change the port instead.",
    PW_PR_EVIDENCE:
      "Exported only for focused Playwright evidence capture; e2e specs read the shell, not .env.local.",
    PW_PR_EVIDENCE_PHASE:
      "Exported only beside PW_PR_EVIDENCE for focused Playwright evidence capture; e2e specs read the shell, not .env.local.",
    PAYPAL_CONTRACT_CLIENT_ID:
      "The contract suite's own credentials, documented in CONTRIBUTING and read from .env.contract.local.",
    PAYPAL_CONTRACT_CLIENT_SECRET:
      "The contract suite's own credentials, documented in CONTRIBUTING and read from .env.contract.local.",
    PAYPAL_CONTRACT_REQUIRED:
      "The contract suite's own gate, documented in CONTRIBUTING and read from .env.contract.local or a CI env block. Nothing a PayPal Emulator user sets, so it has no Configuration row.",
  },

  /**
   * Fenced trees that are NOT rooted at the clone — a drawing of the data
   * directory, say, whose rows would resolve against nothing. Keyed by the
   * root row the tree opens with. Empty today: every tree in the docs draws
   * the repository.
   */
  tree: [],

  /** Intentional placeholder text, kept because it is the product's own copy. */
  placeholders: [
    {
      file: "app/page.tsx",
      text: "<your-repo-url>",
      why: "Rendered fallback in the clone snippet until `npm run set-repo-url` stamps package.json.",
    },
    {
      file: "app/docs/page.mdx",
      text: "<your-repo-url>",
      why: "Generic clone instruction for readers of a fork whose URL PayPal Emulator cannot know.",
    },
  ],

  /**
   * Relative link targets that legitimately do not exist in the tree (a file
   * the reader creates, say). Empty today — every link resolves.
   */
  links: [],
};

// ─── Small helpers ──────────────────────────────────────────────────────────

function walk(root, out = []) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".paypal-emulator")) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(root, entry.name), out);
    } else {
      out.push(join(root, entry.name));
    }
  }
  return out;
}

/** The parsed value, or the Error that says why the text is not JSON. */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The 1-based line of the last of `needles`, each searched for after the one
 * before it, or 1 when one is missing. How a JSON value is pointed at by
 * `file:line` when JSON.parse keeps no positions: `["\"components\"",
 * "\"forwarder\"", "\"sources\"", "\"Forward request\""]` walks down to
 * that citation's label.
 */
function lineOf(text, needles) {
  let at = 0;
  for (const needle of needles) {
    const found = text.indexOf(needle, at);
    if (found === -1) return 1;
    at = found;
  }
  return text.slice(0, at).split("\n").length;
}

/** Every file under a root, which may itself be a file (like proxy.ts). */
function filesUnder(root, roots) {
  const out = [];
  for (const entry of roots) {
    const abs = join(root, entry);
    if (!existsSync(abs)) continue;
    if (statSync(abs).isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return out;
}

/**
 * Whether a module opens with the `"use server"` directive, which is what
 * makes it a Server Action module rather than a helper living beside them:
 * app/actions/result.ts is `server-only` and exports the shared result type,
 * and counting it as an action would make the docs' number mean something
 * other than what it says.
 *
 * Only the module-level position counts: comments and blank lines are
 * skipped, wherever on the line they sit, and a directive found after the
 * first real statement is inside a function, which is a different thing
 * entirely. Comments are stripped rather than merely skipped because a
 * miscount here would misdirect — the failure names a number, and the next
 * author would write it down.
 */
function isServerActionModule(abs) {
  let inBlockComment = false;
  for (const raw of readFileSync(abs, "utf8").split("\n")) {
    let line = raw;
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      inBlockComment = false;
      line = line.slice(end + 2);
    }
    // A block comment that closes on this line says nothing; one that opens
    // and does not close swallows the rest of it.
    line = line.replace(/\/\*[\s\S]*?\*\//g, " ");
    const opens = line.indexOf("/*");
    if (opens !== -1) {
      inBlockComment = true;
      line = line.slice(0, opens);
    }
    line = line.replace(/\/\/.*$/, "").trim();
    if (line === "") continue;
    return /^["']use server["'];?$/.test(line);
  }
  return false;
}

const CODE_EXT = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".mjs",
  ".cjs",
  ".js",
  ".jsx",
]);
const DOC_EXT = new Set([".md", ".mdx"]);

/**
 * Code files directly in the repo root — the configs that carry the harness's
 * own knobs. Audited as a directory listing rather than as a list of names,
 * so adding a config does not quietly add an unaudited surface.
 */
function rootCodeFiles(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && CODE_EXT.has(extname(entry.name)))
    .map((entry) => join(root, entry.name));
}

/** The source kinds the env-lazy walk can parse. */
const TS_EXT = new Set([".ts", ".tsx"]);

const FUNCTION_LIKE = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.Constructor,
]);

/** The `process.env` of a `process.env.X` or `process.env["X"]`. */
function isProcessEnv(node) {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "process" &&
    node.name.text === "env"
  );
}

/** The variable a `process.env` access names, or the access itself. */
function envVarName(node) {
  const parent = node.parent;
  if (
    parent &&
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === node
  )
    return parent.name.text;
  if (
    parent &&
    ts.isElementAccessExpression(parent) &&
    parent.expression === node &&
    parent.argumentExpression &&
    ts.isStringLiteralLike(parent.argumentExpression)
  )
    return parent.argumentExpression.text;
  return "process.env";
}

/**
 * A function called where it is written: `(() => …)()`. Its body runs at
 * module load like any other statement, so the walk must not treat it as the
 * lazy boundary a named function is — "wrap it in an arrow" is the shape a
 * frozen answer hides in most easily.
 */
function isImmediatelyInvoked(node) {
  let outer = node;
  while (outer.parent && ts.isParenthesizedExpression(outer.parent))
    outer = outer.parent;
  return Boolean(
    outer.parent &&
    ts.isCallExpression(outer.parent) &&
    outer.parent.expression === outer,
  );
}

/** The file an import specifier names, or null when it names a package. */
function importedFile(spec, fromAbs, root, known) {
  let base = null;
  if (spec.startsWith("@/")) base = join(root, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(fromAbs), spec);
  if (base === null) return null;
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ])
    if (known.has(candidate)) return candidate;
  return null;
}

/**
 * Every environment answer a module in `ENV_LAZY_ROOTS` captures at module
 * load: a direct `process.env` read outside any function, and a call to an
 * accessor exported by a module that answers from the environment.
 *
 * The second half is the "one step removed" case #285 was, and the reason
 * this is an AST walk rather than a grep: `lib/state-store.ts` froze the
 * developer's real data directory in `PRESERVED_PREFIX`, a module constant
 * derived from `basename(STATE_FILE)`, with no `process.env` anywhere near
 * the line. What made it a landmine was the CALL at module load, so that is
 * what is caught, and the accessor set is derived rather than listed: any
 * module in the surface that reads the environment anywhere exports answers
 * that depend on when they were asked for.
 *
 * Scoped to the modules that load inside PayPal Emulator's long-lived process.
 * scripts/, e2e/ and the root configs are deliberately out: each is one shot
 * (a CLI invocation, a Playwright or Vitest run, one build), so a value read
 * as they load cannot outlive the answer it was read for.
 */
function envUsesAtModuleLoad(root) {
  const sources = new Map();
  for (const abs of filesUnder(root, ENV_LAZY_ROOTS)) {
    if (!TS_EXT.has(extname(abs))) continue;
    sources.set(
      abs,
      ts.createSourceFile(
        abs,
        readFileSync(abs, "utf8"),
        ts.ScriptTarget.Latest,
        true,
        extname(abs) === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      ),
    );
  }

  /**
   * Local name -> the environment-answering module it was imported from, for
   * the modules currently known to answer from the environment.
   */
  const accessorsIn = (abs, source, answersFromEnv) => {
    const accessors = new Map();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const from = importedFile(
        statement.moduleSpecifier.text,
        abs,
        root,
        sources,
      );
      if (from === null || from === abs || !answersFromEnv.has(from)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements)
        if (!element.isTypeOnly && !statement.importClause?.isTypeOnly)
          accessors.set(element.name.text, relative(root, from));
    }
    return accessors;
  };

  /** Whether `source` calls any of `names` anywhere, lazily or not. */
  const callsAny = (source, names) => {
    let found = false;
    const look = (node) => {
      if (found) return;
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        names.has(node.expression.text)
      ) {
        found = true;
        return;
      }
      ts.forEachChild(node, look);
    };
    ts.forEachChild(source, look);
    return found;
  };

  const answersFromEnv = new Set();
  for (const [abs, source] of sources) {
    let found = false;
    const look = (node) => {
      if (found) return;
      if (isProcessEnv(node)) found = true;
      else ts.forEachChild(node, look);
    };
    look(source);
    if (found) answersFromEnv.add(abs);
  }

  // Then to a FIXPOINT, because the property is transitive and the audit was
  // one hop deep: a module answers from the environment if it calls something
  // that does, however many modules along that chain never spell
  // `process.env` themselves. The case that proved it (found in review of
  // #305): lib/sample-events.ts builds SAMPLE_RECEIVED_EVENTS at load through
  // buildCapture() in lib/emulator/wire.ts, which composes its links from
  // getMockPublicUrl() in lib/env.ts, which reads PAYPAL_EMULATOR_MOCK_URL. wire.ts
  // never mentions process.env, so the chain was invisible and fourteen
  // frozen answers were reported as none.
  for (let grew = true; grew;) {
    grew = false;
    for (const [abs, source] of sources) {
      if (answersFromEnv.has(abs)) continue;
      const accessors = accessorsIn(abs, source, answersFromEnv);
      if (accessors.size === 0) continue;
      if (!callsAny(source, new Set(accessors.keys()))) continue;
      answersFromEnv.add(abs);
      grew = true;
    }
  }

  const findings = [];
  for (const [abs, source] of sources) {
    const accessors = accessorsIn(abs, source, answersFromEnv);

    const at = (node) => ({
      file: abs,
      line:
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    });

    const visit = (node, lazy) => {
      if (!lazy && isProcessEnv(node)) {
        findings.push({ ...at(node), what: envVarName(node), kind: "read" });
      } else if (
        !lazy &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        accessors.has(node.expression.text)
      ) {
        findings.push({
          ...at(node),
          what: `${node.expression.text}()`,
          kind: "call",
          from: accessors.get(node.expression.text),
        });
      }
      // Only a real function defers its body. A field initializer runs when
      // the class is instantiated and a static one when the class is
      // defined, so neither is a lazy boundary.
      const deeper =
        lazy || (FUNCTION_LIKE.has(node.kind) && !isImmediatelyInvoked(node));
      ts.forEachChild(node, (child) => visit(child, deeper));
    };
    ts.forEachChild(source, (child) => visit(child, false));
  }
  return findings;
}

/** Lines with fenced code blocks blanked out, so examples are never parsed. */
export function linesOutsideFences(source) {
  let fence = null;
  return source.split("\n").map((line) => {
    const marker = line.match(/^\s*(```+|~~~+)/);
    if (marker) {
      const ticks = marker[1];
      if (fence === null) {
        fence = ticks[0];
        return "";
      }
      if (ticks[0] === fence) fence = null;
      return "";
    }
    return fence === null ? line : "";
  });
}

/**
 * The fenced blocks of a Markdown source, each as `{ line, text }` rows that
 * keep the file's own line numbers — the inverse of linesOutsideFences, which
 * blanks exactly these. `check: tree` is the one check that reads INSIDE a
 * fence, because a project tree is a claim about the repository rather than
 * an example to copy.
 */
function fencedBlocks(source) {
  const blocks = [];
  let fence = null;
  let current = null;
  source.split("\n").forEach((line, i) => {
    const marker = line.match(/^\s*(```+|~~~+)/);
    if (marker) {
      if (fence === null) {
        fence = marker[1][0];
        current = [];
        blocks.push(current);
      } else if (marker[1][0] === fence) {
        fence = null;
        current = null;
      }
      return;
    }
    if (current) current.push({ line: i + 1, text: line });
  });
  return blocks;
}

/**
 * One row of a `tree(1)`-style listing: the indentation (one level per
 * `│   ` or four spaces), the connector, and the name — which may end in `/`
 * and be followed by a `#` comment.
 */
const TREE_ROW = /^((?:[│ ] {3})*)(?:├──|└──) +([^\s#]+)/;

/** The bare root of one (`paypal-emulator/`): it names the clone, not a path inside it. */
const TREE_ROOT = /^[\w.@-]+\/$/;

/**
 * The root a fenced block is drawn from (`paypal-emulator/`), or null when the block
 * is not a tree at all.
 *
 * A tree is recognised by that root row and nothing else. Being strict here
 * is what keeps the state diagrams in /docs out of it — `└──cancel──▶
 * CANCELLED` is a transition, not a path — instead of leaving them out by
 * the accident of a missing space after the connector.
 */
function treeRootOf(block) {
  const first = block.find(({ text }) => text.trim() !== "");
  if (!first) return null;
  const root = first.text.trim();
  return TREE_ROOT.test(root) ? root : null;
}

/**
 * Every path the tree claims, as `{ line, path, isDir }`. Depth comes from
 * the indentation, so each name is joined onto the ancestors drawn above it.
 * The root row itself is not a path: it names whatever the reader called
 * their clone.
 */
function treePaths(block) {
  const paths = [];
  const stack = [];
  for (const { line, text } of block) {
    const row = text.match(TREE_ROW);
    if (!row) continue;
    const depth = row[1].length / 4;
    stack.length = depth;
    stack[depth] = row[2].replace(/\/$/, "");
    paths.push({
      line,
      path: stack.join("/"),
      isDir: row[2].endsWith("/"),
    });
  }
  return paths;
}

/**
 * The text a placeholder must not appear in. In prose, `` `OWNER/REPO` `` is
 * a term being discussed (this file's own documentation, for one), so inline
 * code is dropped; inside a fenced block it is a command a reader would
 * actually run, so fences are kept verbatim. Non-Markdown files are values
 * all the way down and are scanned as they are.
 */
function placeholderScanLines(source, isDoc) {
  const raw = source.split("\n");
  if (!isDoc) return raw;
  const prose = linesOutsideFences(source);
  return raw.map((line, i) =>
    prose[i] === "" ? line : line.replace(/`[^`]*`/g, ""),
  );
}

/** `./SECURITY.md#supported-versions` -> ["./SECURITY.md", "supported-versions"]. */
function splitAnchor(target) {
  const hash = target.indexOf("#");
  if (hash === -1) return [target, ""];
  return [target.slice(0, hash), decodeURIComponent(target.slice(hash + 1))];
}

/** Anchors a Markdown/MDX file offers: heading slugs plus explicit ids. */
export function anchorsOf(absFile) {
  const source = readFileSync(absFile, "utf8");
  const anchors = new Set();
  for (const line of linesOutsideFences(source)) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) anchors.add(headingSlug(heading[1]));
    for (const m of line.matchAll(/\bid=["']([^"']+)["']/g)) anchors.add(m[1]);
    for (const m of line.matchAll(/<a\s+name=["']([^"']+)["']/g))
      anchors.add(m[1]);
  }
  return anchors;
}

// ─── App Router route table ─────────────────────────────────────────────────

const PAGE_FILE = /^(page|route)\.(tsx?|mdx|jsx?|mjs)$/;

/**
 * Metadata file conventions are specialized Route Handlers, so they answer a
 * URL of their own: `app/icon.tsx` serves `/icon`, `app/sitemap.ts` serves
 * `/sitemap.xml`
 * (node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/01-metadata).
 */
const METADATA_ROUTES = new Map([
  ["icon", "icon"],
  ["apple-icon", "apple-icon"],
  ["opengraph-image", "opengraph-image"],
  ["twitter-image", "twitter-image"],
  ["sitemap", "sitemap.xml"],
  ["robots", "robots.txt"],
  ["manifest", "manifest.webmanifest"],
]);

/**
 * Every routable path in app/, as a matcher plus the source file that answers
 * it (so an anchor on `/docs/webhooks` can be checked against its MDX).
 *
 * Route groups `(name)` and parallel slots `@slot` do not appear in the URL;
 * intercepting routes `(...)x` are alternate renders of a route that already
 * exists elsewhere, so they add nothing to the table.
 */
function routeTable(root) {
  const routes = [];
  const appDir = join(root, "app");
  if (!existsSync(appDir)) return routes;

  const visit = (dir, segments) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const name = entry.name;
        if (SKIP_DIRS.has(name) || name.startsWith("_")) continue;
        if (/^\(\.{3}/.test(name)) continue; // intercepting route
        const hidden = /^\(.*\)$/.test(name) || name.startsWith("@");
        visit(join(dir, name), hidden ? segments : [...segments, name]);
      } else if (PAGE_FILE.test(entry.name)) {
        routes.push({
          path: "/" + segments.join("/"),
          pattern: toPattern(segments),
          file: join(dir, entry.name),
        });
      } else {
        const base = entry.name.replace(/\.(tsx?|jsx?|mjs)$/, "");
        const url = base === entry.name ? undefined : METADATA_ROUTES.get(base);
        if (!url) continue;
        routes.push({
          path: "/" + [...segments, url].join("/"),
          pattern: toPattern([...segments, url]),
          file: join(dir, entry.name),
        });
      }
    }
  };
  visit(appDir, []);
  return routes;
}

/**
 * Every STATIC page route in app/ — no dynamic segments, no route handlers,
 * no metadata routes.
 *
 * Exported because the accessibility audit needs the same list this file
 * audits links against. e2e/a11y.spec.ts used to derive its routes from the
 * rendered `nav a`, which silently missed every page no nav links to:
 * /dashboard/settings hangs off the sidebar footer, so the suite reported an
 * axe pass over "every route" having never once loaded the page these tabs
 * are on. One walker, so a page added under app/ is audited without an edit
 * to the spec.
 *
 * Dynamic routes are left out on purpose: `/dashboard/payments/[id]` has no
 * URL until a spec picks a record, and a11y.spec.ts reaches those the way a
 * user does, by following a row.
 */
export function staticPageRoutes(root = process.cwd()) {
  return routeTable(root)
    .filter((r) => /^page\./.test(basename(r.file)) && !r.path.includes("["))
    .map((r) => r.path)
    .sort();
}

function toPattern(segments) {
  const body = segments
    .map((s) => {
      if (/^\[\[\.{3}.+\]\]$/.test(s)) return "(?:/.+)?";
      if (/^\[\.{3}.+\]$/.test(s)) return "/.+";
      if (/^\[.+\]$/.test(s)) return "/[^/]+";
      return "/" + s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${body || "/"}/?$`);
}

// ─── The checks ─────────────────────────────────────────────────────────────

export function checkDocs({ root = process.cwd() } = {}) {
  const problems = [];
  const warnings = [];
  const used = {
    env: new Set(),
    envAtLoad: new Set(),
    envExample: new Set(),
    tree: new Set(),
    placeholders: new Set(),
    links: new Set(),
  };
  const rel = (abs) => relative(root, abs) || abs;
  const fail = (check, abs, line, message) =>
    problems.push({ check, file: rel(abs), line, message });

  const files = walk(root);
  const docFiles = files.filter((f) => DOC_EXT.has(extname(f)));
  const routes = routeTable(root);
  const anchorCache = new Map();
  const anchorsFor = (abs) => {
    if (!anchorCache.has(abs)) anchorCache.set(abs, anchorsOf(abs));
    return anchorCache.get(abs);
  };

  // ── env: process.env reads vs. the Configuration table ───────────────────
  const configPath = join(root, CONFIG_PAGE);
  const documented = documentedEnvVars(configPath);
  const reads = new Map(); // NAME -> { file, line }
  for (const abs of [...filesUnder(root, ENV_ROOTS), ...rootCodeFiles(root)]) {
    if (!CODE_EXT.has(extname(abs))) continue;
    readFileSync(abs, "utf8")
      .split("\n")
      .forEach((line, i) => {
        // A comment naming `process.env.X` is prose about a variable, not a
        // read of it: e2e/support/cloudflared.ts explains the upstream
        // package's own CLOUDFLARED_BIN, and documenting that in PayPal Emulator's
        // Configuration table would be a lie in the other direction.
        if (/^\s*(\/\/|\/\*|\*)/.test(line)) return;
        const re =
          /process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*["'`]([^"'`]+)["'`]\s*\])/g;
        for (const m of line.matchAll(re)) {
          const name = m[1] ?? m[2];
          if (!reads.has(name)) reads.set(name, { file: abs, line: i + 1 });
        }
      });
  }
  for (const [name, where] of reads) {
    if (ALLOWLIST.env[name]) {
      used.env.add(name);
      continue;
    }
    if (!documented.has(name)) {
      fail(
        "env",
        where.file,
        where.line,
        `${name} is read here but missing from the Configuration table in ${CONFIG_PAGE}. Document it or allowlist it in scripts/check-docs.mjs with a reason.`,
      );
    }
  }
  for (const [name, line] of documented) {
    if (!reads.has(name)) {
      fail(
        "env",
        configPath,
        line,
        `${name} is documented in the Configuration table but never read under ${ENV_SURFACE}. Is the row stale?`,
      );
    }
  }

  // ── env-known: PAYPAL_EMULATOR_* reads vs. lib/env-names.mjs ─────────────
  // The boot warns about a PAYPAL_EMULATOR_* variable PayPal Emulator does
  // not read (#1221), so the list it checks against has to be exactly the
  // names read above: one missing would warn about a real setting, one extra
  // would hide a typo of it. Read as text, not imported: these checks also
  // run against throwaway repositories in their tests, and a fork without the
  // file simply has an empty list.
  const envNamesPath = join(root, "lib", "env-names.mjs");
  const listed = new Map(); // NAME -> line
  if (existsSync(envNamesPath)) {
    readFileSync(envNamesPath, "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const m of line.matchAll(/"(PAYPAL_EMULATOR_[A-Z0-9_]+)"/g)) {
          if (!listed.has(m[1])) listed.set(m[1], i + 1);
        }
      });
  }
  for (const [name, where] of reads) {
    if (!name.startsWith("PAYPAL_EMULATOR_") || listed.has(name)) continue;
    fail(
      "env-known",
      where.file,
      where.line,
      `${name} is read here but missing from lib/env-names.mjs, so startup would warn that it is unknown. Add it to PAYPAL_EMULATOR_ENV_NAMES.`,
    );
  }
  for (const [name, line] of listed) {
    if (!reads.has(name)) {
      fail(
        "env-known",
        envNamesPath,
        line,
        `${name} is listed in lib/env-names.mjs but never read under ${ENV_SURFACE}, so startup would stay quiet about a variable that does nothing. Remove it from PAYPAL_EMULATOR_ENV_NAMES.`,
      );
    }
  }

  // ── env-lazy: environment answers captured at module load ────────────────
  // The class of bug behind #285, rather than the one instance of it: a
  // module under lib/, app/ or components/ that answers from the environment
  // as it LOADS has frozen that answer for the whole process, and ESM hoists
  // imports above every statement, so nothing downstream can correct it. It
  // put the unit suite's fixtures in the developer's live database, and the
  // suite was green on every machine that had no `.paypal-emulator/` to damage.
  const envAtLoad = envUsesAtModuleLoad(root);
  for (const finding of envAtLoad) {
    const key = `${rel(finding.file)}:${finding.what}`;
    if (ALLOWLIST.envAtLoad[key]) {
      used.envAtLoad.add(key);
      continue;
    }
    const subject =
      finding.kind === "read"
        ? `${finding.what} is read at module load here`
        : `${finding.what} is called at module load here, and ${finding.from} answers from the environment`;
    fail(
      "env-lazy",
      finding.file,
      finding.line,
      `${subject}. Read it inside the function that needs it, or allowlist \`${key}\` in scripts/check-docs.mjs with the reason it cannot change within the process.`,
    );
  }

  // ── env-example: the Configuration table vs. .env.example ────────────────
  // A row nobody can find in the file they were told to copy is a setting
  // that effectively does not exist, and a variable offered in .env.example
  // with no row is one nobody has explained. Skipped when a fork has no
  // .env.example: there is nothing to compare, not a problem to report.
  const envExamplePath = join(root, ".env.example");
  if (existsSync(envExamplePath)) {
    const offered = new Map(); // NAME -> line, commented rows included
    readFileSync(envExamplePath, "utf8")
      .split("\n")
      .forEach((line, i) => {
        const m = line.match(/^#?\s*([A-Z][A-Z0-9_]*)\s*=/);
        if (m && !offered.has(m[1])) offered.set(m[1], i + 1);
      });
    const exempt = (name) => {
      if (!ALLOWLIST.envExample[name]) return false;
      used.envExample.add(name);
      return true;
    };
    for (const [name, line] of documented) {
      if (offered.has(name) || exempt(name)) continue;
      fail(
        "env-example",
        configPath,
        line,
        `${name} is in the Configuration table but not in .env.example. Offer it there (commented out is fine) or allowlist it in scripts/check-docs.mjs with a reason.`,
      );
    }
    for (const [name, line] of offered) {
      if (documented.has(name) || exempt(name)) continue;
      fail(
        "env-example",
        envExamplePath,
        line,
        `${name} is offered in .env.example but has no row in the Configuration table in ${CONFIG_PAGE}.`,
      );
    }
  }

  // ── links + anchors: Markdown/MDX ────────────────────────────────────────
  for (const abs of docFiles) {
    const lines = linesOutsideFences(readFileSync(abs, "utf8"));
    lines.forEach((line, i) => {
      const lineNo = i + 1;
      const stripped = line.replace(/`[^`]*`/g, "");
      const targets = [
        ...[...stripped.matchAll(/!?\[[^\]]*\]\(\s*([^)\s]+)/g)].map(
          (m) => m[1],
        ),
        ...[...stripped.matchAll(/\bhref=["']([^"']+)["']/g)].map((m) => m[1]),
        // Prose names routes without linking them ("recorded on
        // /dashboard/logs"), and those rot just as quietly. Only page
        // prefixes, so `/api/mock` as a base URL a client appends to is not
        // mistaken for a route of its own.
        ...[...line.matchAll(BARE_ROUTE)].map((m) => m[1]),
      ];
      for (const raw of targets) {
        checkTarget({ raw, abs, lineNo, isDoc: true });
      }
    });
  }

  // ── routes: literal hrefs in app/ and components/ ────────────────────────
  for (const abs of filesUnder(root, HREF_ROOTS)) {
    if (!CODE_EXT.has(extname(abs))) continue;
    readFileSync(abs, "utf8")
      .split("\n")
      .forEach((line, i) => {
        const re = /\bhref\s*[:=]\s*["'](\/[^"'${}]*)["']/g;
        for (const m of line.matchAll(re))
          checkTarget({ raw: m[1], abs, lineNo: i + 1, isDoc: false });
      });
  }

  function checkTarget({ raw, abs, lineNo, isDoc }) {
    let target = raw.trim().replace(/^<|>$/g, "");
    if (!target || target.startsWith("mailto:") || target.startsWith("tel:"))
      return;

    const origin = SELF_ORIGINS.find(
      (o) => target === o || target.startsWith(o + "/"),
    );
    if (origin) target = target.slice(origin.length) || "/";
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return; // external

    const [pathPart, anchor] = splitAnchor(target);

    // Anchor-only link: same file.
    if (!pathPart) {
      if (isDoc && anchor && !anchorsFor(abs).has(anchor))
        fail(
          "anchors",
          abs,
          lineNo,
          `#${anchor} does not match any heading in this file.`,
        );
      return;
    }

    // Absolute path: an app route.
    if (pathPart.startsWith("/")) {
      // A query is not part of a route. `/dashboard/settings?tab=testing` is
      // answered by app/dashboard/settings/page.tsx exactly as the bare path
      // is — the parameter only tells the page which of its sections to show.
      // The Settings tabs made the header's chaos chip the first href in this
      // repo to carry a query, and this check called it a route nothing
      // answers, because it matched the whole `path?query` against the route
      // pattern. Dropped for the LOOKUP only: the path in front of the `?` is
      // still audited, so a typo still fails, and the anchor behind it is
      // still checked against the page it names.
      const routePart = pathPart.split("?")[0];
      // A file under public/ is served at its own path, ahead of any route:
      // the docs screenshots at /images/docs/*.png (#1428). Only a FILE
      // counts, so a directory or a typo still fails below.
      const publicFile = join(root, "public", routePart);
      if (existsSync(publicFile) && statSync(publicFile).isFile()) return;
      const match = routes.find((r) => r.pattern.test(routePart));
      if (!match) {
        fail(
          "routes",
          abs,
          lineNo,
          `${pathPart} is not a route: no page or route handler under app/ answers it.`,
        );
        return;
      }
      if (origin === DOCS_SITE_ORIGIN) {
        // The docs site publishes the landing page and /docs only, so a
        // route of the local app (the dashboard, setup) is a 404 there.
        if (!isPublishedPath(routePart)) {
          fail(
            "routes",
            abs,
            lineNo,
            `${raw}: the docs site publishes only the landing page and /docs, so ${routePart} is not on it.`,
          );
          return;
        }
        // The export writes each page as a directory index
        // (`trailingSlash: true` in next.config.ts), so the slashless URL
        // answers 301. A metadata route (`/sitemap.xml`) is a file and keeps
        // its bare name.
        if (
          routePart !== "/" &&
          !routePart.endsWith("/") &&
          basename(match.file).startsWith("page.")
        )
          fail(
            "links",
            abs,
            lineNo,
            `${raw} answers 301 on the docs site: end the path with a slash (${routePart}/).`,
          );
      }
      if (anchor && DOC_EXT.has(extname(match.file))) {
        if (!anchorsFor(match.file).has(anchor))
          fail(
            "anchors",
            abs,
            lineNo,
            `${pathPart}#${anchor}: ${rel(match.file)} has no such heading.`,
          );
      }
      return;
    }

    // Relative path: a file in the tree.
    const allowed = ALLOWLIST.links.find(
      (e) => e.file === rel(abs) && e.target === pathPart,
    );
    if (allowed) {
      used.links.add(`${allowed.file}|${allowed.target}`);
      return;
    }
    const resolved = resolve(dirname(abs), pathPart);
    if (!existsSync(resolved)) {
      fail("links", abs, lineNo, `${pathPart} does not exist.`);
      return;
    }
    if (anchor && DOC_EXT.has(extname(resolved))) {
      if (!anchorsFor(resolved).has(anchor))
        fail(
          "anchors",
          abs,
          lineNo,
          `${pathPart}#${anchor}: ${rel(resolved)} has no such heading.`,
        );
    }
  }

  // ── placeholders ─────────────────────────────────────────────────────────
  for (const abs of filesUnder(root, PUBLISH_SURFACE)) {
    const ext = extname(abs);
    if (!DOC_EXT.has(ext) && !CODE_EXT.has(ext) && !/\.(json|ya?ml)$/.test(ext))
      continue;
    placeholderScanLines(readFileSync(abs, "utf8"), DOC_EXT.has(ext)).forEach(
      (line, i) => {
        for (const text of PLACEHOLDERS) {
          if (!line.includes(text)) continue;
          const allowed = ALLOWLIST.placeholders.find(
            (e) => e.file === rel(abs) && e.text === text,
          );
          if (allowed) {
            used.placeholders.add(`${allowed.file}|${allowed.text}`);
            continue;
          }
          fail(
            "placeholders",
            abs,
            i + 1,
            `unstamped placeholder ${text}. Run \`npm run set-repo-url -- <url>\` or write the real value.`,
          );
        }
      },
    );
  }

  // ── tree: every path a fenced project tree draws ─────────────────────────
  // The inverse of tests/unit/docs-references.test.ts, which reads the paths
  // a doc writes in backticks: a tree lives inside a fence, so that test
  // never sees it, and a directory added or renamed leaves the drawing
  // looking authoritative and wrong.
  let treeCount = 0;
  for (const abs of docFiles) {
    for (const block of fencedBlocks(readFileSync(abs, "utf8"))) {
      const treeRoot = treeRootOf(block);
      if (treeRoot === null) continue;
      const allowed = ALLOWLIST.tree.find(
        (e) => e.file === rel(abs) && e.root === treeRoot,
      );
      if (allowed) {
        used.tree.add(`${allowed.file}|${allowed.root}`);
        continue;
      }
      for (const { line, path, isDir } of treePaths(block)) {
        treeCount += 1;
        const target = join(root, path);
        if (!existsSync(target)) {
          fail(
            "tree",
            abs,
            line,
            `${path} is drawn in the project tree but is not in the repository. Regenerate the tree, or exempt the tree's \`${treeRoot}\` root in scripts/check-docs.mjs with a reason.`,
          );
          continue;
        }
        if (statSync(target).isDirectory() !== isDir)
          fail(
            "tree",
            abs,
            line,
            isDir
              ? `${path} is a file, but the tree draws it as a directory.`
              : `${path} is a directory, but the tree draws it without a trailing slash.`,
          );
      }
    }
  }

  // ── counts: numbers the docs state about the tree ────────────────────────
  // This PR replaced a stale list of four action names with "23 Server
  // Action modules", and a count rots the same way a list does. So each one
  // the docs keep is answered from the tree here.
  for (const claim of COUNTED_CLAIMS) {
    const actual = claim.count({ root, routes });
    let stated = false;
    for (const abs of docFiles) {
      readFileSync(abs, "utf8")
        .split("\n")
        .forEach((line, i) => {
          const m = line.match(claim.pattern);
          if (!m) return;
          stated = true;
          if (Number(m[1]) === actual) return;
          fail(
            "counts",
            abs,
            i + 1,
            `the docs say ${m[1]} ${claim.what}; there are ${actual}. Update the number, or write it without one.`,
          );
        });
    }
    if (!stated)
      warnings.push(
        `stale count: nothing states the number of ${claim.what} any more. Drop the entry from COUNTED_CLAIMS in scripts/check-docs.mjs.`,
      );
  }

  // ── architecture: the source ranges a diagram cites ──────────────────────
  // A diagram that says "the sandbox base is lib/env.ts:129-139" is a claim
  // about the tree like any other, and two of them had drifted onto unrelated
  // code without anything noticing (#540). A range that merely still EXISTS
  // proves nothing, so each one names a string it must still contain.
  let citationCount = 0;
  for (const specAbs of files.filter((f) => ARCHITECTURE_SPEC.test(f))) {
    const citationsAbs = specAbs.replace(ARCHITECTURE_SPEC, CITATIONS_SUFFIX);
    const specText = readFileSync(specAbs, "utf8");
    const spec = parseJson(specText);
    if (spec instanceof Error) {
      fail("architecture", specAbs, 1, `is not valid JSON: ${spec.message}`);
      continue;
    }
    const cited = (Array.isArray(spec.components) ? spec.components : [])
      .flatMap((c) =>
        (Array.isArray(c?.sources) ? c.sources : []).map((s) => ({ c, s })),
      )
      .filter(({ s }) => s && typeof s === "object");
    if (cited.length === 0) continue;
    citationCount += cited.length;

    if (!existsSync(citationsAbs)) {
      fail(
        "architecture",
        specAbs,
        1,
        `cites ${cited.length} source range(s), but ${rel(citationsAbs)} does not exist. Create it with the string each cited range must contain.`,
      );
      continue;
    }
    const citationsText = readFileSync(citationsAbs, "utf8");
    const matches = parseJson(citationsText);
    if (matches instanceof Error || !isPlainObject(matches)) {
      fail(
        "architecture",
        citationsAbs,
        1,
        matches instanceof Error
          ? `is not valid JSON: ${matches.message}`
          : "must be an object of component ids, each an object of source label to match string.",
      );
      continue;
    }
    // A component id mapped to anything but an object is one fault on one
    // sidecar line, not a "no match string" per citation under it.
    const misshapen = new Set();
    const unmatched = new Map(); // "id\0label" -> [id, label]
    for (const [id, byLabel] of Object.entries(matches)) {
      if (!isPlainObject(byLabel)) {
        misshapen.add(id);
        fail(
          "architecture",
          citationsAbs,
          lineOf(citationsText, [JSON.stringify(id)]),
          `"${id}" must be an object of source label to match string.`,
        );
        continue;
      }
      for (const label of Object.keys(byLabel))
        unmatched.set(`${id}\0${label}`, [id, label]);
    }

    const seen = new Set();
    for (const { c, s } of cited) {
      const id = String(c.id);
      const { path, label } = s;
      const specLine = lineOf(specText, [
        '"components"',
        JSON.stringify(id),
        '"sources"',
        JSON.stringify(typeof label === "string" ? label : path),
      ]);
      const where = `"${id}" cites ${path}`;
      const problem = (message) =>
        fail("architecture", specAbs, specLine, message);

      if (typeof label !== "string" || !label) {
        problem(
          `${where} with no label. Every citation needs one: its match string in ${rel(citationsAbs)} is keyed by it.`,
        );
        continue;
      }
      const key = `${id}\0${label}`;
      if (seen.has(key)) {
        problem(
          `"${id}" has two citations labeled "${label}". Labels key the match strings, so each must be unique within a component.`,
        );
        continue;
      }
      seen.add(key);
      unmatched.delete(key);

      const target = typeof path === "string" ? join(root, path) : "";
      if (!target || !existsSync(target) || !statSync(target).isFile()) {
        problem(
          `${where} ("${label}"), which is not a file in the repository.`,
        );
        continue;
      }
      // archify makes `line` optional, but a path-only source spans the whole
      // file: its string proves only that the text exists somewhere, so the
      // citation could never drift.
      if (s.line === undefined) {
        problem(
          `${where} ("${label}") with no line. A whole-file citation cannot drift: set line (and end_line) to the code the label describes.`,
        );
        continue;
      }
      const text = readFileSync(target, "utf8");
      const lines = text.split("\n");
      if (lines.at(-1) === "") lines.pop();
      const start = s.line;
      const end = s.end_line ?? s.line;
      const range = start === end ? `${start}` : `${start}-${end}`;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1) {
        problem(
          `${where}:${range} ("${label}"). line and end_line must be whole numbers from 1.`,
        );
        continue;
      }
      if (start > end) {
        problem(`${where}:${range} ("${label}"), which ends before it starts.`);
        continue;
      }
      if (end > lines.length) {
        problem(
          `${where}:${range} ("${label}"), but ${path} has ${lines.length} lines.`,
        );
        continue;
      }

      if (misshapen.has(id)) continue;
      const byLabel = Object.hasOwn(matches, id) ? matches[id] : {};
      const match = Object.hasOwn(byLabel, label) ? byLabel[label] : undefined;
      const matchLine = lineOf(citationsText, [
        JSON.stringify(id),
        JSON.stringify(label),
      ]);
      if (match === undefined) {
        problem(
          `${where}:${range} ("${label}") with no match string. Add the text that range must contain to ${rel(citationsAbs)} under "${id}" > "${label}".`,
        );
        continue;
      }
      if (typeof match !== "string" || !match.trim()) {
        fail(
          "architecture",
          citationsAbs,
          matchLine,
          `the match string for "${id}" > "${label}" must be non-empty text.`,
        );
        continue;
      }
      if (
        lines
          .slice(start - 1, end)
          .join("\n")
          .includes(match)
      )
        continue;

      const now = [];
      for (let at = text.indexOf(match); at !== -1 && now.length < 3;) {
        now.push(text.slice(0, at).split("\n").length);
        at = text.indexOf(match, at + 1);
      }
      problem(
        `${where}:${range} ("${label}"), which no longer contains ${JSON.stringify(match)}; ` +
          (now.length
            ? `${path} has it at line ${now.join(", ")}. `
            : `${path} no longer has it anywhere. `) +
          "Point line and end_line at the code the label describes, set meta.repository.revision to a commit that has it, and regenerate the diagram.",
      );
    }

    for (const [id, label] of unmatched.values())
      fail(
        "architecture",
        citationsAbs,
        lineOf(citationsText, [JSON.stringify(id), JSON.stringify(label)]),
        `the match string for "${id}" > "${label}" belongs to no citation in ${rel(specAbs)}. Remove it, or fix the component id or label it is filed under.`,
      );
  }

  // ── toc: the contents list of README.md and CONTRIBUTING.md ──────────────
  // A contents list is a claim about the outline under it, and it rots the
  // way the outline changes: a section added, renamed or moved. `anchors`
  // already proves each entry lands on a heading; this proves the list is the
  // outline, so a reader who scans it finds every section and no other (#871).
  for (const name of OUTLINED_FILES) {
    const abs = join(root, name);
    if (!existsSync(abs)) continue;
    for (const { line, message } of contentsProblems(readFileSync(abs, "utf8")))
      fail("toc", abs, line, message);
  }

  // ── line-length: the files a new reader opens first ──────────────────────
  // A 2000-character paragraph on one line is unreadable in a diff and in
  // most editors, and README.md carried seven of them (#871).
  for (const name of OUTLINED_FILES) {
    const abs = join(root, name);
    if (!existsSync(abs)) continue;
    readFileSync(abs, "utf8")
      .split("\n")
      .forEach((text, i) => {
        const length = [...text].length;
        if (length > LINE_LIMIT)
          fail(
            "line-length",
            abs,
            i + 1,
            `this line is ${length} characters; the limit is ${LINE_LIMIT}. Wrap it, or split it into shorter paragraphs.`,
          );
      });
  }

  // ── metadata: every docs page names and describes itself ─────────────────
  // The docs are published as a website (#1434), and a page's title and
  // description are what a search result shows. A page without them is
  // listed under the root layout's one generic title.
  const docsDir = join(root, "app", "docs") + sep;
  for (const abs of docFiles) {
    if (!abs.startsWith(docsDir) || basename(abs) !== "page.mdx") continue;
    const lines = readFileSync(abs, "utf8").split("\n");
    const start = lines.findIndex((line) =>
      line.startsWith("export const metadata = {"),
    );
    if (start === -1) {
      fail(
        "metadata",
        abs,
        1,
        "exports no `metadata`. Add `export const metadata = { title, description }` above the page's heading.",
      );
      continue;
    }
    const end = lines.findIndex((line, i) => i > start && line === "};");
    const block = lines
      .slice(start, end === -1 ? undefined : end + 1)
      .join("\n");
    for (const key of ["title", "description"])
      if (!new RegExp(`\\b${key}:\\s*"[^"\\n]+"`).test(block))
        fail(
          "metadata",
          abs,
          start + 1,
          `\`metadata\` has no ${key}. Give it a non-empty string ${key}: the page's own, not the site's.`,
        );
  }

  // ── stale exceptions ─────────────────────────────────────────────────────
  for (const name of Object.keys(ALLOWLIST.env))
    if (!used.env.has(name))
      warnings.push(
        `stale allowlist: env ${name} is no longer read anywhere. Drop it from scripts/check-docs.mjs.`,
      );
  for (const key of Object.keys(ALLOWLIST.envAtLoad))
    if (!used.envAtLoad.has(key))
      warnings.push(
        `stale allowlist: env-at-load ${key} is no longer captured at module load. Drop it from scripts/check-docs.mjs.`,
      );
  for (const name of Object.keys(ALLOWLIST.envExample))
    if (!used.envExample.has(name))
      warnings.push(
        `stale allowlist: env-example ${name} no longer needs an exception (it is either in both places or in neither). Drop it from scripts/check-docs.mjs.`,
      );
  for (const e of ALLOWLIST.tree)
    if (!used.tree.has(`${e.file}|${e.root}`))
      warnings.push(
        `stale allowlist: tree ${e.root} is gone from ${e.file}. Drop the exception.`,
      );
  for (const e of ALLOWLIST.placeholders)
    if (!used.placeholders.has(`${e.file}|${e.text}`))
      warnings.push(
        `stale allowlist: placeholder ${e.text} is gone from ${e.file}. Drop the exception.`,
      );
  for (const e of ALLOWLIST.links)
    if (!used.links.has(`${e.file}|${e.target}`))
      warnings.push(
        `stale allowlist: link ${e.target} is gone from ${e.file}. Drop the exception.`,
      );

  problems.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || 0);
  return {
    problems,
    warnings,
    counts: {
      routes: routes.length,
      docs: docFiles.length,
      env: reads.size,
      envAtLoad: envAtLoad.length,
      tree: treeCount,
      citations: citationCount,
    },
  };
}

/**
 * Configuration table rows: variable name -> line number. Every table row
 * outside a fence whose first cell is a variable name in backticks counts,
 * because the page is the reference for exactly those names.
 */
function documentedEnvVars(configPath) {
  const documented = new Map();
  if (!existsSync(configPath)) return documented;
  linesOutsideFences(readFileSync(configPath, "utf8")).forEach((line, i) => {
    const cell = line.match(/^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/);
    if (cell && !documented.has(cell[1])) documented.set(cell[1], i + 1);
  });
  return documented;
}

/**
 * What is wrong with a file's contents list, as `{ line, message }`: no
 * `## Contents` heading, an entry that is not a `##` section of the file, a
 * `##` section the list leaves out, or the right entries in the wrong order.
 */
function contentsProblems(source) {
  const lines = linesOutsideFences(source);
  const isContents = (line) =>
    new RegExp(`^##\\s+${CONTENTS_HEADING}\\s*$`).test(line);
  const start = lines.findIndex(isContents);
  if (start === -1)
    return [
      {
        line: 1,
        message: `no "## ${CONTENTS_HEADING}" list. Open the file with one that links each ## section.`,
      },
    ];

  const sections = []; // { slug, line }
  lines.forEach((line, i) => {
    if (i <= start) return;
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/);
    if (heading) sections.push({ slug: headingSlug(heading[1]), line: i + 1 });
  });

  // Each line under the heading is either blank or one list item that is one
  // link to a section, so "nothing else" is checked rather than claimed: a
  // line of prose, an external link or a second link on one item is reported.
  const entries = []; // { slug, line }
  const problems = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) break;
    if (lines[i].trim() === "") continue;
    const item = lines[i].match(/^\s*[-*]\s+\[[^\]]+\]\(#([^)\s]+)\)\s*$/);
    if (item) entries.push({ slug: decodeURIComponent(item[1]), line: i + 1 });
    else
      problems.push({
        line: i + 1,
        message:
          "only list items that each link one ## section belong in the contents list.",
      });
  }

  const sectionSlugs = new Set(sections.map((s) => s.slug));
  const entrySlugs = new Set(entries.map((e) => e.slug));
  for (const entry of entries)
    if (!sectionSlugs.has(entry.slug))
      problems.push({
        line: entry.line,
        message: `#${entry.slug} is in the contents list but is not a ## section after it.`,
      });
  for (const section of sections)
    if (!entrySlugs.has(section.slug))
      problems.push({
        line: section.line,
        message: `this ## section (#${section.slug}) is missing from the contents list.`,
      });
  if (problems.length === 0) {
    const listed = entries.map((e) => e.slug).join("\n");
    const outline = sections.map((s) => s.slug).join("\n");
    if (listed !== outline)
      problems.push({
        line: start + 1,
        message: `the contents list is not in the order of the ## sections: ${sections.map((s) => `#${s.slug}`).join(", ")}.`,
      });
  }
  return problems;
}

// ─── CLI ────────────────────────────────────────────────────────────────────

function main() {
  const { problems, warnings, counts } = checkDocs({ root: process.cwd() });

  for (const w of warnings) console.warn(`  ! ${w}`);

  if (problems.length === 0) {
    console.log(
      `  ✓ check:docs: ${counts.env} env reads (${counts.envAtLoad} at module load, each with a reason), ${counts.docs} doc files, ${counts.routes} routes, ${counts.tree} tree paths, ${counts.citations} architecture citations; no drift.`,
    );
    return 0;
  }

  const byCheck = new Map();
  for (const p of problems) {
    if (!byCheck.has(p.check)) byCheck.set(p.check, []);
    byCheck.get(p.check).push(p);
  }
  for (const [check, list] of byCheck) {
    console.error(`\n${check} (${list.length}):`);
    for (const p of list) console.error(`  ${p.file}:${p.line}: ${p.message}`);
  }
  console.error(
    `\ncheck:docs failed: ${problems.length} problem(s). Fix the file, or add an explicit exception with a reason in scripts/check-docs.mjs.`,
  );
  return 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exit(main());
}
