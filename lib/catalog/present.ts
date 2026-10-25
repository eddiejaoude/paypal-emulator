/**
 * How a catalog diff, a catalog failure, and the environment Apply targets are
 * presented — one projection, one error mapping, one set of target words,
 * shared by every surface.
 *
 * Four callers used to project a CatalogDiff into JSON by hand (the control
 * route's three actions and the MCP tool) and three used to map a catalog
 * error to a message (the route, the Server Actions, the dashboard view). Each
 * copy was a chance for `drift` to mean something slightly different, or for a
 * new change kind to be counted on one surface and dropped on another.
 *
 * Pure and framework-free: no fetch, no DB, no `server-only`, so the control
 * route, the Server Actions, the MCP tool, the dashboard's Server Component,
 * its Apply button (a Client Component) and the unit tests all share it.
 */

import type { PayPalEmulatorMode } from "@/lib/env";
import {
  hasPendingWork,
  type CatalogDiff,
  type Change,
  type LivePlan,
} from "@/lib/catalog/diff";
import { CatalogError } from "@/lib/catalog/errors";

/**
 * What Apply reconciles, in words. Offline it's PayPal Emulator's own emulator and
 * nothing leaves the machine; in sandbox it's the developer's real PayPal
 * sandbox account — the button and the status banner both have to say which,
 * because "in sync" means nothing without naming what with.
 */
export function catalogTargetLabel(mode: PayPalEmulatorMode): string {
  return mode === "offline" ? "the offline emulator" : "your PayPal sandbox";
}

/** The Apply button's own label — short, and still names the target. */
export function catalogApplyLabel(mode: PayPalEmulatorMode): string {
  return mode === "offline" ? "Apply to offline emulator" : "Apply to sandbox";
}

/** The wire shape every catalog surface reports a diff as. */
export interface CatalogDiffSummary {
  summary: CatalogDiff["summary"];
  /** True when an immutable change refuses the whole apply. */
  blocked: boolean;
  /** True when applying would create or change something. */
  drift: boolean;
  changes: Change[];
  /** Plans this catalog minted once and no longer describes. */
  orphaned: LivePlan[];
}

/**
 * Project a diff for a client — the API route, the MCP tool, the CLI. Includes
 * the change list: the same payload answers "is there drift?" and "what
 * exactly changed?", so a caller never has to make a second request to explain
 * a non-zero count.
 */
export function summarizeDiff(diff: CatalogDiff): CatalogDiffSummary {
  return {
    summary: diff.summary,
    blocked: diff.blocked,
    drift: hasPendingWork(diff),
    changes: diff.changes,
    orphaned: diff.orphaned,
  };
}

/** A catalog failure, named and with the HTTP status that fits it. */
export interface CatalogErrorMessage {
  /** Stable machine name — the CLI prints it and the e2e specs assert it. */
  name: string;
  message: string;
  status: number;
}

/**
 * Classify anything thrown by the catalog engine.
 *
 * A problem in paypal.catalog.ts is the developer's to fix (400); everything
 * else — a PayPal 4xx/5xx, a network failure — is a 500 carrying its own
 * message.
 */
export function catalogErrorMessage(err: unknown): CatalogErrorMessage {
  if (err instanceof CatalogError) {
    return { name: "CATALOG_INVALID", message: err.message, status: 400 };
  }
  return {
    name: "CATALOG_ERROR",
    message: err instanceof Error ? err.message : String(err),
    status: 500,
  };
}
