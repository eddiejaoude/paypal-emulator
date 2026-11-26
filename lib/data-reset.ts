/**
 * What "Reset all data" means, written down once (#1258, #924).
 *
 * Four surfaces reset an environment: the Settings card, the
 * `POST /api/paypal-emulator/reset` control route, the MCP `reset_data` tool,
 * and the Modes docs page that describes them. They used to describe the reset
 * separately, and the card under-listed it: four categories named, eleven
 * deleted (#924). So the tables the reset empties, the words a developer
 * reads for each, what it keeps, and the seed choice all live here, and every
 * surface reads them from this file.
 *
 * A pure leaf with no imports, deliberately: the client card imports it, and
 * so does the MCP tool registry, whose static imports are an allowlist
 * (eslint.config.mjs) so that `tools/list` loads without a database.
 */

/** Words for each kind of row the reset deletes, in the order the card reads them. */
export const RESET_CATEGORIES = {
  synced: "synced PayPal records",
  subscribers: "subscribers",
  webhookEvents: "received webhook events",
  syncHistory: "sync history",
  disputes: "disputes",
  trackers: "shipment trackers",
  vault: "saved payment methods",
  requests: "recorded API requests",
  journeys: "journeys",
  runs: "workflow runs",
  health: "health history",
} as const;

export type ResetCategory = keyof typeof RESET_CATEGORIES;

/**
 * Every table the reset empties, and the category a developer knows its rows
 * by. `resetAllPayPalEmulatorData()` (lib/sync-store.ts) deletes exactly these,
 * and `backupEnvDb()` (lib/db.ts) skips the backup when all of them are
 * already empty. A table added to the reset without a category cannot
 * type-check, so the card cannot fall behind the delete again.
 *
 * `paypal_emulator_config` is deliberately absent: it holds the per-file
 * watermarks and the "keep the offline store empty" choice that has to
 * survive the reset that sets it.
 */
export const RESET_TABLES: Readonly<Record<string, ResetCategory>> = {
  synced_transactions: "synced",
  synced_plans: "synced",
  synced_products: "synced",
  synced_webhook_endpoints: "synced",
  subscribers: "subscribers",
  sync_meta: "syncHistory",
  webhook_events: "webhookEvents",
  sync_runs: "syncHistory",
  disputes: "disputes",
  dispute_activity: "disputes",
  order_trackers: "trackers",
  vault_tokens: "vault",
  api_logs: "requests",
  api_log_resources: "requests",
  journeys: "journeys",
  workflow_runs: "runs",
  health_buckets: "health",
};

/** What the reset leaves alone, in the words the card and the MCP tool use. */
export const RESET_KEEPS = [
  "the data of the sandbox profiles you are not in",
  "your sandbox apps and their credentials",
  "saved workflows",
  "shared settings (sync window, mode)",
] as const;

/**
 * How many backups of one database file the reset keeps. Each reset writes
 * one before it deletes anything and then removes all but this many of that
 * file's copies, so the data directory cannot fill with them.
 */
export const RESET_BACKUPS_KEPT = 2;

/**
 * What an offline reset leaves behind: `samples` reloads the sample dataset,
 * as the Settings card always has; `none` leaves the store empty, for a test
 * suite that wants to start from nothing. A sandbox reset never seeds, so
 * there the choice changes nothing.
 */
export const RESET_SEEDS = ["samples", "none"] as const;

export type ResetSeed = (typeof RESET_SEEDS)[number];

/** The refusal for any other seed value, naming the two that work. */
export const RESET_SEED_REFUSAL =
  'seed must be "samples" (reload the sample dataset, the default) or ' +
  '"none" (leave the offline store empty). Nothing was deleted.';

/**
 * Parse a seed choice at the boundary: absent means `samples`, a known value
 * is itself, and anything else is null so the caller refuses before deleting.
 */
export function parseResetSeed(value: unknown): ResetSeed | null {
  if (value === undefined || value === null) return "samples";
  return RESET_SEEDS.find((seed) => seed === value) ?? null;
}

/**
 * What a reset reports, to the card, the control route and the MCP tool
 * alike. `backup` is the basename of the copy written to the data directory,
 * or null when the store held nothing to copy; `removedFiles` are the orphaned
 * database files the reset swept (see `removeOrphanedEnvDbs` in lib/db.ts).
 */
export type ResetData = (
  { environment: "offline" } | { environment: "sandbox"; profileId: string }
) & {
  seeded: boolean;
  backup: string | null;
  removedFiles: string[];
};
