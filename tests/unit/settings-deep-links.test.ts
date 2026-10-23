import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SETTINGS_SECTIONS,
  SETTINGS_TABS,
  tabForAnchor,
} from "@/app/dashboard/settings/tabs";

/**
 * Every deep link into Settings names a section that exists, on the tab that
 * mounts it (#1053).
 *
 * The Sandboxes empty state shipped pointing at an anchor no element on
 * Settings carries: the link opened the right tab and scrolled to nothing,
 * and nothing failed, because a fragment that matches no id is not an error
 * anywhere in the browser. The anchors are a table
 * (app/dashboard/settings/tabs.ts, SETTINGS_SECTIONS), so the link and the
 * page can both be held to it: every `/dashboard/settings…#anchor` written
 * in the source, the docs or the specs has to name an entry in that table,
 * with the `?tab=` the table says mounts it, and every entry has to be an
 * `id` the Settings page actually renders.
 */

const ROOT = join(__dirname, "..", "..");

/** Where a link a developer can follow is written down. */
const ROOTS = ["app", "components", "lib", "e2e"];
const EXTENSIONS = [".ts", ".tsx", ".mdx", ".md"];
const EXTRA_FILES = ["README.md", "CONTRIBUTING.md"];

/** The page that renders every section the table lists. */
const SETTINGS_PAGE = join(ROOT, "app", "dashboard", "settings", "page.tsx");

/**
 * A Settings URL that carries a fragment. The `?tab=` is optional because a
 * bare `/dashboard/settings#chaos` is a real, supported link (the hash
 * fallback in components/dashboard/settings-tabs.tsx resolves it).
 */
const DEEP_LINK =
  /\/dashboard\/settings(?:\?tab=([A-Za-z0-9_-]*))?#([A-Za-z0-9_-]*)/g;

interface DeepLink {
  where: string;
  tab: string | undefined;
  anchor: string;
}

function sourceFiles(): string[] {
  const walked = ROOTS.flatMap((dir) =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((entry) => EXTENSIONS.some((ext) => entry.endsWith(ext)))
      .map((entry) => join(ROOT, dir, entry)),
  );
  return [...walked, ...EXTRA_FILES.map((file) => join(ROOT, file))];
}

function deepLinks(): DeepLink[] {
  return sourceFiles().flatMap((file) => {
    const lines = readFileSync(file, "utf8").split("\n");
    return lines.flatMap((text, i) =>
      [...text.matchAll(DEEP_LINK)].map((match) => ({
        where: `${relative(ROOT, file)}:${i + 1}`,
        tab: match[1],
        // The fragment group is not optional, so it is always a string.
        anchor: match[2] ?? "",
      })),
    );
  });
}

const LINKS = deepLinks();
const ANCHORS: readonly string[] = SETTINGS_SECTIONS.map((s) => s.anchor);

describe("deep links into Settings", () => {
  it("finds the links it is guarding", () => {
    // A pattern that stopped matching would pass every case below by
    // checking nothing, so the shared hrefs the dashboard links through are
    // named: ADD_SANDBOX_APP_HREF (the Sandboxes empty state, the
    // first-session card and Health's credential fixes) and
    // FORWARD_TARGET_HREF, both in lib/mode-copy.ts.
    const modeCopy = LINKS.filter((link) =>
      link.where.startsWith(`${join("lib", "mode-copy.ts")}:`),
    ).map(({ tab, anchor }) => ({ tab, anchor }));
    expect(modeCopy).toContainEqual({
      tab: "sandbox",
      anchor: "sandbox-profiles",
    });
    expect(modeCopy).toContainEqual({
      tab: "webhooks",
      anchor: "forward-target",
    });
  });

  it("name an anchor the section table lists", () => {
    const unknown = LINKS.filter((link) => !ANCHORS.includes(link.anchor)).map(
      (link) => `${link.where} #${link.anchor}`,
    );
    expect(unknown, `known anchors: ${ANCHORS.join(", ")}`).toEqual([]);
  });

  it("name the tab that mounts the anchor", () => {
    // `?tab=sandbox#chaos` would render the Sandbox panel, where #chaos is
    // not mounted: the server picks the panel from `?tab=` alone, and the
    // hash fallback only runs when `?tab=` chose nothing.
    const tabs: readonly string[] = SETTINGS_TABS.map((t) => t.id);
    const wrong = LINKS.filter(
      (link) =>
        link.tab !== undefined &&
        ANCHORS.includes(link.anchor) &&
        (!tabs.includes(link.tab) || tabForAnchor(link.anchor) !== link.tab),
    ).map(
      (link) =>
        `${link.where} ?tab=${link.tab}#${link.anchor}, mounted on ${tabForAnchor(link.anchor)}`,
    );
    expect(wrong).toEqual([]);
  });
});

describe("the section table", () => {
  it("lists only ids the Settings page renders", () => {
    // The other half of the chain: a link that matches the table still
    // scrolls to nothing if the page dropped or renamed the section's `id`.
    const page = readFileSync(SETTINGS_PAGE, "utf8");
    const missing = ANCHORS.filter(
      (anchor) => !page.includes(`id="${anchor}"`),
    );
    expect(missing).toEqual([]);
  });
});
