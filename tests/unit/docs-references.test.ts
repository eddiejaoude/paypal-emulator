import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  COMMAND_ACTION_DEFS,
  commandActionsForMode,
  type CommandActionName,
} from "@/lib/command-actions";
import { navItems, navItemForShortcut } from "@/components/layout/nav-items";
import { GLOBAL_SHORTCUTS, ROW_SHORTCUTS } from "@/lib/use-key-sequence";
import { ADD_SANDBOX_HINT } from "@/lib/setup-credentials";
import { anchorsOf } from "../../scripts/check-docs.mjs";
import { gitSandboxEnv } from "../support/git-sandbox";

/**
 * The drift guards `check:docs` cannot express (#145, #177).
 *
 * `scripts/check-docs.mjs` checks links, routes, anchors, env vars and
 * placeholders — everything addressable by a path or a URL. What it cannot see
 * is a claim written as prose about a MODULE, a BINDING or a BUTTON: a
 * `lib/emulator/handlers.ts` that has been split, a `g s → Sandbox` row for a
 * page now called Test Lab, a palette verb that was deleted, a "Click
 * **Tunnel**" for a button that says "Enable tunnel". The #9 splits moved
 * sandbox-client.tsx, webhooks-client.tsx, header.tsx, catalog-editor.tsx and
 * handlers.ts, and nothing failed.
 *
 * So: every file path a doc writes in backticks has to exist in `git
 * ls-files`, every shortcut and palette verb a doc names has to exist in the
 * registry that serves it, every UI label a doc puts in bold has to be text
 * some surface renders, and every docs page has to be reachable from the
 * index. All of them read the docs as text on purpose — the point is to catch
 * the copy, not the code.
 */

const ROOT = resolve(__dirname, "../..");

/**
 * Everything git tracks, which is the only definition of "exists" here.
 *
 * Under `gitSandboxEnv()`, not the inherited environment, because an inherited
 * `GIT_INDEX_FILE` or `GIT_DIR` does not mean "the index" — it means whichever
 * gitdir and index git has been POINTED AT. In a healthy worktree that is the
 * right one. After a leaked write (#232 re-initialised a worktree's gitdir and
 * gutted its index) or under a harness that exports its own, it is not, and
 * then every guard below audits a population nobody intended: #233 recorded
 * `CONTRIBUTING.md @/lib/forward missing` and `no docs pages found`, neither
 * true of the tree — loud and wrong, which is how a guard gets disregarded.
 *
 * What this is NOT, measured on git 2.55.0 and stated because #233's body and
 * the first draft of this comment both had it wrong: `lint-staged` does not
 * hand this spec a partial index. `.husky/pre-commit` runs `npx lint-staged`,
 * `npm run typecheck` and `npm run test:unit` as SIBLING steps, so the spec
 * never sees lint-staged's environment; lint-staged 17.4.1 only READS an
 * inherited `GIT_INDEX_FILE` (`lib/gitWorkflow.js:367-410`) and exports one
 * only to its own internal `git add`; and every index git hands a hook is the
 * FULL index. Measured in a throwaway repo, hooks under `env -i`, all entries
 * present in every row:
 *
 *   plain  commit          GIT_INDEX_FILE=.git/index (RELATIVE), no GIT_DIR
 *   plain  commit -a       GIT_INDEX_FILE=<root>/.git/index.lock (ABSOLUTE)
 *   plain  commit -- path  GIT_INDEX_FILE=<root>/.git/next-index-<pid>.lock
 *   plain  push            neither
 *   linked commit          GIT_DIR=<main>/.git/worktrees/<n>, GIT_INDEX_FILE=<gitdir>/index
 *   linked commit -a       GIT_DIR=<n>, GIT_INDEX_FILE=<gitdir>/index.lock
 *   linked commit -- path  GIT_DIR=<n>, GIT_INDEX_FILE=<gitdir>/next-index-<pid>.lock
 *   linked push            GIT_DIR=<n>, no GIT_INDEX_FILE
 *
 * So the exposure is WORKTREE-CONDITIONAL in one direction only: a linked
 * worktree's hooks always export `GIT_DIR`, a plain checkout's mostly do not.
 * A reproduction attempt in the main checkout that comes up green proves the
 * environment was absent, not that the hole is closed.
 *
 * Two guards, because the two failure shapes need different ones:
 *
 *   * the scrub covers a REDIRECT — an inherited variable naming a gitdir or
 *     index other than the one `cwd` would discover;
 *   * the floor below covers a CORRUPTED index in the gitdir `cwd` discovers,
 *     which is #232's shape exactly and which no scrub can reach, because
 *     removing the variables just makes git discover the same bad index.
 *
 * The scrub is by PREFIX rather than by name because the `GIT_CONFIG_*` family
 * can set any config at all. Measured, none of `core.bare`, `core.worktree`
 * changes THIS call's answer — they steer discovery only from a config FILE —
 * but a denylist that has to keep growing is the wrong shape for a guard.
 *
 * And a redirect arrives quietly: an empty-VALUED `GIT_INDEX_FILE`, a blank
 * one, or one naming a path that does not exist all give an EMPTY index at
 * exit 0. (A zero-byte index FILE is the exception — `fatal: index file
 * smaller than expected`, exit 128 — as is a directory.)
 */
/**
 * The ONLY way this file may read git: one scrubbed call site, so that a read
 * added later either goes through here or is visibly the odd one out. That is
 * the whole of #233 — a single `execFileSync` that inherited its environment.
 */
function git(...args: string[]): string[] {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    env: gitSandboxEnv(),
  })
    .split("\n")
    .filter(Boolean);
}

const TRACKED_FILES = new Set(git("ls-files"));

/**
 * What to do about a population that cannot be this repository's. The call
 * above is scrubbed, so an inherited variable is NOT among the causes, and
 * this says what to run rather than naming a culprit the evidence does not
 * single out — the same mistake in miniature as pointing at `GIT_INDEX_FILE`
 * from inside a scrubbed call.
 */
function refuseWrongIndex(problem: string): never {
  throw new Error(
    `${problem}, so the ${TRACKED_FILES.size} entries \`git ls-files\` ` +
      `returned are not this repository's tracked set and every guard in this ` +
      `file would audit the wrong population (#233). This call already scrubs ` +
      `\`GIT_*\`, so no inherited variable can be the cause: run ` +
      `\`git rev-parse --absolute-git-dir\` and \`git ls-files | wc -l\` to ` +
      `see which repository answered. Candidates, none of them assumed here: ` +
      `a leaked write that re-initialised or gutted that gitdir (#232), a ` +
      `rename that missed a path named in this file, a sparse checkout, or a ` +
      `staged deletion.`,
  );
}

/**
 * The population has to contain this file, because this file is tracked.
 */
const SELF = "tests/unit/docs-references.test.ts";
if (!TRACKED_FILES.has(SELF)) refuseWrongIndex(`${SELF} is not in the index`);

/**
 * And it has to contain every docs page that `HEAD` has and the working tree
 * still has, because the check above is satisfied by an index holding this one
 * file while hiding the other six hundred — and `no docs pages found` was
 * #233's own second symptom. This is that missing population made loud at the
 * source instead of three assertions downstream.
 *
 * The reference is `HEAD` INTERSECT disk, and each half earns its place. A
 * wrong index moves neither, so nothing F3 asked for is given up: an index
 * carrying only this spec still fails, because `HEAD` has seventeen pages it
 * does not. Taking `HEAD` alone would fire on a staged deletion; taking disk
 * alone would fire on a docs page a contributor has written but not staged,
 * which is work this guard has no business blocking, and a guard that blocks
 * unrelated work is one that gets bypassed with `--no-verify` (which is the
 * only bypass left since #288 removed husky and its `HUSKY=0`).
 *
 * What this cannot see, and the self check has to: an index gutted by a leaked
 * write that ALSO moved the branch (#232 did both), because then `HEAD` has no
 * docs pages either.
 */
const DOCS_PAGES_IN_HEAD = git("ls-tree", "-r", "--name-only", "HEAD").filter(
  (file) => file.startsWith("app/docs/") && file.endsWith("/page.mdx"),
);
const EXPECTED_DOCS_PAGES = DOCS_PAGES_IN_HEAD.filter((page) =>
  existsSync(join(ROOT, page)),
);
const MISSING_DOCS_PAGES = EXPECTED_DOCS_PAGES.filter(
  (page) => !TRACKED_FILES.has(page),
);
if (MISSING_DOCS_PAGES.length > 0)
  refuseWrongIndex(
    `the index is missing ${MISSING_DOCS_PAGES.length} of the ` +
      `${EXPECTED_DOCS_PAGES.length} docs pages HEAD and the working tree ` +
      `both have (${MISSING_DOCS_PAGES.slice(0, 3).join(", ")}` +
      `${MISSING_DOCS_PAGES.length > 3 ? ", …" : ""})`,
  );

/**
 * Repo docs, the issue and pull request templates and every in-app docs page.
 * A template is a doc too: GitHub pre-fills the editor with it, `<!-- -->`
 * hints included, so a contributor reads every line while typing (#745, #1432).
 * The chooser's `config.yml` counts the same way: its `about:` line is the copy
 * a reporter reads beside the templates on the new-issue page.
 */
const DOC_FILES = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "AGENTS.md",
  "CLAUDE.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ...[...TRACKED_FILES].filter(
    (f) =>
      f.startsWith(".github/ISSUE_TEMPLATE/") &&
      (f.endsWith(".md") || f.endsWith(".yml")),
  ),
  // The contributor reference CONTRIBUTING.md hands its long sections to (#871).
  ...[...TRACKED_FILES].filter(
    (f) => f.startsWith("docs/") && f.endsWith(".md"),
  ),
  ...[...TRACKED_FILES].filter(
    (f) => f.startsWith("app/docs/") && f.endsWith(".mdx"),
  ),
];

const KEYBOARD_DOC = "app/docs/keyboard/page.mdx";
const PALETTE_DOC = "app/docs/command-palette/page.mdx";

/** Every directory any tracked file sits in — `lib/emulator/handlers`, say. */
const TRACKED_DIRS = new Set<string>();
for (const file of TRACKED_FILES) {
  const parts = file.split("/");
  for (let i = 1; i < parts.length; i++) {
    TRACKED_DIRS.add(parts.slice(0, i).join("/"));
  }
}

/** The repo's top-level names: what makes a code span a path and not prose. */
const TOP_LEVEL = new Set(
  [...TRACKED_FILES].map((file) => file.split("/")[0] ?? ""),
);

/** Extensions a doc may leave off a module reference, as TypeScript does. */
const MODULE_EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js"];

/**
 * Paths a doc names that legitimately are not in the tree — a file the reader
 * creates, or one whose ABSENCE is the thing being documented.
 */
const PATH_ALLOWLIST: Record<string, string> = {
  // husky's generated shim directory, gitignored and no longer generated at
  // all: README and CONTRIBUTING name it because a push from a linked
  // worktree found nothing there and ran no gates (#288). The point of the
  // reference is that the tree does not answer for it.
  ".husky/_": "husky's generated directory, absent by design since #288",
  // The throwaway evidence spec CONTRIBUTING tells a contributor to write
  // and delete before committing. Nothing in the tree answers for it: left
  // in `e2e/`, every un-narrowed run picks it up and `captureEvidence` fails
  // outside evidence mode, and the pre-push hook only warns about untracked
  // files (#498).
  "e2e/pr-evidence.spec.ts": "throwaway evidence spec, never committed (#498)",
  // The files a reader creates in their own Next.js app for the NextAuth.js
  // v4 and Auth.js v5 snippets in app/docs/log-in-with-paypal/page.mdx
  // (#1289). They name paths in that app, not in this repository.
  "lib/auth.ts": "the reader's NextAuth.js v4 config, in their own app (#1289)",
  "app/api/auth/[...nextauth]/route.ts":
    "the reader's NextAuth.js and Auth.js route handler, in their own app (#1289)",
  "types/next-auth.d.ts":
    "the reader's NextAuth.js v4 type augmentation, in their own app (#1289)",
};

/** `` `lib/db.ts` `` — inline code spans, which is how docs write a path. */
function codeSpans(source: string): Array<{ line: number; text: string }> {
  const spans: Array<{ line: number; text: string }> = [];
  source.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const text = match[1];
      if (text !== undefined) spans.push({ line: index + 1, text });
    }
  });
  return spans;
}

/**
 * Whether a code span is claiming a path in THIS repository.
 *
 * The test is the first segment: `lib/db.ts` starts with a real top-level
 * name, `@paypal/paypal-server-sdk` and `image/png` do not, and neither does
 * `.paypal-emulator/offline.db` — runtime data, gitignored, and never in `ls-files`.
 * `@/lib/forward` is the TypeScript alias for the same thing.
 */
function repoPathOf(span: string): string | null {
  const text = span.trim();
  if (!text || /\s/.test(text) || text.startsWith("/")) return null;
  // The bare alias prefix is the alias being discussed, not a module.
  if (text.startsWith("@/")) return text.length > 2 ? text.slice(2) : null;
  const first = text.split("/")[0] ?? "";
  return TOP_LEVEL.has(first) && (text.includes("/") || TRACKED_FILES.has(text))
    ? text
    : null;
}

/**
 * Whether the tree answers `path`.
 *
 * A pattern (`tests/unit/**​/*.test.ts`, `lib/**.lines`) is answered by the
 * directory it is rooted in: what a doc is claiming there is that the tree
 * still has that root, and matching the tail would only re-implement glob.
 * An extension-less span is a module specifier, so it resolves the way
 * TypeScript resolves one.
 */
function resolvesInTree(path: string): boolean {
  const bare = path.replace(/\/$/, "");
  if (bare.includes("*")) {
    const root = bare.slice(0, bare.indexOf("*")).replace(/\/$/, "");
    return TRACKED_DIRS.has(root) || TRACKED_FILES.has(root);
  }
  if (TRACKED_FILES.has(bare) || TRACKED_DIRS.has(bare)) return true;
  return MODULE_EXTENSIONS.some(
    (ext) =>
      TRACKED_FILES.has(`${bare}${ext}`) ||
      TRACKED_FILES.has(`${bare}/index.ts`),
  );
}

function read(file: string): string {
  return readFileSync(join(ROOT, file), "utf8");
}

describe("file paths the docs write in backticks", () => {
  it("every one names something in the tree", () => {
    const missing: string[] = [];

    for (const file of DOC_FILES) {
      for (const { line, text } of codeSpans(read(file))) {
        const path = repoPathOf(text);
        if (path === null || path in PATH_ALLOWLIST) continue;
        if (!resolvesInTree(path)) missing.push(`${file}:${line}: ${text}`);
      }
    }

    expect(missing, missing.join("\n")).toEqual([]);
  });

  it("carries no allowlist entry the docs have stopped naming", () => {
    // An allowlist that only grows stops describing anything. Each entry
    // exists because a doc names a path the tree does not answer for, so
    // when the doc stops naming it the entry is dead and the next path that
    // needs excusing gets added beside a stale one.
    const named = new Set<string>();
    for (const file of DOC_FILES) {
      for (const { text } of codeSpans(read(file))) {
        const path = repoPathOf(text);
        if (path !== null) named.add(path);
      }
    }

    const stale = Object.keys(PATH_ALLOWLIST).filter((p) => !named.has(p));

    expect(
      stale,
      `allowlisted but no longer named by any doc: ${stale.join(", ")}`,
    ).toEqual([]);
  });

  it("reads the docs it claims to: the doc list is not empty and covers app/docs and the issue templates", () => {
    // A regex that matches nothing passes vacuously, so hold the inputs too.
    expect(DOC_FILES).toContain("README.md");
    expect(DOC_FILES.filter((f) => f.startsWith("app/docs/")).length).toBe(
      [...TRACKED_FILES].filter(
        (f) => f.startsWith("app/docs/") && f.endsWith(".mdx"),
      ).length,
    );
    // The template filter keys on `.md` and `.yml`: if the templates move
    // to another format, this fails and the scan has to move with them
    // (#745). `config.yml` is the chooser's own copy, not a template.
    expect(DOC_FILES).toContain(".github/ISSUE_TEMPLATE/bug_report.md");
    expect(DOC_FILES).toContain(".github/ISSUE_TEMPLATE/feature_request.md");
    expect(DOC_FILES).toContain(".github/ISSUE_TEMPLATE/config.yml");
    expect(
      DOC_FILES.every((file) => existsSync(join(ROOT, file))),
      "a doc surface named here no longer exists",
    ).toBe(true);
  });
});

/**
 * Links to this repository's own files by absolute URL (#1432).
 *
 * `check:docs` audits a relative link's path and anchor, and passes every
 * absolute URL as external. Some docs cannot link relatively: a pull request
 * body renders on the pull request's page, where `CONTRIBUTING.md` resolves
 * against `/pull/<n>`, and an in-app docs page is served by the app, not by
 * GitHub. Those write `<repo>/blob/main/<path>#<heading>`, which is a relative
 * link in all but form and rots the same way: a renamed heading drops the
 * reader at the top of a long file. The repository is the one `package.json`
 * names, which `npm run set-repo-url` stamps.
 *
 * Only `blob/main/`: a link pinned to a commit names the file as it was then.
 * Only a `.md` fragment is read as a heading; on source code GitHub's
 * fragment is a line number (`#L12`).
 */
// `npm run set-repo-url` writes this shape; the scan below fails loudly
// (nothing found in the pull request template) if it ever stops holding.
const MANIFEST = JSON.parse(read("package.json")) as {
  repository: { url: string };
};
const SELF_REPO = MANIFEST.repository.url
  .replace(/^git\+/, "")
  .replace(/\.git$/, "");

type SelfLink = { line: number; path: string; fragment: string };

function selfLinks(source: string, repo: string): SelfLink[] {
  const prefix = `${repo}/blob/main/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const url = new RegExp(`${prefix}([^\\s()<>"'\`\\]]+)`, "g");
  return source.split("\n").flatMap((text, index) =>
    [...text.matchAll(url)].map((m) => {
      // A sentence can end on a bare URL; its full stop is not the path's.
      const target = (m[1] ?? "").replace(/[.,;:]+$/, "");
      const hash = target.indexOf("#");
      return {
        line: index + 1,
        path:
          (hash === -1 ? target : target.slice(0, hash)).split("?")[0] ?? "",
        fragment: hash === -1 ? "" : decodeURIComponent(target.slice(hash + 1)),
      };
    }),
  );
}

function selfLinkProblem(
  { path, fragment }: SelfLink,
  exists: (path: string) => boolean,
  anchors: (path: string) => Set<string>,
): string | null {
  if (!exists(path)) return `${path} is not in the tree`;
  if (fragment && path.endsWith(".md") && !anchors(path).has(fragment))
    return `${path} has no heading #${fragment}`;
  return null;
}

describe("links to this repository's own files by absolute URL", () => {
  it("finds a missing file or heading, and not a pinned, line or foreign link", () => {
    const repo = "https://github.com/someone/paypal-emulator";
    const exists = (path: string) =>
      ["CONTRIBUTING.md", "lib/env.ts"].includes(path);
    const anchors = () => new Set(["tests"]);
    /** Source, and the lines a reader would follow to the wrong place. */
    const CASES: Array<[string, number[]]> = [
      [`[Tests](${repo}/blob/main/CONTRIBUTING.md#tests)`, []],
      [`[Tests](${repo}/blob/main/CONTRIBUTING.md#testing)`, [1]],
      [`[Gone](${repo}/blob/main/GONE.md)`, [1]],
      [`See ${repo}/blob/main/CONTRIBUTING.md.`, []],
      [`${repo}/blob/main/lib/env.ts#L12`, []],
      [`${repo}/blob/0123abc/GONE.md`, []],
      ["https://github.com/other/repo/blob/main/GONE.md", []],
      // A template's `<!-- -->` hint is what GitHub pre-fills the editor
      // with, so a link inside one is followed like any other.
      [`<!-- See:\n${repo}/blob/main/CONTRIBUTING.md#evidence -->`, [2]],
    ];

    for (const [source, expected] of CASES) {
      expect(
        selfLinks(source, repo)
          .filter((link) => selfLinkProblem(link, exists, anchors) !== null)
          .map((link) => link.line),
        source,
      ).toEqual(expected);
    }
  });

  it("every one names a file in the tree and, in Markdown, a heading it has", () => {
    const links = DOC_FILES.flatMap((file) =>
      selfLinks(read(file), SELF_REPO).map((link) => ({ file, link })),
    );
    // A pattern that matches nothing passes vacuously: the pull request
    // template is the surface that cannot link relatively at all.
    expect(
      links.some(
        ({ file, link }) =>
          file === ".github/PULL_REQUEST_TEMPLATE.md" && link.fragment !== "",
      ),
      `no ${SELF_REPO}/blob/main/ link with a heading in the pull request template`,
    ).toBe(true);

    const broken = links.flatMap(({ file, link }) => {
      const problem = selfLinkProblem(
        link,
        (path) => TRACKED_FILES.has(path) || TRACKED_DIRS.has(path),
        (path) => anchorsOf(join(ROOT, path)),
      );
      return problem === null ? [] : [`${file}:${link.line}: ${problem}`];
    });

    expect(broken, broken.join("\n")).toEqual([]);
  });
});

/** `| <kbd>g</kbd> <kbd>s</kbd> | Test Lab |` → ["s", "Test Lab"]. */
function goToRows(source: string): Array<[string, string]> {
  return [
    ...source.matchAll(
      /^\|\s*<kbd>g<\/kbd>\s*<kbd>(\w)<\/kbd>\s*\|\s*([^|]+?)\s*\|/gm,
    ),
  ].map((m) => [m[1] ?? "", m[2] ?? ""]);
}

/**
 * Every `<kbd>` key in the table under `heading`.
 *
 * Table rows only: the prose around them talks about keys it does not bind
 * ("Tab reaches the list in a single stop"), and a paragraph is not a claim
 * that a binding exists.
 */
function keysUnderHeading(source: string, heading: string): string[] {
  const start = source.indexOf(heading);
  expect(start, `${heading} is gone from the keyboard docs`).toBeGreaterThan(
    -1,
  );
  const rest = source.slice(start + heading.length);
  const end = rest.search(/\n## /);
  const rows = (end === -1 ? rest : rest.slice(0, end))
    .split("\n")
    .filter((line) => line.startsWith("|"));
  expect(rows.length, `${heading} has no table`).toBeGreaterThan(0);
  return rows.flatMap((row) =>
    [...row.matchAll(/<kbd>([^<]+)<\/kbd>/g)].map((m) => m[1] ?? ""),
  );
}

describe("keyboard shortcuts the docs name", () => {
  const source = read(KEYBOARD_DOC);
  const rows = goToRows(source);

  it("resolves every documented g-chord to the page it claims", () => {
    for (const [letter, label] of rows) {
      const item = navItemForShortcut(letter);
      expect(
        item,
        `g ${letter} is documented but bound to nothing`,
      ).toBeDefined();
      expect(item?.label, `g ${letter}`).toBe(label);
    }
  });

  it("documents every page in the rail, so no shortcut is a secret", () => {
    const documented = new Set(rows.map(([letter]) => letter));
    for (const item of navItems) {
      expect(
        documented.has(item.shortcut),
        `${item.label} (g ${item.shortcut}) is missing from ${KEYBOARD_DOC}`,
      ).toBe(true);
    }
    expect(rows).toHaveLength(navItems.length);
  });

  it("names only global bindings that exist", () => {
    const bound = new Set([
      ...GLOBAL_SHORTCUTS.flatMap((s) => s.keys),
      // The palette is the header's own binding, not resolveKey's.
      "⌘",
      "K",
    ]);
    for (const key of keysUnderHeading(source, "\n## Global\n")) {
      expect(bound.has(key), `${key} is documented as a global shortcut`).toBe(
        true,
      );
    }
  });

  it("names only row bindings the table grid owns", () => {
    const bound = new Set(ROW_SHORTCUTS.flatMap((s) => s.keys));
    for (const key of keysUnderHeading(source, "\n## Inside a table\n")) {
      expect(bound.has(key), `${key} is documented as a row shortcut`).toBe(
        true,
      );
    }
  });
});

/**
 * A phrase that must appear in the palette docs for each Server Action the
 * palette can invoke.
 *
 * Keyed by `CommandActionName`, so the union and this table are held to the
 * same set by the compiler: a verb added to `lib/command-actions.ts` is a type
 * error until it is documented, one removed is a type error until the row
 * goes. The value is what the page has to say about it.
 */
const PALETTE_DOC_PHRASES: Record<CommandActionName, string> = {
  startTunnel: "Cloudflare tunnel",
  stopTunnel: "or stop",
  startPollingAction: "poll mode",
  stopPollingAction: "start/stop poll mode",
  syncAll: "sync real PayPal data",
  switchToSandbox: "switch between Sandbox and offline",
  enterSandboxSnapshot: "browse offline snapshot",
  loadMockData: "reload the sample dataset",
  sandboxCreateOrder: "Create order",
  sandboxFireMockWebhook: "Fire a simulated event",
  runJourneyAction: "Run a journey",
  applyCatalogAction: "apply catalog",
};

describe("command-palette verbs the docs name", () => {
  const source = read(PALETTE_DOC).toLowerCase();

  it("documents every action the palette can run", () => {
    const registered = new Set(COMMAND_ACTION_DEFS.map((def) => def.action));
    for (const [action, phrase] of Object.entries(PALETTE_DOC_PHRASES)) {
      expect(
        registered.has(action as CommandActionName),
        `${action} is documented but no longer in COMMAND_ACTION_DEFS`,
      ).toBe(true);
      expect(
        source.includes(phrase.toLowerCase()),
        `${action}: ${PALETTE_DOC} no longer says "${phrase}"`,
      ).toBe(true);
    }
    for (const action of registered) {
      expect(
        PALETTE_DOC_PHRASES[action],
        `${action} is a palette verb with nothing in ${PALETTE_DOC}`,
      ).toBeDefined();
    }
  });

  it("keeps the documented mode rules true", () => {
    // The rules the palette doc states: offline hides sync and poll mode,
    // and sandbox hides the offline-only journeys.
    const actionsIn = (mode: "offline" | "sandbox") =>
      new Set(commandActionsForMode(mode).map((def) => def.action));

    const offline = actionsIn("offline");
    expect(offline.has("syncAll")).toBe(false);
    expect(offline.has("startPollingAction")).toBe(false);
    expect(offline.has("sandboxFireMockWebhook")).toBe(true);
    expect(offline.has("runJourneyAction")).toBe(true);

    const sandbox = actionsIn("sandbox");
    expect(sandbox.has("runJourneyAction")).toBe(false);
    expect(sandbox.has("applyCatalogAction")).toBe(true);
  });
});

/**
 * The text a UI label has to match: what a surface actually renders.
 *
 * Not "any string literal under `app/` or `components/`" — that haystack
 * answers for prose and data too (the landing page holds `mode: "Tunnel"`,
 * which is a paragraph's subject, not a control), so it would have passed the
 * "Click **Tunnel** in the header" this rule exists to catch (#177). What is
 * collected instead is text in a rendering position: JSX children, a string
 * inside a JSX expression (`{busy ? "Clearing…" : "Load sample data"}`), a
 * text-bearing attribute, and the label-ish fields and bindings registries
 * keep their copy in (`offlineActionLabel`, `{ label: "Payments" }`) — since
 * plenty of real labels are rendered through `{someLabel}`.
 */
const TEXT_ATTRIBUTE: Record<string, true> = {
  "aria-label": true,
  title: true,
  placeholder: true,
  alt: true,
  label: true,
  value: true,
};
const TEXT_PROPERTY = /^(?:label|title|text|cta|heading|verb)s?$/i;
const TEXT_BINDING = /(?:label|title|text|caption|cta|copy)s?$/i;

/**
 * Modules that exist ONLY to hold on-screen copy, where every string literal
 * is by definition text a surface renders. They sit outside `app/` and
 * `components/` because both a Client Component and a Server Action need
 * them, and their exports are named for what the words MEAN rather than the
 * JSX position they land in — so neither the directory filter nor
 * `TEXT_BINDING` would find them, and a doc quoting one would start passing
 * vacuously. Listed by hand: "this file is nothing but copy" is a claim
 * worth costing a line.
 */
const COPY_MODULES = new Set(["lib/mode-copy.ts"]);

/**
 * Every tracked source that can render a label.
 *
 * Filtered by `existsSync` because the population is the INDEX: a file
 * deleted from the working tree but not yet staged is still tracked, and
 * reading it would fail every run mid-removal — including runs that have
 * nothing to do with the file that went.
 */
const UI_SOURCES = [...TRACKED_FILES].filter(
  (file) =>
    (file.startsWith("app/") ||
      file.startsWith("components/") ||
      COPY_MODULES.has(file)) &&
    (file.endsWith(".ts") || file.endsWith(".tsx")) &&
    existsSync(join(ROOT, file)),
);

function renderedText(): Set<string> {
  const found = new Set<string>();
  const add = (text: string) => {
    const collapsed = text.replace(/\s+/g, " ").trim();
    if (collapsed) found.add(collapsed);
  };

  for (const file of UI_SOURCES) {
    const source = ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      false,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    // A label may be one branch of a ternary or one entry of an array, so
    // take every literal under the node that holds the copy.
    const literalsUnder = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node)) add(node.text);
      ts.forEachChild(node, literalsUnder);
    };

    // A copy module has no rendering positions to look for: it is all copy.
    if (COPY_MODULES.has(file)) {
      literalsUnder(source);
      continue;
    }

    const visit = (node: ts.Node): void => {
      if (ts.isJsxText(node)) {
        add(node.text);
      } else if (ts.isJsxExpression(node)) {
        if (node.expression) literalsUnder(node.expression);
      } else if (ts.isJsxAttribute(node) && node.initializer) {
        if (
          ts.isIdentifier(node.name) &&
          TEXT_ATTRIBUTE[node.name.text] === true
        ) {
          literalsUnder(node.initializer);
        }
      } else if (ts.isPropertyAssignment(node)) {
        const name =
          ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
            ? node.name.text
            : "";
        if (TEXT_PROPERTY.test(name)) literalsUnder(node.initializer);
      } else if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name) && TEXT_BINDING.test(node.name.text)) {
          literalsUnder(node.initializer);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  return found;
}

/**
 * A bold span the prose introduces the way you introduce a control — "click
 * **Load sample data**", "the **Sync** button". Deliberately narrow, because
 * bold is also the docs' emphasis: `**Offline**`, `**Real**`, "the UI says
 * **Transaction**" name no control and must not be read as labels. So a span
 * counts only with a cue word before it or a control noun after it, and only
 * when it reads like a label: sentence case, at most four words.
 *
 * The false positives that remain are cued spans that are emphasis anyway —
 * "select **Sandbox**" (an option, not a button), "use **Poll PayPal**" (a
 * menu item). Those are still text a surface renders, so they resolve; a real
 * false positive would be a cued phrase the UI words differently on purpose,
 * and the fix is the same as for a drifted label: say what the button says.
 * Fenced code is skipped — bold is not bold in a code block.
 */
const CONTROL_CUE =
  /\b(?:click|clicking|clicks|press|pressing|presses|tap|hit|choose|select|selects|use|open)\s+(?:the\s+)?$/i;
const CONTROL_NOUN = /^\s+(?:button|toggle|chip)\b/;
const LOOKS_LIKE_LABEL = /^[A-Z][A-Za-z0-9&/'’→…\s-]{0,23}$/;

/**
 * Labels a doc introduces like a control that belong to SOMEONE ELSE'S
 * application, so no surface here can render them and no rename here can fix
 * them. Keyed by label and valued by the reason, as `PATH_ALLOWLIST` is, and
 * audited for staleness the same way: an excuse the docs have stopped needing
 * is the thing the next excuse gets added beside.
 *
 * Kept deliberately small. A PayPal Emulator label that does not resolve is drift, and
 * the fix for that is to say what the button says.
 */
const LABEL_ALLOWLIST: Record<string, string> = {
  "Apps & Credentials":
    "a page of PayPal's developer dashboard, which this repo does not render",
};

function controlLabels(source: string): Array<{ line: number; text: string }> {
  const labels: Array<{ line: number; text: string }> = [];
  let fenced = false;

  source.split("\n").forEach((line, index) => {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;

    for (const match of line.matchAll(/\*\*([^*\n]+)\*\*/g)) {
      const text = (match[1] ?? "").trim();
      const cued =
        CONTROL_CUE.test(line.slice(0, match.index)) ||
        CONTROL_NOUN.test(line.slice(match.index + match[0].length));
      if (!cued) continue;
      if (!LOOKS_LIKE_LABEL.test(text)) continue;
      if (text.split(/\s+/).length > 4) continue;
      labels.push({ line: index + 1, text });
    }
  });

  return labels;
}

/** A control label a doc quotes, and where it quoted it. */
type QuotedLabel = { file: string; line: number; text: string };

/**
 * Every control label a set of documents quotes, tagged with where it was
 * quoted. Taking the sources as an argument rather than reading them is what
 * lets the audit be exercised on seeded prose: a guard whose only input is
 * the working tree can only be checked by editing the working tree.
 */
function quotedLabels(docs: Array<{ file: string; source: string }>) {
  return docs.flatMap(({ file, source }) =>
    controlLabels(source).map((label): QuotedLabel => ({ file, ...label })),
  );
}

/**
 * The decision itself, in ONE place: which quoted labels are drift. A label
 * drifts when no surface renders it and no allowlist entry excuses it, and
 * both the live run and the seeded control below ask this function, because a
 * control that re-implements the rule proves the copy works and says nothing
 * about the rule the audit actually runs.
 */
function driftedLabels(
  quoted: QuotedLabel[],
  rendered: Set<string>,
): QuotedLabel[] {
  return quoted.filter(
    (label) => !rendered.has(label.text) && !(label.text in LABEL_ALLOWLIST),
  );
}

describe("UI labels the docs quote in bold", () => {
  /** Prose, and the labels a reader is entitled to find on a surface. */
  const CASES: Array<[string, string[]]> = [
    [
      "Clicking **Load sample data** in Settings switches…",
      ["Load sample data"],
    ],
    ["…click the **Sync** button to refresh it.", ["Sync"]],
    // Emphasis, not a control: no cue word, no control noun.
    ["PayPal Emulator stores `NULL` and the UI says **Transaction**.", []],
    ["| **Offline** (violet) | No credentials |", []],
    // A cued span that is a whole clause is a lead-in, not a label.
    ["Use **the emulator whenever you can, while offline**.", []],
    // Bold is not bold inside a fence.
    ["```\nClick **Not A Button** here\n```", []],
  ];

  it("reads a control label the way a reader does", () => {
    for (const [source, expected] of CASES) {
      expect(
        controlLabels(source).map((label) => label.text),
        source,
      ).toEqual(expected);
    }
  });

  it("reports the drifted label, not the rendered one and not the allowlisted one", () => {
    // The control the population widening needed (#261), seeded in the
    // direction the escape actually ran: README.md quoted **Load sample
    // data** while the button read **Load mock data**, so that is what this
    // fixture's surface renders. Until the audit read `DOC_FILES` whole, a
    // green run meant either "no label has drifted" or "nobody looked at
    // that file", and the two were indistinguishable from outside.
    //
    // Three documents, because the decision has three answers: a label no
    // surface renders is reported with its file and line, a label a surface
    // renders is not, and a label belonging to another application's UI is
    // excused by `LABEL_ALLOWLIST` rather than by whatever the working tree
    // happens to say today.
    const rendered = new Set(["Load mock data"]);
    const quoted = quotedLabels([
      {
        file: "drifted.md",
        source: "Clicking **Load sample data** in Settings switches…",
      },
      {
        file: "current.md",
        source: "Clicking **Load mock data** in Settings switches…",
      },
      {
        file: "external.md",
        source: "Select **Apps & Credentials** in PayPal's dashboard",
      },
    ]);

    expect(
      quoted.map((label) => label.text),
      "the seeded prose reached the audit",
    ).toEqual(["Load sample data", "Load mock data", "Apps & Credentials"]);
    expect(driftedLabels(quoted, rendered)).toEqual([
      { file: "drifted.md", line: 1, text: "Load sample data" },
    ]);
  });

  // An explicit timeout, because this test's cost is CPU, not waiting:
  // `renderedText()` parses and walks every file in `UI_SOURCES` with the
  // TypeScript compiler. Measured on an M4 Pro: about 200ms alone, about
  // 500ms under coverage instrumentation, 629ms to 1974ms across 20 full
  // `npm run test:unit` runs with other suites sharing the CPU, and 5771ms
  // once inside a full `COVERAGE=1` run on a loaded machine, which tripped
  // vitest's default 5s and failed a commit that changed one PNG (#656).
  // The test is synchronous, and vitest checks the budget only after a
  // synchronous test returns (`withTimeout` in the runner Vitest 5 bundles,
  // `node_modules/vitest/dist/chunks/run.*.js`), so this cannot stop a
  // hang; it only decides how slow a finished parse may be
  // before it fails the run. 30s is about 15x the worst full-run time and
  // 5x the outlier, so a time past it points at a regression, not load.
  // The parse has one caller, so caching it would save nothing.
  it("every label a doc quotes is text the app renders", () => {
    const rendered = renderedText();
    // The population is the one `DOC_FILES` declares, repo docs included.
    // This read `app/docs/**` alone until #261, so the file most
    // contributors open first was the one file never checked, and
    // README.md:92 quoted a button that did not exist through three issues
    // that each went green.
    const quoted = quotedLabels(
      DOC_FILES.map((file) => ({ file, source: read(file) })),
    );

    // A matcher that finds nothing passes vacuously, so hold both inputs.
    expect(
      quoted.length,
      "no bold label found in the docs at all",
    ).toBeGreaterThan(8);
    expect(rendered.size, "no rendered text collected").toBeGreaterThan(200);
    expect(
      quoted.map((label) => label.file),
      "README.md contributes no audited label: either the population " +
        "narrowed back to app/docs (#261) or the README stopped naming " +
        "controls in bold",
    ).toContain("README.md");

    const drifted = driftedLabels(quoted, rendered).map(
      (label) =>
        `${label.file}:${label.line}: **${label.text}** is on no surface`,
    );
    expect(drifted, drifted.join("\n")).toEqual([]);
  }, 30_000);

  it("carries no allowlist entry the docs have stopped quoting", () => {
    // Same reasoning as the path allowlist: an entry the docs no longer name
    // excuses nothing, and it is what the next entry gets added beside.
    const quoted = new Set(
      quotedLabels(DOC_FILES.map((file) => ({ file, source: read(file) }))).map(
        (label) => label.text,
      ),
    );

    const stale = Object.keys(LABEL_ALLOWLIST).filter(
      (label) => !quoted.has(label),
    );

    expect(
      stale,
      `allowlisted but no longer quoted by any doc: ${stale.join(", ")}`,
    ).toEqual([]);
  });
});

/**
 * The house voice bans the em dash (U+2014) and the en dash (U+2013) in
 * anything a reader reads, docs prose included (#473). README.md alone
 * carried 141 of them before this guard, which is what remembering the
 * rule produced.
 *
 * Three things are not prose and are skipped:
 * - fenced code. A dash in a shell comment, a sample payload or a tree
 *   diagram is bytes a reader copies; rewriting it could change what the
 *   sample means, and code comments are exempt from the rule anyway;
 * - an inline code span, for the same reason: a quoted sample value such
 *   as a seeded plan name is bytes a spec may assert exactly;
 * - the block `next dev` writes into AGENTS.md between its own markers
 *   (`node_modules/next/dist/server/lib/generate-agent-files.js`). Editing
 *   it only makes the next dev server rewrite it.
 */
const NEXT_AGENT_BLOCK = {
  start: "<!-- BEGIN:nextjs-agent-rules -->",
  end: "<!-- END:nextjs-agent-rules -->",
};

function bannedDashes(source: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = [];
  let fenced = false;
  let generated = false;

  source.split("\n").forEach((line, index) => {
    if (line.trim() === NEXT_AGENT_BLOCK.start) generated = true;
    if (line.trim() === NEXT_AGENT_BLOCK.end) generated = false;
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      return;
    }
    if (fenced || generated) return;
    if (/[\u2013\u2014]/.test(line.replace(/`[^`]*`/g, "")))
      found.push({ line: index + 1, text: line });
  });

  return found;
}

describe("dashes the docs write in prose", () => {
  /** Source, and the lines a reader would find a banned dash on. */
  const CASES: Array<[string, number[]]> = [
    ["PayPal Emulator is local \u2014 nothing is deployed.", [1]],
    ["Clamped 2000\u201360000.", [1]],
    ["Clamped 2000 to 60000, a hyphen-joined word is fine.", []],
    // A code span quotes sample bytes; the prose around it is still checked.
    ["The seeded plan is `Pro \u2014 Monthly`, not a dash in prose.", []],
    ["The plan `Pro \u2014 Monthly` \u2014 seeded.", [1]],
    // A fence is sample bytes, and the line after it is prose again.
    [
      "```bash\nnpm run dev # local \u2014 no credentials\n```\nOK \u2014 no.",
      [4],
    ],
    [
      `${NEXT_AGENT_BLOCK.start}\nNext's own copy \u2014 regenerated.\n${NEXT_AGENT_BLOCK.end}\nOurs \u2014 not.`,
      [4],
    ],
    // An HTML comment is not exempt: an issue template's `<!-- -->` hint is
    // what GitHub pre-fills the editor with, so the reporter reads it.
    ["<!-- sandbox / live \u2014 the badge in the footer -->", [1]],
  ];

  it("finds a dash in prose and nowhere else", () => {
    for (const [source, expected] of CASES) {
      expect(
        bannedDashes(source).map((hit) => hit.line),
        source,
      ).toEqual(expected);
    }
  });

  it("no doc uses an em dash or an en dash outside code", () => {
    const hits = DOC_FILES.flatMap((file) =>
      bannedDashes(read(file)).map(
        ({ line, text }) => `${file}:${line}: ${text.trim().slice(0, 100)}`,
      ),
    );

    expect(
      hits,
      "use a colon, a full stop, a comma or a word instead:\n" +
        hits.join("\n"),
    ).toEqual([]);
  });
});

/**
 * An archify spec (`*.architecture.json`, anywhere in the tree, as
 * `check:docs` reads them) is the source of a rendered diagram: its labels
 * become the frame labels, `<title>` tooltips and `aria-label`s of the HTML
 * beside it (#745). JSON has no comments, so every line is checked, and a
 * `\u2014` escape counts the same as the character it decodes to.
 *
 * The rendered HTML is not read. Its labels come from the spec, and the
 * other dashes in it are archify's own stylesheet and viewer script, which
 * every regeneration writes again byte for byte.
 */
const ARCHITECTURE_SPECS = [...TRACKED_FILES].filter(
  (f) => f.endsWith(".architecture.json") && existsSync(join(ROOT, f)),
);
const JSON_DASH = /[\u2013\u2014]|\\u201[34]/i;

function jsonDashes(source: string): Array<{ line: number; text: string }> {
  return source
    .split("\n")
    .flatMap((text, index) =>
      JSON_DASH.test(text) ? [{ line: index + 1, text }] : [],
    );
}

describe("dashes an architecture diagram renders", () => {
  it("finds a dash written verbatim or as a JSON escape, and not a hyphen", () => {
    const source = [
      "{",
      '  "label": "Developer workstation \u2014 loopback only",',
      '  "label": "Public ingress \\u2014 tunnel POST only",',
      '  "note": "5\\u20136 retries",',
      '  "label": "loopback-only PayPal Emulator: registered tunnel POST only"',
      "}",
    ].join("\n");
    expect(jsonDashes(source).map((hit) => hit.line)).toEqual([2, 3, 4]);
  });

  it("no architecture spec carries an em dash or an en dash", () => {
    // A list that matches nothing passes vacuously, so hold the input too.
    expect(ARCHITECTURE_SPECS).toContain(
      "docs/architecture/paypal-emulator-runtime.architecture.json",
    );
    const hits = ARCHITECTURE_SPECS.flatMap((file) =>
      jsonDashes(read(file)).map(
        ({ line, text }) => `${file}:${line}: ${text.trim().slice(0, 100)}`,
      ),
    );

    expect(
      hits,
      "use a colon, a full stop, a comma or a word instead, then regenerate " +
        "the diagram (CONTRIBUTING.md, Architecture diagram citations):\n" +
        hits.join("\n"),
    ).toEqual([]);
  });
});

/**
 * No doc hands a reader a command that removes PayPal Emulator's data directory
 * wholesale (#902). README.md's reset advice was `rm -rf .paypal-emulator`, and that
 * directory also holds state.json, which is every stored sandbox credential,
 * plus every environment's database, including subscribers that only ever
 * arrived by webhook and cannot be fetched again. The error boundaries were
 * cured of the same advice in #845; this is the docs half.
 *
 * What a doc names instead is Reset all data in Settings, or one
 * environment's files (`offline.db`, `sandbox.<profileId>.db` and their
 * `-wal` and `-shm` sidecars), so a path INSIDE the directory is fine. So is
 * `.paypal-emulator-e2e/`, which is the suite's disposable data and a different
 * directory. What counts as the directory: `.paypal-emulator` itself, its contents
 * (`.paypal-emulator/*`, `.paypal-emulator/.`), and `state.json` inside it, alone or in a
 * brace list, because that file IS the credentials. `$PAYPAL_EMULATOR_DATA_DIR` is
 * the same directory moved, so it counts in every shell spelling, the
 * `${PAYPAL_EMULATOR_DATA_DIR:-.paypal-emulator}` default included. Flags are optional and may
 * be long (`--recursive`); the operands before the directory may not cross
 * a shell separator, so `rm -rf .next && cd .paypal-emulator` is not a removal.
 */
const DATA_DIR_REMOVAL =
  /\brm\s+(?:--?[a-zA-Z][a-zA-Z-]*\s+)*(?:(?![;&|])\S+\s+)*?["']?(?:(?:\.\/)?\.paypal-emulator|\$\{?PAYPAL_EMULATOR_DATA_DIR(?::-[^}\s"']*)?\}?)(?:\/(?:\*{1,2}|\.|state\.json\*?|\{[^}\s]*\bstate\.json\b[^}\s]*\}))?\/?["']?(?=$|[\s;&|)`])/;

function dataDirRemovals(
  source: string,
): Array<{ line: number; text: string }> {
  return source
    .split("\n")
    .flatMap((text, index) =>
      DATA_DIR_REMOVAL.test(text) ? [{ line: index + 1, text }] : [],
    );
}

describe("commands that delete the whole data directory", () => {
  it("finds the directory, its contents and state.json, and not one environment's files", () => {
    const CASES: Array<[string, boolean]> = [
      ["rm -rf .paypal-emulator", true],
      ["rm -rf .paypal-emulator/", true],
      ["rm -r -f ./.paypal-emulator && npm run dev", true],
      ["rm -rf .next .paypal-emulator", true],
      ['rm -rf "$PAYPAL_EMULATOR_DATA_DIR"', true],
      ["rm -rf ${PAYPAL_EMULATOR_DATA_DIR}/", true],
      ['rm -rf "${PAYPAL_EMULATOR_DATA_DIR:-.paypal-emulator}"', true],
      ["rm -rf .paypal-emulator/*", true],
      ["rm -rf .paypal-emulator/**", true],
      ["rm -rf .paypal-emulator/.", true],
      ["rm --recursive --force .paypal-emulator", true],
      ["rm .paypal-emulator/state.json", true],
      ["rm -f .paypal-emulator/state.json*", true],
      ["rm -f .paypal-emulator/{offline.db,state.json}", true],
      ["To reset: `rm -rf .paypal-emulator`, then sync.", true],
      [
        "rm .paypal-emulator/offline.db .paypal-emulator/offline.db-wal .paypal-emulator/offline.db-shm",
        false,
      ],
      ["rm -f .paypal-emulator/sandbox.<profileId>.db*", false],
      [
        "rm -f .paypal-emulator/{offline.db,offline.db-wal,offline.db-shm}",
        false,
      ],
      ["rm -rf .next && cd .paypal-emulator", false],
      ["rm -rf .paypal-emulator-e2e/offline", false],
      ["rm -rf .paypal-emulator-e2e", false],
      ["Do not delete the whole data directory (`.paypal-emulator/`).", false],
    ];
    for (const [source, expected] of CASES) {
      expect(dataDirRemovals(source).length > 0, source).toBe(expected);
    }
  });

  it("no doc tells a reader to delete .paypal-emulator/ wholesale", () => {
    const hits = DOC_FILES.flatMap((file) =>
      dataDirRemovals(read(file)).map(
        ({ line, text }) => `${file}:${line}: ${text.trim().slice(0, 100)}`,
      ),
    );

    expect(
      hits,
      "that directory holds state.json, the stored sandbox credentials: " +
        "name Reset all data in Settings, or one environment's database " +
        "files (/docs/modes, Reset all data):\n" +
        hits.join("\n"),
    ).toEqual([]);
  });
});

describe("the docs index", () => {
  it("links every docs page, so the nav is not the only way in", () => {
    const linked = new Set(
      [...read("app/docs/page.mdx").matchAll(/\]\((\/docs\/[\w/-]+)\)/g)].map(
        (match) => match[1],
      ),
    );
    const pages = [...TRACKED_FILES]
      .filter(
        (file) =>
          file.startsWith("app/docs/") &&
          file.endsWith("/page.mdx") &&
          file !== "app/docs/page.mdx",
      )
      .map((file) => `/${file.slice("app/".length, -"/page.mdx".length)}`);

    expect(pages.length, "no docs pages found").toBeGreaterThan(10);
    const unreachable = pages.filter((route) => !linked.has(route));
    expect(
      unreachable,
      `${unreachable.join(", ")}: reachable only from the docs nav`,
    ).toEqual([]);
  });
});

/**
 * Sentences the docs quote back to the reader, verbatim, in a code span.
 *
 * `ADD_SANDBOX_HINT` is one definition precisely because the place it names
 * MOVES: Phase 4 adds the header "+" and flips it, and fourteen copies of
 * "+ in the header" outliving the phase they belonged to is what made it a
 * constant. Every module composes it now — and then a doc quotes the
 * finished sentence as a literal, because an MDX code span cannot
 * interpolate an import.
 *
 * That literal is the one copy nothing tells you about. The tests that quote
 * the same sentence fail the moment the constant changes; the doc just goes
 * quietly wrong, and a reader matching PayPal Emulator's error message against the
 * troubleshooting list finds neither. So the copy is checked here instead of
 * composed away: a doc may quote the sentence, but only the sentence the
 * code actually produces.
 */
const QUOTED_MESSAGES = [
  `No sandbox credentials: add a sandbox ${ADD_SANDBOX_HINT}.`,
];

describe("messages the docs quote in a code span", () => {
  it("quotes the sentence the code produces, not a copy that has drifted", () => {
    const drifted: string[] = [];
    /** Every message a doc really did quote: a guard nothing matches guards nothing. */
    const quoted: string[] = [];

    for (const file of DOC_FILES) {
      for (const { line, text } of codeSpans(read(file))) {
        for (const message of QUOTED_MESSAGES) {
          // Keyed on the half before the colon — the part that names the
          // failure rather than the fix — so a span quoting this message with
          // the WRONG place is caught instead of skipped as unrelated.
          const stem = message.slice(0, message.indexOf(":") + 1);
          if (!text.startsWith(stem)) continue;
          if (text === message) {
            quoted.push(message);
            continue;
          }
          drifted.push(
            `${file}:${line}: quotes "${text}", code says "${message}"`,
          );
        }
      }
    }

    expect(drifted, drifted.join("\n")).toEqual([]);
    for (const message of QUOTED_MESSAGES) {
      expect(quoted, `no doc quotes "${message}" any more`).toContain(message);
    }
  });
});
