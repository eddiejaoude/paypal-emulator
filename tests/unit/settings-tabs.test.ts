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
  SETTINGS_SECTIONS,
  SETTINGS_TABS,
  resolveSettingsTab,
  settingsTabLabel,
  tabForAnchor,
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

  it("names each tab the way the tablist does", () => {
    expect(settingsTabLabel("webhooks")).toBe("Webhooks & sync");
    for (const { id, label } of SETTINGS_TABS) {
      expect(settingsTabLabel(id)).toBe(label);
    }
  });
});

describe("resolveSettingsTab", () => {
  it("resolves each id to itself, and reports that the URL chose it", () => {
    for (const { id } of SETTINGS_TABS) {
      expect(resolveSettingsTab(id)).toEqual({ tab: id, chosen: true });
    }
  });

  it("falls back to the default rather than failing, whatever arrives", () => {
    // Every one of these reaches the page in the wild: no parameter at all, a
    // hand-typed or stale name, `?tab=` with nothing after it, and the array
    // Next hands over for a repeated parameter. A throw or an empty render
    // would be a worse answer than the first tab.
    for (const raw of [undefined, "nonsense", "", [], ["nope"]]) {
      expect(resolveSettingsTab(raw).tab).toBe("sandbox");
    }
    // Case matters: the ids are URL surface, not a fuzzy match.
    expect(resolveSettingsTab("Testing").tab).toBe("sandbox");
  });

  it("reports `chosen: false` for a value that matched no tab", () => {
    // What the hash fallback reads. `?tab=nonsense#chaos` chose no tab, so
    // the anchor is still the most specific thing on the URL — deriving
    // "the user decided" from the parameter merely being present sent that
    // URL to Sandbox with Chaos mounted nowhere.
    for (const raw of [undefined, "nonsense", "", "Testing", [], ["nope"]]) {
      expect(resolveSettingsTab(raw).chosen).toBe(false);
    }
  });

  it("takes the first value of a repeated parameter", () => {
    expect(resolveSettingsTab(["testing", "webhooks"])).toEqual({
      tab: "testing",
      chosen: true,
    });
    expect(resolveSettingsTab(["nonsense", "testing"])).toEqual({
      tab: "sandbox",
      chosen: false,
    });
  });
});

describe("tabForAnchor", () => {
  it("sends the #chaos deep link to the tab that mounts Chaos", () => {
    // The header's chaos chip has linked to /dashboard/settings#chaos since
    // before this page had tabs, and a hash never reaches the server — so
    // this is what stops an old bookmark landing on a tab that does not
    // render the section it named.
    expect(tabForAnchor("chaos")).toBe("testing");
  });

  it("answers for every section the page lists", () => {
    const ids = SETTINGS_TABS.map((t) => t.id);
    for (const section of SETTINGS_SECTIONS) {
      expect(ids, `#${section.anchor} points at ${section.tab}`).toContain(
        tabForAnchor(section.anchor),
      );
    }
  });

  it("answers nothing for a fragment no section claims", () => {
    for (const anchor of ["", "nothing-here", "Chaos", "chaos "]) {
      expect(tabForAnchor(anchor), anchor).toBeUndefined();
    }
  });

  it("answers nothing for an Object.prototype member", () => {
    // This result is fed to `router.replace`. A plain-object lookup answered
    // `constructor` with `Object.prototype.constructor`, which put
    // `?tab=function Object() { [native code] }` in the address bar;
    // `__proto__` put `?tab=[object Object]` there.
    for (const anchor of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "valueOf",
      "isPrototypeOf",
    ]) {
      expect(tabForAnchor(anchor), anchor).toBeUndefined();
    }
  });

  it("keeps a raw fragment raw — a malformed one is not decoded", () => {
    // `decodeURIComponent` threw URIError on each of these, and the caller
    // runs inside an effect, so the throw replaced the whole Settings page
    // with the dashboard error boundary. The anchors are ASCII ids, so a
    // percent sign simply names no section.
    for (const anchor of ["%", "%E0%A4%A", "chaos%", "%63haos"]) {
      expect(tabForAnchor(anchor), anchor).toBeUndefined();
    }
  });
});

describe("the section table", () => {
  it("gives every section a unique anchor", () => {
    // The anchors are URL surface (`?tab=…#anchor` from ⌘K and from any
    // bookmark), and a duplicate would make one of them unreachable.
    const anchors = SETTINGS_SECTIONS.map((s) => s.anchor);
    expect(new Set(anchors).size).toBe(anchors.length);
  });

  it("covers all four tabs", () => {
    // A tab with no listed section is a panel ⌘K cannot reach at all, which
    // is the gap the tabs created: find-in-page only sees the mounted one.
    for (const { id } of SETTINGS_TABS) {
      expect(
        SETTINGS_SECTIONS.some((s) => s.tab === id),
        `no section is listed for ${id}`,
      ).toBe(true);
    }
  });

  it("answers the words a developer actually types", () => {
    // The palette matches on label + keywords, so these are the queries the
    // review found returning zero rows about Settings.
    for (const query of ["reset", "chaos", "forward", "cassette", "token"]) {
      const found = SETTINGS_SECTIONS.filter((s) =>
        `${s.label} ${s.keywords}`.toLowerCase().includes(query),
      );
      expect(found, query).not.toHaveLength(0);
    }
  });
});
