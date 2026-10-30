import "server-only";

/**
 * The redacted diagnostic bundle — what a developer can hand to a maintainer
 * (or paste in an issue) to explain what PayPal Emulator was doing, without handing
 * over their credentials or their buyers' personal data.
 *
 * Two rules make that claim checkable:
 *
 *  1. **Allow-list, not scrub-list.** `redactBundle()` builds a NEW object out
 *     of explicitly named fields. Nothing is copied wholesale, nothing is
 *     spread, and no source record reaches the output by reference — so a
 *     column added to `api_logs` or `webhook_events` tomorrow lands in the
 *     bundle only when someone writes it into the shape below. Raw bodies and
 *     headers are the fields that carry secrets, and they simply have no slot.
 *
 *  2. **Every surviving string is scrubbed anyway.** The allow-listed fields
 *     are still free text in places (`SyncRun.error`, a health `detail`, a
 *     request `path` with its query string), and free text is where a token
 *     that was masked at the API boundary can reappear. `scrub()`
 *     (lib/scrub.ts) is the second gate, applied to every string the bundle
 *     emits — including the ones nested inside arrays — so defeating the
 *     export takes defeating both.
 *
 * The bundle is assembled on demand, never persisted, and never uploaded: the
 * Server Action (app/actions/diagnostics.ts) hands it to the browser, which
 * renders it and — only if the developer then asks — saves it with a
 * client-side blob download.
 */

import { getDb } from "@/lib/db";
import { getHealthChecks } from "@/lib/paypal";
import { getMode } from "@/lib/env";
import { pinnedOfflineByEnv } from "@/lib/env-flags";
import { storedProfileCount } from "@/lib/state-store";
import { getSyncRuns, type SyncRun } from "@/lib/sync-store";
import { getApiLogs, type ApiLogEntry } from "@/lib/api-log-store";
import { getEvents, type ReceivedEventSummary } from "@/lib/webhook-store";
import pkg from "@/package.json";
import type { HealthCheck, HealthStatus } from "@/types";
import { nowIso } from "@/lib/now";
import { scrub } from "@/lib/scrub";

// ─── Retention limits ────────────────────────────────────────────────────────
//
// Constants, not caller arguments: the preview the developer approves and the
// file they download have to be the same size every time, and "how much of my
// history did I just hand over?" must be answerable from this file alone.

/**
 * Bundle format revision. Bump when a field's meaning changes.
 *
 * 2: `paypal-emulator.environment` (the literal PAYPAL_ENVIRONMENT) gave way to
 * `paypal-emulator.offlinePinned` + `paypal-emulator.profileCount`. Credentials moved into
 * stored profiles, so "which environment was declared" stopped being a
 * question the process could answer, and "is offline pinned, and how many
 * sandboxes are saved" is what actually explains the mode a reader is
 * looking at.
 *
 * 3: `config.PAYPAL_CLIENT_ID` / `config.PAYPAL_CLIENT_SECRET` are gone.
 * PayPal Emulator reads no credential from the process environment at all now, so
 * those flags answered a question about the bundle's own reader rather than
 * about PayPal Emulator — and a reader who saw `true` would reasonably conclude the
 * variable was in play.
 */
export const BUNDLE_SCHEMA_VERSION = 3;

/** Sync/mock-load runs included, newest first. */
export const SYNC_RUN_LIMIT = 20;

/** Recorded API requests included, newest first. */
export const API_REQUEST_LIMIT = 50;

/** Webhook deliveries included, newest first. */
export const WEBHOOK_DELIVERY_LIMIT = 50;

/**
 * Forward attempts kept per delivery, newest first. One delivery retried from
 * the UI a hundred times must not be able to dominate the bundle.
 */
export const FORWARD_ATTEMPT_LIMIT = 10;

/**
 * Every environment variable PayPal Emulator reads, in one list. The bundle reports
 * PRESENCE only — `true`/`false`, never a character of the value — so this
 * list can name a secret without the bundle carrying one.
 *
 * PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET are deliberately absent: nothing
 * in PayPal Emulator reads them (credentials are stored profiles — see
 * lib/credential-profiles.ts), so a flag for them would describe the
 * developer's shell, not this process. PAYPAL_ENVIRONMENT stays because
 * assertNoLiveIntent in lib/env-flags.ts is still its reader: a non-live
 * value makes the boot warn that `PAYPAL_ENVIRONMENT=… is no longer read`
 * (the non-live branch there), so this flag is what answers "why did the
 * operator's `=offline` not take?" from a bundle. A `live` value never
 * reaches a bundle at all — that boot exits before one can be built.
 */
export const DIAGNOSTIC_ENV_VARS = [
  "PAYPAL_ENVIRONMENT",
  "PAYPAL_EMULATOR_OFFLINE",
  "PAYPAL_EMULATOR_MCP",
  "PAYPAL_API_BASE",
  "PAYPAL_EMULATOR_FORWARD_URL",
  "PAYPAL_EMULATOR_FORWARD_UNVERIFIED",
  "PAYPAL_EMULATOR_MOCK_URL",
  "PAYPAL_EMULATOR_PAYPAL_API_BASE",
  "PAYPAL_EMULATOR_TUNNEL_WEBHOOK_ID",
  "PAYPAL_EMULATOR_POLL_INTERVAL_MS",
  "PAYPAL_EMULATOR_RESUME_SYNC_DUE_MS",
  "PAYPAL_EMULATOR_DATA_DIR",
  "PAYPAL_EMULATOR_CATALOG_FILE",
  "PAYPAL_EMULATOR_CATALOG_LOCKFILE",
  "NODE_ENV",
] as const;

/**
 * The tables whose row counts the bundle reports. Fixed here rather than read
 * from `sqlite_master`: a count is only useful if the reader knows what the
 * name means, and a hard-coded list also keeps the SQL free of any value that
 * came from outside this file.
 */
export const EMULATOR_TABLES = [
  "webhook_events",
  "sync_meta",
  "synced_transactions",
  "synced_plans",
  "synced_products",
  "synced_webhook_endpoints",
  "subscribers",
  "disputes",
  "api_logs",
  "sync_runs",
] as const;

/** The `SyncRun.counts` keys the bundle carries — an allow-list like any other. */
const SYNC_COUNT_KEYS = [
  "transactions",
  "plans",
  "webhook_endpoints",
  "webhook_events",
  "removed",
] as const;

// ─── Shape ───────────────────────────────────────────────────────────────────

export interface BundlePayPalEmulator {
  version: string;
  mode: string;
  /** True when PAYPAL_EMULATOR_OFFLINE=1 pinned offline mode for this process. */
  offlinePinned: boolean;
  /** How many sandbox profiles are stored. Never a label, never a secret. */
  profileCount: number;
  nodeVersion: string;
  platform: string;
}

export interface BundleSyncRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  success: boolean;
  error: string | null;
  counts: Partial<Record<(typeof SYNC_COUNT_KEYS)[number], number>>;
  kind: string;
  /** Who started the run, `manual` or `auto` (#334). */
  trigger: string;
}

export interface BundleHealthCheck {
  id: string;
  label: string;
  status: HealthStatus;
  detail: string | null;
}

export interface BundleApiRequest {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  debugId: string | null;
}

export interface BundleForwardAttempt {
  status: number | null;
  latencyMs: number;
  error: string | null;
}

export interface BundleWebhookDelivery {
  id: string;
  type: string;
  receivedAt: string;
  verification: string;
  origin: string;
  forwarded: boolean;
  forwardBlockReason: string | null;
  attempts: BundleForwardAttempt[];
}

export interface DiagnosticBundle {
  schemaVersion: number;
  generatedAt: string;
  paypalEmulator: BundlePayPalEmulator;
  /** Presence flags only — one per DIAGNOSTIC_ENV_VARS entry. */
  config: Record<string, boolean>;
  syncRuns: BundleSyncRun[];
  health: BundleHealthCheck[];
  apiRequests: BundleApiRequest[];
  webhookDeliveries: BundleWebhookDelivery[];
  /** Row count per table in the active environment's database. */
  emulator: Record<string, number>;
}

/** What `redactBundle` is handed — the raw records, straight off the stores. */
export interface DiagnosticSources {
  generatedAt: string;
  version: string;
  mode: string;
  offlinePinned: boolean;
  profileCount: number;
  nodeVersion: string;
  platform: string;
  /** Raw environment values. Only their presence survives. */
  env: Record<string, string | undefined>;
  syncRuns: readonly SyncRun[];
  health: readonly HealthCheck[];
  apiRequests: readonly ApiLogEntry[];
  webhookDeliveries: readonly ReceivedEventSummary[];
  emulator: Readonly<Record<string, number>>;
}

// ─── Scrubbing ───────────────────────────────────────────────────────────────
//
// The rule itself lives in lib/scrub.ts — a pure leaf, so the contract suite
// can reuse it without a database. Everything below is how this bundle
// applies it.

/** Scrub a string that may be absent; absent and empty both become null. */
function scrubOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  return scrub(String(value));
}

/** Coerce to a finite number, or 0 — never let a foreign type through. */
function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ─── The redactor ────────────────────────────────────────────────────────────

/**
 * Build the bundle. Pure: same sources in, same bytes out (bar `generatedAt`,
 * which the caller supplies). This is the ONLY place a source record is read
 * into the export, which is what makes "allow-listed" an auditable claim
 * rather than an intention.
 */
export function redactBundle(sources: DiagnosticSources): DiagnosticBundle {
  const config: Record<string, boolean> = {};
  for (const name of DIAGNOSTIC_ENV_VARS) {
    const raw = sources.env[name];
    config[name] = raw !== undefined && raw !== "";
  }

  const emulator: Record<string, number> = {};
  for (const table of EMULATOR_TABLES) {
    emulator[table] = num(sources.emulator[table]);
  }

  return {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    generatedAt: scrub(sources.generatedAt),
    paypalEmulator: {
      version: scrub(sources.version),
      mode: scrub(sources.mode),
      offlinePinned: sources.offlinePinned === true,
      profileCount: num(sources.profileCount),
      nodeVersion: scrub(sources.nodeVersion),
      platform: scrub(sources.platform),
    },
    config,
    syncRuns: sources.syncRuns.slice(0, SYNC_RUN_LIMIT).map((run) => {
      const counts: BundleSyncRun["counts"] = {};
      for (const key of SYNC_COUNT_KEYS) {
        const value = run.counts?.[key];
        if (value !== undefined) counts[key] = num(value);
      }
      return {
        id: scrub(String(run.id)),
        startedAt: scrub(String(run.startedAt)),
        finishedAt: scrubOrNull(run.finishedAt),
        success: run.success === true,
        error: scrubOrNull(run.error),
        counts,
        kind: scrub(String(run.kind)),
        trigger: scrub(String(run.trigger)),
      };
    }),
    health: sources.health.map((check) => ({
      id: scrub(String(check.id)),
      label: scrub(String(check.label)),
      status: check.status,
      detail: scrubOrNull(check.detail),
    })),
    apiRequests: sources.apiRequests
      .slice(0, API_REQUEST_LIMIT)
      .map((entry) => ({
        method: scrub(String(entry.method)),
        path: scrub(String(entry.path)),
        status: num(entry.status),
        durationMs: num(entry.durationMs),
        debugId: scrubOrNull(entry.debugId),
      })),
    webhookDeliveries: sources.webhookDeliveries
      .slice(0, WEBHOOK_DELIVERY_LIMIT)
      .map((event) => ({
        id: scrub(String(event.id)),
        type: scrub(String(event.type)),
        receivedAt: scrub(String(event.receivedAt)),
        verification: scrub(String(event.verification ?? "unverified")),
        origin: scrub(String(event.origin ?? "unknown")),
        forwarded: event.forwarded === true,
        forwardBlockReason: scrubOrNull(event.forwardBlockReason),
        attempts: (event.attempts ?? [])
          .slice(0, FORWARD_ATTEMPT_LIMIT)
          .map((attempt) => {
            const status = Number(attempt.status);
            return {
              // A forward that never got an answer has no status: null must
              // survive as null, and Number(null) is 0.
              status:
                attempt.status === null || !Number.isFinite(status)
                  ? null
                  : status,
              latencyMs: num(attempt.latencyMs),
              error: scrubOrNull(attempt.error),
            };
          }),
      })),
    emulator,
  };
}

// ─── Collection ──────────────────────────────────────────────────────────────

/** Row counts for every table in EMULATOR_TABLES; a failed count reads 0. */
async function tableCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const db = await getDb().catch(() => null);
  if (!db) return counts;
  await Promise.all(
    EMULATOR_TABLES.map(async (table) => {
      // `table` comes from the frozen list above — never from a caller.
      const result = await db
        .execute(`SELECT COUNT(*) AS n FROM ${table}`)
        .catch(() => null);
      counts[table] = result ? num(result.rows[0]?.n) : 0;
    }),
  );
  return counts;
}

/**
 * Gather every source and hand it to `redactBundle`. Each read is
 * individually fault-tolerant: a diagnostic export is most wanted when
 * something is broken, so one failing table must not deny the developer the
 * other nine.
 */
export async function collectDiagnostics(): Promise<DiagnosticBundle> {
  const [mode, health, syncRuns, apiRequests, webhookDeliveries, emulator] =
    await Promise.all([
      getMode().catch(() => "unknown"),
      getHealthChecks().catch(() => []),
      getSyncRuns(SYNC_RUN_LIMIT).catch(() => []),
      getApiLogs(API_REQUEST_LIMIT).catch(() => []),
      getEvents(WEBHOOK_DELIVERY_LIMIT).catch(() => []),
      tableCounts().catch(() => ({})),
    ]);

  return redactBundle({
    generatedAt: nowIso(),
    version: pkg.version,
    mode,
    offlinePinned: pinnedOfflineByEnv(),
    profileCount: storedProfileCount(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    env: process.env,
    syncRuns,
    health,
    apiRequests,
    webhookDeliveries,
    emulator,
  });
}
