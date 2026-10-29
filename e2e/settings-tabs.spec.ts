import type { Page } from "@playwright/test";
import { MODE_LABEL } from "@/lib/mode-copy";
import { test, expect } from "./support/coverage-fixture";
import { waitForSoftNavigation } from "./support/navigation";
import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TABS,
  setChaos,
  settingsUrl,
  type SettingsTabId,
} from "./support/settings";

/**
 * The Settings page's tabs (app/dashboard/settings/tabs.ts).
 *
 * Ten sections in two columns put 3157px of content in the narrow column and
 * 417px in the wide one, so the page scrolled for eight screens. Four tabs
 * fix that, and the selection lives in `?tab=` rather than in client state —
 * which is what everything below is about, because a tab kept in state would
 * still LOOK right while failing every one of these: a link a developer can
 * paste, a refresh, the revalidation a Server Action on one of these sections
 * triggers, the back button, and the specs that navigate straight to a
 * section.
 *
 * The two deep-link cases are the ones a redesign would quietly break. The
 * header's chaos chip has pointed at `/dashboard/settings#chaos` since before
 * this page had tabs, and a hash never reaches the server — so a bookmark of
 * it would resolve to the default tab and hide the section it named.
 *
 * One section per tab is enough to identify which panel is mounted; what each
 * section then DOES is its own spec (settings, cassette, destructive).
 */

/** A section only the named tab mounts, by its `<h2>`. */
const SECTION_OF: Record<SettingsTabId, string> = {
  sandbox: "The same call, by hand",
  webhooks: "Sync configuration",
  testing: "Cassette record & replay",
  maintenance: "Diagnostic bundle",
};

const tablist = "Settings sections";

/** The error-boundary copy of both boundaries (app/error.tsx, dashboard/error.tsx). */
const BOUNDARY_COPY = /hit an unexpected error|went wrong loading this page/;

/**
 * Wait until the client bundle is running.
 *
 * The hash fallback lives in an effect, so the server's HTML paints the right
 * page and anything the effect does — including a throw the boundary catches
 * — lands a beat later. An assertion that ran on arrival would pass against
 * the very bug it is here for. `data-hydrated` on the header's search
 * trigger is the app shell's own report that hydration has flushed, which is
 * the flush this page's effect runs in (e2e/search.spec.ts waits on the same
 * attribute before pressing ⌘K, for the same reason).
 */
async function hydrated(page: Page) {
  await expect(page.getByRole("button", { name: /Search/ })).toHaveAttribute(
    "data-hydrated",
    "true",
  );
}

test.describe("Settings tabs", () => {
  test("lists the four tabs, and mounts only the selected one's panel", async ({
    page,
  }) => {
    await page.goto(settingsUrl("sandbox"));

    const tabs = page.getByRole("tablist", { name: tablist });
    await expect(tabs).toBeVisible();
    await expect(tabs.getByRole("tab")).toHaveText(
      SETTINGS_TABS.map((t) => t.label),
    );

    // Exactly one selected, and exactly one panel in the document. A tablist
    // that mounted all four panels would pass every "is it visible" check in
    // this file while shipping the 3157px page these tabs exist to end.
    await expect(page.locator('[role="tab"][aria-selected="true"]')).toHaveText(
      "Sandbox",
    );
    await expect(page.getByRole("tabpanel")).toHaveCount(1);

    await expect(
      page.getByRole("heading", { level: 2, name: SECTION_OF.sandbox }),
    ).toBeVisible();
    for (const hidden of [
      SECTION_OF.webhooks,
      SECTION_OF.testing,
      SECTION_OF.maintenance,
    ]) {
      await expect(
        page.getByRole("heading", { level: 2, name: hidden }),
      ).toHaveCount(0);
    }

    // The panel is the selected tab's, said out loud — the pair a screen
    // reader follows. Only the selected tab claims a panel, because it is the
    // only one that has one.
    const selected = page.getByRole("tab", { name: "Sandbox" });
    const panelId = await selected.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    await expect(page.getByRole("tabpanel")).toHaveAttribute("id", panelId!);
    await expect(
      page.getByRole("tab", { name: "Testing" }),
    ).not.toHaveAttribute("aria-controls");
  });

  test("a bare /dashboard/settings lands on Sandbox and stays bare", async ({
    page,
  }) => {
    // No redirect to `?tab=sandbox`: ~20 specs, the sidebar, the handler
    // coverage zero-state and every old bookmark use the bare url, and a
    // redirect would rewrite the address bar under all of them.
    await page.goto("/dashboard/settings");

    await expect(page).toHaveURL(/\/dashboard\/settings$/);
    await expect(
      page.getByRole("tab", { name: "Sandbox", selected: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", {
        level: 2,
        name: SECTION_OF[DEFAULT_SETTINGS_TAB],
      }),
    ).toBeVisible();
  });

  test("each ?tab= selects its own tab on a cold load", async ({ page }) => {
    // Cold, not clicked: a refresh, a pasted link and a Server Action's
    // revalidation all arrive this way, and only the URL can answer them.
    for (const { id, label } of SETTINGS_TABS) {
      await page.goto(settingsUrl(id));
      await expect(
        page.getByRole("tab", { name: label, selected: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 2, name: SECTION_OF[id] }),
      ).toBeVisible();
    }
  });

  test("an unknown ?tab= falls back to the default instead of an empty page", async ({
    page,
  }) => {
    // A stale bookmark, a typo, a renamed tab. Each has to render something:
    // an error boundary or a page with no sections would be a worse answer
    // than the first tab.
    for (const query of ["?tab=nonsense", "?tab=", "?tab=Testing"]) {
      await page.goto(`/dashboard/settings${query}`);
      await expect(
        page.getByRole("tab", { name: "Sandbox", selected: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", {
          level: 2,
          name: SECTION_OF[DEFAULT_SETTINGS_TAB],
        }),
      ).toBeVisible();
      // Both error boundaries' own copy (app/error.tsx,
      // app/dashboard/error.tsx), so "it rendered something" cannot be
      // satisfied by one of them.
      await expect(
        page.getByText(/hit an unexpected error|went wrong loading this page/),
      ).toHaveCount(0);
    }
  });

  test("the page's own state stays above the tabs, on every tab", async ({
    page,
  }) => {
    // The heading, the offline banner and the three status cards describe the
    // page, not one tab. Moving them into a tab would mean a developer had to
    // find the right tab to learn which sandbox is active.
    for (const { id, label } of SETTINGS_TABS) {
      await page.goto(settingsUrl(id));
      await expect(
        page.getByRole("tab", { name: label, selected: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 1, name: "Settings" }),
      ).toBeVisible();
      await expect(
        page.getByText(`${MODE_LABEL.offline}: no sandbox app needed`),
      ).toBeVisible();
      await expect(page.getByText("Selected sandbox app")).toBeVisible();
      await expect(page.getByTestId("verified-card")).toBeVisible();
    }
  });

  test("switching tabs keeps the rest of the query string", async ({
    page,
  }) => {
    // The tabs are links, so their hrefs are built rather than navigated
    // relatively: a parameter another feature puts on this page — a filter, a
    // deep link into a section — must survive the switch, or clicking a tab
    // would silently discard it.
    await page.goto("/dashboard/settings?keep=me");
    await page.getByRole("tab", { name: "Testing" }).click();

    await waitForSoftNavigation(
      page,
      (url) =>
        url.searchParams.get("tab") === "testing" &&
        url.searchParams.get("keep") === "me",
    );
    await expect(
      page.getByRole("heading", { level: 2, name: SECTION_OF.testing }),
    ).toBeVisible();

    // And back, through the browser's own history — the reason the selection
    // is in the URL at all.
    await page.goBack();
    await expect(
      page.getByRole("tab", { name: "Sandbox", selected: true }),
    ).toBeVisible();
  });

  test("an old #chaos link still opens the section it names", async ({
    page,
  }) => {
    // The chip's historical href and any bookmark of it. The hash is never
    // sent to the server, so this only works if the client reads it and
    // selects the tab that owns the anchor (SECTION_TAB) — otherwise the page
    // resolves to Sandbox and #chaos points at nothing.
    await page.goto("/dashboard/settings#chaos");

    await expect(
      page.getByRole("tab", { name: "Testing", selected: true }),
    ).toBeVisible();
    const chaos = page.locator("#chaos");
    await expect(chaos).toBeVisible();
    await expect(page.getByLabel("Added latency")).toBeVisible();

    // Scrolled TO, not merely mounted: the whole point of an anchor. The
    // section's own box is inside the viewport, and the document has moved.
    await expect
      .poll(async () => (await chaos.boundingBox())?.y ?? -1, {
        timeout: 10_000,
      })
      .toBeLessThan(page.viewportSize()!.height);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  });

  test("a malformed hash renders the page instead of the error boundary", async ({
    page,
  }) => {
    // The fallback used to `decodeURIComponent` the fragment, which throws
    // URIError on a bad percent-escape — inside an effect, so the throw
    // reached app/dashboard/error.tsx and Settings became "went wrong
    // loading this page" with no tabs at all. `#%` is a URL a browser will
    // happily produce from a truncated copy-paste, and it rendered fine
    // before this page had tabs. The anchors are ASCII ids, so the fragment
    // is compared raw and there is nothing left to decode.
    // A distinct `?probe=` per case, because a goto that changes only the
    // fragment is a SAME-document navigation: the effect would not run
    // again and cases two and three would assert nothing. It also proves
    // the fallback with another parameter on the URL.
    for (const [i, hash] of ["#%", "#%E0%A4%A", "#chaos%"].entries()) {
      await page.goto(`/dashboard/settings?probe=${i}${hash}`);
      await hydrated(page);
      await expect(page.getByRole("tab")).toHaveCount(SETTINGS_TABS.length);
      await expect(
        page.getByRole("tab", { name: "Sandbox", selected: true }),
      ).toBeVisible();
      await expect(page.getByText(BOUNDARY_COPY)).toHaveCount(0);
    }
  });

  test("a hash naming an Object.prototype member leaves the URL alone", async ({
    page,
  }) => {
    // The anchor used to index a plain object, so `#constructor` answered
    // with the inherited function and `router.replace` wrote
    // `?tab=function Object() { [native code] }` into the address bar;
    // `#__proto__` wrote `?tab=[object Object]`. The lookup is validated
    // against the tab list now, so a hash that names no section is a no-op.
    for (const [i, hash] of [
      "#constructor",
      "#__proto__",
      "#toString",
    ].entries()) {
      await page.goto(`/dashboard/settings?probe=${i}${hash}`);
      await hydrated(page);
      // Untouched: no `tab` parameter appears, and `probe` survives.
      await expect(page).toHaveURL(`/dashboard/settings?probe=${i}${hash}`);
      await expect(
        page.getByRole("tab", { name: "Sandbox", selected: true }),
      ).toBeVisible();
      await expect(page.getByText(BOUNDARY_COPY)).toHaveCount(0);
    }
  });

  test("an invalid ?tab= lets the anchor decide", async ({ page }) => {
    // A parameter that named no tab chose nothing, so the anchor is still
    // the most specific thing on the URL. Reading "the user decided" off the
    // parameter's mere presence sent `?tab=nonsense#chaos` to Sandbox with
    // Chaos mounted nowhere — a stale bookmark losing the section it names
    // to the typo next to it.
    for (const query of ["?tab=nonsense", "?tab="]) {
      await page.goto(`/dashboard/settings${query}#chaos`);
      // The correction is the page's own router.replace once it has
      // hydrated: a soft navigation after the load goto waited for.
      await waitForSoftNavigation(page, /[?&]tab=testing(&|#|$)/);
      await expect(
        page.getByRole("tab", { name: "Testing", selected: true }),
      ).toBeVisible();
      await expect(page.locator("#chaos")).toBeVisible();
    }
  });

  test("⌘K reaches a section that only a tab mounts", async ({ page }) => {
    // What replaced find-in-page. One panel is mounted, so ⌘F for "Reset all
    // data" from the default tab finds nothing — and before the sections
    // were registered as palette entries, neither did ⌘K: "reset", "chaos",
    // "forward" and "danger" all returned zero rows about Settings.
    await page.goto(settingsUrl("sandbox"));
    await expect(page.getByText("Reset all data")).toHaveCount(0);
    await hydrated(page);

    await page.keyboard.press("ControlOrMeta+k");
    await expect(
      page.getByRole("dialog", { name: /Search pages/ }),
    ).toBeVisible();
    await page.getByRole("combobox", { name: /Search pages/ }).fill("reset");
    await page
      .getByRole("option")
      .filter({ hasText: "Danger zone" })
      .first()
      .click();

    await waitForSoftNavigation(
      page,
      "/dashboard/settings?tab=maintenance#danger-zone",
    );
    await expect(
      page.getByRole("tab", { name: "Maintenance", selected: true }),
    ).toBeVisible();
    await expect(page.getByText("Reset all data").first()).toBeVisible();
  });

  test("the header's chaos chip reaches the Chaos section in one click", async ({
    page,
  }) => {
    // Driven, not read off the attribute: the chip's href is the one link in
    // the app that has to name a tab AND an anchor, and an href that resolves
    // to the wrong tab would still look right in the DOM.
    //
    // Chaos has to be ON for the chip to exist, so this leaves it off again —
    // this PayPal Emulator is shared with the rest of the suite, and a stray error
    // rate would fail every spec that runs after it.
    //
    // Set, not assumed: an attempt that timed out did reach its `finally`,
    // but on a page already torn down, so the cleanup's first navigation
    // threw and chaos stayed at 7%. Its retry found the field already
    // holding 7 and "Apply chaos" disabled, and hung on the click (#1057).
    // A hook would meet the same closed page; setting the state here is what
    // survives. setChaos sets every knob that can turn chaos on, and only
    // applies a change.
    await setChaos(page, { throttle: 7 });
    await expect(page.getByTestId("chaos-status")).toContainText(
      "Chaos on: 7% 429s",
    );

    try {
      // From another page, so the click is a real navigation into Settings.
      await page.goto("/dashboard/payments");
      await page.getByTestId("chaos-chip").click();

      await waitForSoftNavigation(
        page,
        /\/dashboard\/settings\?tab=testing#chaos$/,
      );
      await expect(
        page.getByRole("tab", { name: "Testing", selected: true }),
      ).toBeVisible();
      await expect(page.locator("#chaos")).toBeVisible();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    } finally {
      await setChaos(page, {});
      await expect(page.getByTestId("chaos-status")).toContainText("Chaos off");
    }
  });

  test("the tabs are operable from the keyboard alone", async ({ page }) => {
    await page.goto(settingsUrl("sandbox"));

    // Roving focus: the selected tab is the only one in the Tab order, so
    // reaching the tablist never costs four presses.
    for (const { id, label } of SETTINGS_TABS) {
      await expect(page.getByRole("tab", { name: label })).toHaveAttribute(
        "tabindex",
        id === "sandbox" ? "0" : "-1",
      );
    }

    // Selection follows focus (components/ui/tab-keys.ts), so an arrow both
    // moves and selects — which for these tabs means it navigates.
    const arrow = async (
      key: "ArrowRight" | "ArrowLeft" | "Home" | "End",
      label: string,
    ) => {
      // Retried: a key pressed before hydration is swallowed, exactly as
      // e2e/keyboard.spec.ts handles it.
      await expect(async () => {
        await page
          .locator('[role="tab"][aria-selected="true"]')
          .focus({ timeout: 1_000 });
        await page.keyboard.press(key);
        await expect(
          page.getByRole("tab", { name: label, selected: true }),
        ).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
    };

    await arrow("ArrowRight", "Webhooks & sync");
    await expect(
      page.getByRole("heading", { level: 2, name: SECTION_OF.webhooks }),
    ).toBeVisible();
    await arrow("ArrowLeft", "Sandbox");
    // Wraps at the ends, so a keyboard user is never stuck at one edge.
    await arrow("ArrowLeft", "Maintenance");
    await arrow("Home", "Sandbox");
    await arrow("End", "Maintenance");

    // And the panel is the next stop after the tablist: a tab strip that
    // trapped focus would leave its own sections unreachable.
    await page.locator('[role="tab"][aria-selected="true"]').focus();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("tabpanel").locator(":focus")).toHaveCount(1);
  });
});
