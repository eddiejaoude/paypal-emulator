/**
 * The Settings page's `?tab=` contract (app/dashboard/settings/tabs.ts).
 *
 * The tab ids are public URL surface — a bookmark, the header's chaos chip,
 * the docs and ~20 e2e specs all name one — so they are retyped here rather
 * than derived from the module under test: a test that read its expectations
 * out of `SETTINGS_TABS` would keep passing through the rename that broke
 * every one of those links.
 *
 * The resolver's job is to never be the reason a page fails to render. What
 * that means in each odd shape the URL can take is what this pins.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS_TAB,
  SECTION_TAB,
  SETTINGS_TABS,
  resolveSettingsTab,
} from "@/app/dashboard/settings/tabs";

describe("the Settings tab list", () => {
  it("is the four ids the URLs, the docs and the specs name, in order", () => {
    expect(SETTINGS_TABS.map((t) => t.id)).toEqual([
      "sandbox",
      "webhooks",
      "testing",
      "maintenance",
    ]);
    expect(SETTINGS_TABS.map((t) => t.label)).toEqual([
      "Sandbox",
      "Webhooks & sync",
      "Testing",
      "Maintenance",
    ]);
  });

  it("opens on Sandbox, which is where a bare /dashboard/settings lands", () => {
    expect(DEFAULT_SETTINGS_TAB).toBe("sandbox");
    expect(SETTINGS_TABS[0]?.id).toBe(DEFAULT_SETTINGS_TAB);
  });
});

describe("resolveSettingsTab", () => {
  it("resolves each id to itself", () => {
    for (const { id } of SETTINGS_TABS) expect(resolveSettingsTab(id)).toBe(id);
  });

  it("falls back to the default rather than failing, whatever arrives", () => {
    // Every one of these reaches the page in the wild: no parameter at all, a
    // hand-typed or stale name, `?tab=` with nothing after it, and the array
    // Next hands over for a repeated parameter. A throw or an empty render
    // would be a worse answer than the first tab.
    expect(resolveSettingsTab(undefined)).toBe("sandbox");
    expect(resolveSettingsTab("nonsense")).toBe("sandbox");
    expect(resolveSettingsTab("")).toBe("sandbox");
    expect(resolveSettingsTab([])).toBe("sandbox");
    // Case matters: the ids are URL surface, not a fuzzy match.
    expect(resolveSettingsTab("Testing")).toBe("sandbox");
  });

  it("takes the first value of a repeated parameter", () => {
    expect(resolveSettingsTab(["testing", "webhooks"])).toBe("testing");
    expect(resolveSettingsTab(["nonsense", "testing"])).toBe("sandbox");
  });
});

describe("SECTION_TAB", () => {
  it("sends the #chaos deep link to the tab that mounts Chaos", () => {
    // The header's chaos chip has linked to /dashboard/settings#chaos since
    // before this page had tabs, and a hash never reaches the server — so
    // this map is what stops an old bookmark landing on a tab that does not
    // render the section it named.
    expect(SECTION_TAB.chaos).toBe("testing");
  });

  it("maps every anchor it lists to a tab that exists", () => {
    const ids = SETTINGS_TABS.map((t) => t.id);
    for (const [anchor, tab] of Object.entries(SECTION_TAB)) {
      expect(ids, `#${anchor} points at ${tab}`).toContain(tab);
    }
  });
});
