/**
 * `components/dashboard/settings-tabs` — the hash fallback.
 *
 * `/dashboard/settings#chaos` is an old bookmark and the header chip's
 * historical href. A hash never reaches the server, so the page resolves to
 * the default tab and this effect is what re-selects the tab that owns the
 * anchor. Everything it does is driven by a string the user controls, and two
 * of those strings used to break the page:
 *
 *   • `#%` — the fragment was `decodeURIComponent`d, which throws URIError on
 *     a bad escape. Inside an effect that throw reaches
 *     app/dashboard/error.tsx, so Settings rendered "went wrong loading this
 *     page" with no tabs at all for a URL that worked before the tabs did.
 *   • `#constructor` — the anchor indexed a plain object, so `Object.prototype`
 *     answered and `router.replace` wrote
 *     `?tab=function Object() { [native code] }` into the address bar.
 *
 * `useRouter` is the seam: selecting the owning tab IS `router.replace`, so
 * asserting the call (and its absence) is asserting the contract. The
 * component is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { SettingsTabs } from "@/components/dashboard/settings-tabs";
import type { SettingsTabId } from "@/app/dashboard/settings/tabs";

const router = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

/** jsdom implements no scrolling at all, and the effect scrolls on a hit. */
const scrollIntoView = vi.fn();

beforeEach(() => {
  router.replace.mockClear();
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
  window.location.hash = "";
});

afterEach(() => {
  window.location.hash = "";
});

function mount(
  hash: string,
  over: {
    selected?: SettingsTabId;
    explicit?: boolean;
    query?: string;
    /** The `id` the mounted panel's section carries. */
    section?: string;
  } = {},
) {
  // Assigned before render, the way a cold load arrives: the fragment is on
  // the URL when the effect first runs.
  window.location.hash = hash;
  return render(
    <SettingsTabs
      selected={over.selected ?? "sandbox"}
      explicit={over.explicit ?? false}
      query={over.query ?? ""}
    >
      <section id={over.section ?? "panel"}>panel content</section>
    </SettingsTabs>,
  );
}

describe("the Settings tablist", () => {
  it("renders every tab, and marks the selected one", () => {
    mount("", { selected: "testing" });

    expect(screen.getAllByRole("tab")).toHaveLength(4);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Testing",
    );
  });
});

describe("the hash fallback", () => {
  it("selects the tab that owns the anchor", () => {
    mount("#chaos");

    expect(router.replace).toHaveBeenCalledWith(
      "/dashboard/settings?tab=testing#chaos",
      { scroll: false },
    );
  });

  it("keeps the rest of the query string when it re-selects", () => {
    mount("#danger-zone", { query: "keep=me" });

    expect(router.replace).toHaveBeenCalledWith(
      "/dashboard/settings?tab=maintenance&keep=me#danger-zone",
      { scroll: false },
    );
  });

  it("only scrolls once the owning tab is the one showing", () => {
    mount("#chaos", { selected: "testing", section: "chaos" });

    expect(router.replace).not.toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("leaves an explicitly chosen tab alone", () => {
    mount("#chaos", { explicit: true });

    expect(router.replace).not.toHaveBeenCalled();
  });

  it("compares a malformed fragment rather than decoding it", () => {
    // Each of these throws URIError in `decodeURIComponent`. The anchors are
    // ASCII ids, so there is nothing to decode and nothing to throw: the
    // fragment names no section, and naming no section is a no-op.
    for (const hash of ["#%", "#%E0%A4%A", "#chaos%", "#%zz"]) {
      const view = mount(hash);
      expect(screen.getAllByRole("tab")).toHaveLength(4);
      expect(router.replace, hash).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("treats an Object.prototype member as no section at all", () => {
    // A plain-object lookup answers every one of these with an inherited
    // value, which then reached `router.replace` as if it were a tab id.
    for (const hash of [
      "#constructor",
      "#__proto__",
      "#toString",
      "#hasOwnProperty",
      "#valueOf",
    ]) {
      const view = mount(hash);
      expect(router.replace, hash).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("ignores an empty or unknown fragment", () => {
    for (const hash of ["", "#", "#nothing-here"]) {
      const view = mount(hash);
      expect(router.replace, hash).not.toHaveBeenCalled();
      expect(scrollIntoView, hash).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});
