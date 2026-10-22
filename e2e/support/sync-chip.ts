import type { Page } from "@playwright/test";
import { SYNC_STATE_LABEL } from "@/lib/mode-copy";
import { expect } from "./coverage-fixture";

/**
 * The header sync chip (components/layout/header/sync-indicator.tsx), found
 * by the label it renders, shared by e2e/sandbox-mode.spec.ts,
 * e2e/sandbox-snapshot.spec.ts and e2e/dashboard-freshness.spec.ts (#995).
 *
 * The label set is the chip's own `chipLabel`: the fixed words in
 * `SYNC_STATE_LABEL` (lib/mode-copy.ts), or else `fmtRelativeTime` of the
 * newest sync (lib/format.ts), whose outputs are "Just now" and
 * "<n>m ago" / "<n>h ago" / "<n>d ago". Its "Never" is left out because the
 * chip cannot reach it: `chipLabel` calls `fmtRelativeTime` only when
 * `globalStatus` is not "never", and `computeGlobalStatus`
 * (lib/sync-status.ts) returns "never" whenever no type has a
 * `lastSynced`, so the newest sync is never null there. Every reachable
 * state is included, so one locator holds whatever state an earlier test
 * left the chip in.
 *
 * The label, not the title: the title is copy, and the never-synced and stale
 * titles say "Click to" with a capital, so a title match missed them (#992).
 */
const RELATIVE_TIME = String.raw`Just now|\d+[mhd] ago`;

const CHIP_NAME = new RegExp(
  `^(${[
    ...Object.values(SYNC_STATE_LABEL).map((label) =>
      label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    ),
    RELATIVE_TIME,
  ].join("|")})$`,
);

/**
 * Open the chip's "Data source & sync" panel on the current page, whatever
 * the chip's label says. Clicks only when the panel is not already open, so
 * a second call cannot toggle it shut.
 */
export async function openSyncPanel(page: Page): Promise<void> {
  // `.first()`: the open panel's per-type rows are buttons named "Sync" too,
  // and the chip renders before its panel.
  const chip = page.getByRole("button", { name: CHIP_NAME }).first();
  await expect(chip).toBeVisible();
  if ((await chip.getAttribute("aria-expanded")) !== "true") await chip.click();
  await expect(
    page.getByText("Data source & sync", { exact: true }),
  ).toBeVisible();
}
