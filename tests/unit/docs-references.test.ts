import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COMMAND_ACTION_DEFS,
  commandActionsForMode,
  type CommandActionName,
} from "@/lib/command-actions";
import { navItems, navItemForShortcut } from "@/components/layout/nav-items";
import { GLOBAL_SHORTCUTS, ROW_SHORTCUTS } from "@/lib/use-key-sequence";

/**
 * The two drift guards `check:docs` cannot express (#145).
 *
 * `scripts/check-docs.mjs` checks links, routes, anchors, env vars and
 * placeholders — everything addressable by a path or a URL. What it cannot see
 * is a claim written as prose about a MODULE or a BINDING: a `lib/emulator/
 * handlers.ts` that has been split, a `g s → Sandbox` row for a page now
 * called Test Lab, a palette verb that was deleted. The #9 splits moved
 * sandbox-client.tsx, webhooks-client.tsx, header.tsx, catalog-editor.tsx and
 * handlers.ts, and nothing failed.
 *
 * So: every file path a doc writes in backticks has to exist in `git
 * ls-files`, and every shortcut and palette verb a doc names has to exist in
 * the registry that serves it. Both read the docs as text on purpose — the
 * point is to catch the copy, not the code.
 */

const ROOT = resolve(__dirname, "../..");

/** Everything git tracks, which is the only definition of "exists" here. */
const TRACKED_FILES = new Set(
  execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .filter(Boolean),
);

/** Repo docs plus every in-app docs page. */
const DOC_FILES = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "AGENTS.md",
  "CLAUDE.md",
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
 * creates, say. Empty today: every path resolves, patterns included.
 */
const PATH_ALLOWLIST: Record<string, string> = {};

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
 * `.studio/offline.db` — runtime data, gitignored, and never in `ls-files`.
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

  it("reads the docs it claims to: the doc list is not empty and covers app/docs", () => {
    // A regex that matches nothing passes vacuously, so hold the inputs too.
    expect(DOC_FILES).toContain("README.md");
    expect(DOC_FILES.filter((f) => f.startsWith("app/docs/")).length).toBe(
      [...TRACKED_FILES].filter(
        (f) => f.startsWith("app/docs/") && f.endsWith(".mdx"),
      ).length,
    );
    expect(
      DOC_FILES.every((file) => existsSync(join(ROOT, file))),
      "a doc surface named here no longer exists",
    ).toBe(true);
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
    // "Offline hides sync and poll mode … Sandbox and live hide the
    // offline-only journeys … Apply catalog is not offered in live."
    const actionsIn = (mode: "offline" | "sandbox" | "live") =>
      new Set(commandActionsForMode(mode).map((def) => def.action));

    const offline = actionsIn("offline");
    expect(offline.has("syncAll")).toBe(false);
    expect(offline.has("startPollingAction")).toBe(false);
    expect(offline.has("sandboxFireMockWebhook")).toBe(true);
    expect(offline.has("runJourneyAction")).toBe(true);

    for (const mode of ["sandbox", "live"] as const) {
      expect(actionsIn(mode).has("runJourneyAction"), mode).toBe(false);
    }
    expect(actionsIn("live").has("applyCatalogAction")).toBe(false);
    expect(actionsIn("sandbox").has("applyCatalogAction")).toBe(true);
  });
});
