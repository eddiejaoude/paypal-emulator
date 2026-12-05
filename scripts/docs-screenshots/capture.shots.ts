import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { EVIDENCE_NOW } from "../../e2e/support/pr-evidence";
import { settled } from "../../e2e/support/settled";
import {
  DOCS_SCREENSHOT_PATH,
  DOCS_SCREENSHOT_SIZE,
  DOCS_SCREENSHOT_VIEWPORT,
} from "../../lib/docs-screenshots";
import { frameHtml } from "./frame";
import { SHOTS } from "./shots";

/**
 * One test per docs screenshot (#1428). Each opens its surface on the
 * generator's own offline server, reaches the state worth showing, captures
 * the window, and writes the framed image to public/images/docs/<name>.png.
 *
 * The tests share one server and run in manifest order, so a shot that
 * changes data (presses Capture, runs a journey) is seen by every shot after
 * it. Order is part of the manifest's contract.
 */

const OUT = resolve(__dirname, "../../public", DOCS_SCREENSHOT_PATH.slice(1));

test.beforeAll(() => mkdirSync(OUT, { recursive: true }));

for (const shot of SHOTS) {
  test(shot.name, async ({ page, browser }) => {
    // The browser half of the frozen clock; the server half is
    // PAYPAL_EMULATOR_FROZEN_NOW in the config. Same instant, so every age
    // the dashboard renders is the same string on every run.
    await page.clock.setFixedTime(EVIDENCE_NOW);
    // The same for ids the page mints itself: the API Explorer shows a fresh
    // PayPal-Request-Id from crypto.randomUUID on every load.
    await page.addInitScript(() => {
      let n = 0;
      crypto.randomUUID = () =>
        `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`;
    });
    await page.goto(shot.route);
    await shot.prepare?.(page);
    await expect(shot.ready(page)).toBeVisible();
    await shot.highlights[0]?.target(page).scrollIntoViewIfNeeded();
    // Network quiet, fonts in, and the Health chip's verdict arrived: it
    // lands after load and reads "Checking" until then.
    await settled(page);
    // A focus ring left by navigation or an opened drawer is not what the
    // image is about.
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    // The dashboard scrolls inside its own shell. A scrolled WINDOW (an
    // `#anchor` route does it) slides the header off the top and leaves an
    // empty band at the bottom, a layout no reader sees.
    expect(
      await page.evaluate(() => window.scrollY),
      "the window itself is scrolled: drop the #anchor, or scroll the shell",
    ).toBe(0);

    const highlights = await Promise.all(
      shot.highlights.map(async (h) => {
        const box = await h.target(page).boundingBox();
        if (!box) throw new Error(`"${h.label}": the target is not rendered`);
        // An outline clipped by the window points at nothing. Pick a smaller
        // target, or list the one that should be scrolled to first.
        if (
          box.y < 0 ||
          box.x < 0 ||
          box.y + box.height > DOCS_SCREENSHOT_VIEWPORT.height ||
          box.x + box.width > DOCS_SCREENSHOT_VIEWPORT.width
        ) {
          throw new Error(
            `"${h.label}": the target is not wholly inside the window (${JSON.stringify(box)})`,
          );
        }
        return { box, label: h.label, place: h.place };
      }),
    );
    const capture = await page.screenshot({
      animations: "disabled",
      caret: "hide",
    });

    const framePage = await browser.newPage({
      viewport: DOCS_SCREENSHOT_SIZE,
      deviceScaleFactor: 1,
    });
    // The address the page is actually at, as a browser's bar shows it: the
    // host the docs quote and the path and query the shot landed on.
    const url = new URL(page.url());
    const address = `${url.host}${url.pathname}${url.search}${url.hash}`;
    try {
      const html = (labelWidths?: number[]) =>
        frameHtml({
          capture,
          title: shot.title,
          address,
          highlights,
          labelWidths,
        });
      // Twice: the first render measures each label in the frame's own font,
      // the second places them by those widths (frame.ts, labelPositions).
      await framePage.setContent(html());
      await framePage.evaluate(() =>
        document.fonts.ready.then(() => undefined),
      );
      const labelWidths = await framePage
        .locator(".label")
        .evaluateAll((els) =>
          els.map((el) => el.getBoundingClientRect().width),
        );
      await framePage.setContent(html(labelWidths));
      await framePage.evaluate(() =>
        document.fonts.ready.then(() => undefined),
      );
      const framed = framePage.locator("#frame");
      expect(await framed.boundingBox()).toEqual({
        x: 0,
        y: 0,
        ...DOCS_SCREENSHOT_SIZE,
      });
      writeFileSync(
        resolve(OUT, `${shot.name}.png`),
        await framed.screenshot({ omitBackground: true }),
      );
    } finally {
      await framePage.close();
    }
  });
}
