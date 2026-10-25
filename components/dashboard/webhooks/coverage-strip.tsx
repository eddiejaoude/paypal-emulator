/**
 * The page's numbers: the four delivery tiles, and directly under them the
 * server-rendered handler-coverage panel they summarise — a collapsible chip
 * strip, so the endpoints and the event feed below get the full page width.
 */

import React from "react";
import { Card } from "@/components/ui/card";

export function CoverageStrip({
  total,
  delivered,
  deliveredSamples,
  failed,
  blocked,
  coverage,
}: {
  /** Total events across all pages. */
  total: number;
  delivered: number;
  /**
   * How many of `delivered` are seeded samples. The tile counts the feed as
   * listed, samples included, so it says how many of them are fixtures
   * rather than letting a fresh offline start read as 12 real deliveries.
   */
  deliveredSamples: number;
  failed: number;
  /**
   * Deliveries PayPal Emulator refused to forward — never mixed into `failed`, which
   * means "your handler didn't accept it".
   */
  blocked: number;
  /** Server-rendered handler-coverage panel (RSC passed through as a slot). */
  coverage?: React.ReactNode;
}) {
  return (
    <>
      {/* Stats */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Card>
          <p className="text-xs text-zinc-400">Total Events</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-zinc-50">
            {total}
          </p>
        </Card>
        <Card>
          <p className="text-xs text-zinc-400">Delivered</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-green-400">
            {delivered}
          </p>
          {deliveredSamples > 0 && (
            <p className="mt-1 text-xs text-zinc-400">
              Includes {deliveredSamples} seeded{" "}
              {deliveredSamples === 1 ? "sample" : "samples"}
            </p>
          )}
        </Card>
        <Card>
          <p className="text-xs text-zinc-400">Failed</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold ${failed > 0 ? "text-red-400" : "text-zinc-50"}`}
          >
            {failed}
          </p>
        </Card>
        <Card title="Deliveries PayPal Emulator refused to forward because they failed signature verification. Not handler failures: your app never saw them.">
          <p className="text-xs text-zinc-400">Blocked</p>
          <p
            className={`mt-2 font-mono text-2xl font-semibold ${blocked > 0 ? "text-orange-400" : "text-zinc-50"}`}
          >
            {blocked}
          </p>
        </Card>
      </div>

      {/* Handler coverage (server-rendered slot) — a collapsible chip strip
            directly under the stat cards it summarises, so the endpoints and
            the event feed below it get the full width of the page. */}
      {coverage}
    </>
  );
}
