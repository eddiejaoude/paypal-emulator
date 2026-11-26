import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./support/coverage-fixture";
import { expectNoSeriousA11yViolations } from "./support/axe";
import { focusByTab } from "./support/focus";
import { setChaos } from "./support/settings";
import { navItems } from "@/components/layout/nav-items";
import type { ForwardTargetHealth } from "@/lib/forward-target";

/**
 * The header at laptop widths with a webhook forward target set (#1206).
 *
 * With a target set, the four status chips (sync, forward target, relay, MCP)
 * did not fit beside the search box and the sandbox switcher below about
 * 1230px, and the bar wrapped to a second row: 91px instead of 56px on every
 * dashboard route, the regression of #94's "single-line at 1024". Below
 * 1280px they now sit behind one "Status" disclosure (status-group.tsx says
 * why 1280 and not 1200: on this server the inline row first fits at 1228).
 *
 * Rides the "destructive" server (playwright.config.ts) because it is the one
 * whose forward target is configured and dead: its chip is the widest state,
 * "<host> · unreachable", which is both what wrapped the bar and the red state
 * the collapsed trigger has to count. It is offline too, so the sync chip is
 * "Sample data", the relay chip is "Enable tunnel" and MCP is off: every
 * chip the issue measured, in its resting state.
 */

const HEIGHT = 768;
/** Widths where the four chips sit behind "Status". */
const COLLAPSED = [1024, 1152, 1200] as const;
/** Widths where they are inline, as they always were. */
const INLINE = [1280, 1440] as const;
/** The bar's one row: min-h-14. */
const BAR_HEIGHT = 56;

const ATTENTION_NAME = "Status: 1 needs attention";

const statusTrigger = (page: Page): Locator =>
  page.getByRole("button", { name: /^Status/ });

const statusPanel = (page: Page): Locator =>
  page.getByRole("group", { name: "Status" });

/** The four chips the group holds, by what each one says on this server. */
function statusChips(page: Page) {
  return {
    sync: page.getByRole("button", { name: /Sample data/ }),
    forward: page.getByRole("link", { name: /unreachable/ }),
    tunnel: page.getByRole("button", { name: "Enable tunnel" }),
    mcp: page.getByRole("button", { name: "MCP off", pressed: false }),
  };
}

/**
 * Load `href` and wait for the forward-target probe: until it answers, the
 * chip is the neutral "Webhooks → host", narrower than the unreachable verdict
 * this spec is about.
 */
async function openWithProbe(page: Page, href: string): Promise<void> {
  const probe = page.waitForResponse("**/api/health/forward-target");
  await page.goto(href);
  await expect(page.locator("main")).toBeVisible();
  await probe;
}

/**
 * The header's height and the box of every control in its right-hand row.
 * A `display: contents` wrapper has no box of its own, so its children are
 * the row's items; `display: none` is not in the row at all.
 */
async function headerRow(page: Page) {
  return page.getByTestId("header-controls").evaluate((row) => {
    const boxes: { label: string; top: number }[] = [];
    const walk = (parent: Element) => {
      for (const child of Array.from(parent.children)) {
        const { display } = getComputedStyle(child);
        if (display === "none") continue;
        if (display === "contents") {
          walk(child);
          continue;
        }
        boxes.push({
          label: (child.textContent ?? "").trim().slice(0, 32),
          top: child.getBoundingClientRect().top,
        });
      }
    };
    walk(row);
    const header = row.closest("header");
    return {
      height: header ? header.getBoundingClientRect().height : 0,
      boxes,
    };
  });
}

test.describe("the header is one 56px row with a forward target set", () => {
  // One test per route, as e2e/responsive.spec.ts does (#1059): a single
  // walk shared one budget and could not say which page was slow.
  for (const { href } of navItems) {
    test(href, async ({ page }) => {
      await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
      await openWithProbe(page, href);
      await expect(statusTrigger(page)).toHaveAccessibleName(ATTENTION_NAME);

      for (const width of [...COLLAPSED, ...INLINE]) {
        await page.setViewportSize({ width, height: HEIGHT });
        const { height, boxes } = await headerRow(page);
        expect(height, `${href} header height at ${width}px`).toBe(BAR_HEIGHT);
        const top = Math.min(...boxes.map((box) => box.top));
        const offRow = boxes.filter((box) => box.top - top > 1);
        expect(
          offRow,
          `${href} controls off the first row at ${width}px`,
        ).toEqual([]);
      }
    });
  }
});

test.describe("Status collapses the four status chips below 1280px", () => {
  test("the chips are behind Status at 1024, 1152 and 1200, inline at 1280 and 1440", async ({
    page,
  }) => {
    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    await openWithProbe(page, "/dashboard");
    const chips = statusChips(page);

    for (const width of COLLAPSED) {
      await page.setViewportSize({ width, height: HEIGHT });
      await expect(statusTrigger(page)).toBeVisible();
      for (const [name, chip] of Object.entries(chips)) {
        await expect(chip, `${name} chip at ${width}px`).toBeHidden();
      }
    }

    for (const width of INLINE) {
      await page.setViewportSize({ width, height: HEIGHT });
      await expect(statusTrigger(page)).toBeHidden();
      for (const [name, chip] of Object.entries(chips)) {
        await expect(chip, `${name} chip at ${width}px`).toBeVisible();
      }
    }

    // Not in the tab order either: from the last control before the group,
    // Tab lands on the sync chip, not on a hidden Status button.
    await page.getByRole("button", { name: "Add a sandbox app" }).focus();
    await page.keyboard.press("Tab");
    await expect(chips.sync).toBeFocused();
  });

  test("the trigger is named Status with nothing red, and counts the unreachable target", async ({
    page,
  }) => {
    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    // The same server, with its probe answered "reachable": the one way to see
    // the trigger with nothing in a red state on a server whose target is dead.
    const real = await page.request.get("/api/health/forward-target");
    const health = (await real.json()) as ForwardTargetHealth;
    expect(health.reachable).toBe(false);
    await page.route("**/api/health/forward-target", (route) =>
      route.fulfill({ json: { ...health, reachable: true } }),
    );
    await openWithProbe(page, "/dashboard");
    await expect(statusTrigger(page)).toHaveAccessibleName("Status");
    await expect(statusTrigger(page)).toHaveText("Status");

    await page.unroute("**/api/health/forward-target");
    await openWithProbe(page, "/dashboard");
    await expect(statusTrigger(page)).toHaveAccessibleName(ATTENTION_NAME);
    // The count is text, so the red dot is never the only carrier.
    await expect(statusTrigger(page)).toHaveText("Status 1");
  });

  test("keyboard only: Status, the sync popover and the relay menu each close on their own Escape", async ({
    page,
  }) => {
    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    await openWithProbe(page, "/dashboard");
    // The name only reaches its count once the client probe has answered,
    // so this also waits for the header to hydrate.
    const status = page.getByRole("button", { name: ATTENTION_NAME });
    await expect(status).toBeVisible();
    const chips = statusChips(page);

    await focusByTab(page, status);
    await page.keyboard.press("Enter");
    await expect(status).toHaveAttribute("aria-expanded", "true");
    const panel = statusPanel(page);
    await expect(panel).toBeVisible();
    await expectNoSeriousA11yViolations(page, "/dashboard, Status panel open");

    // First stop inside the panel: the sync chip.
    await page.keyboard.press("Tab");
    await expect(chips.sync).toBeFocused();
    await page.keyboard.press("Enter");
    const syncPopover = page.getByText("Data source & sync", { exact: true });
    await expect(syncPopover).toBeVisible();
    await expectNoSeriousA11yViolations(
      page,
      "/dashboard, sync popover open inside the Status panel",
    );

    await page.keyboard.press("Escape");
    await expect(syncPopover).toHaveCount(0);
    await expect(chips.sync).toBeFocused();
    await expect(panel).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(status).toHaveAttribute("aria-expanded", "false");
    await expect(status).toBeFocused();

    // The relay chip's mode menu, the same way.
    await page.keyboard.press("Enter");
    await expect(panel).toBeVisible();
    const chevron = page.getByRole("button", {
      name: "Choose webhook relay mode",
    });
    await focusByTab(page, chevron);
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu", { name: "Webhook relay mode" });
    await expect(menu).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(chevron).toBeFocused();
    await expect(panel).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(status).toBeFocused();
  });

  test("a popover opened inline before narrowing still takes the first Escape", async ({
    page,
  }) => {
    // The sync chip's Escape listener is added when its popover opens, here
    // BEFORE the panel's, so only a capture listener lets the panel see the
    // popover still open (review of #1299).
    await page.setViewportSize({ width: INLINE[0], height: HEIGHT });
    await openWithProbe(page, "/dashboard");
    const sync = statusChips(page).sync;
    const syncPopover = page.getByText("Data source & sync", { exact: true });
    await expect(async () => {
      await sync.click();
      await expect(syncPopover).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });

    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    // By keyboard: a click on Status would close the popover as an outside
    // click before the panel ever opened.
    const status = page.getByRole("button", { name: ATTENTION_NAME });
    await status.focus();
    await page.keyboard.press("Enter");
    const panel = statusPanel(page);
    await expect(panel).toBeVisible();
    await expect(syncPopover).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(syncPopover).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(sync).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(status).toBeFocused();
  });

  test("the open panel keeps every chip on one line, and a click outside closes it", async ({
    page,
  }) => {
    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    await openWithProbe(page, "/dashboard");
    const status = page.getByRole("button", { name: ATTENTION_NAME });
    await status.click();
    await expect(statusPanel(page)).toBeVisible();

    // The chips share the trigger's pill geometry, so a chip taller than the
    // trigger has wrapped its label: the panel shrank to the trigger's width.
    const one = (await status.boundingBox())?.height ?? 0;
    for (const [name, chip] of Object.entries(statusChips(page))) {
      const height = (await chip.boundingBox())?.height ?? Infinity;
      expect(
        height,
        `${name} chip height in the open panel`,
      ).toBeLessThanOrEqual(one + 1);
    }

    await page.getByRole("main").click({ position: { x: 8, y: 8 } });
    await expect(statusPanel(page)).toBeHidden();
  });

  test("the panel opens without animation under reduced motion", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    await openWithProbe(page, "/dashboard");
    await page.getByRole("button", { name: ATTENTION_NAME }).click();
    const panel = statusPanel(page);
    await expect(panel).toBeVisible();
    expect(
      await panel.evaluate((el) => getComputedStyle(el).animationName),
    ).toBe("none");
  });

  test("with chaos on, the chaos chip stays outside the panel", async ({
    page,
  }) => {
    await page.setViewportSize({ width: COLLAPSED[0], height: HEIGHT });
    // Restored in `finally`: chaos is stored by this server, and the
    // destructive spec shares it.
    try {
      await setChaos(page, { throttle: 1 });
      // The form saves through a server action; the status line is what
      // says it landed, so the header below is rendered with chaos on.
      await expect(page.getByTestId("chaos-status")).toContainText("Chaos on");
      await openWithProbe(page, "/dashboard");
      const chaos = page.getByTestId("chaos-chip");
      await expect(chaos).toBeVisible();
      await expect(statusPanel(page).getByTestId("chaos-chip")).toHaveCount(0);

      // Chaos-on is not part of the single-row requirement: the height is
      // recorded, so a second row shows up in the report rather than as a
      // failure.
      const { height } = await headerRow(page);
      test.info().annotations.push({
        type: "header height with chaos on at 1024px",
        description: `${height}px`,
      });
      console.log(`header height with chaos on at 1024px: ${height}px`);
    } finally {
      await setChaos(page, {});
    }
  });
});
