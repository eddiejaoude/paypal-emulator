import type { Metadata } from "next";
import { JourneysIndex } from "@/components/dashboard/journeys-index";
import { navLabel } from "@/components/layout/nav-items";
import {
  buildJourneyFor,
  getRecordingJourney,
  listJourneyRows,
} from "@/lib/journey-store";

export const metadata: Metadata = { title: navLabel("journeys") };

/**
 * Journeys read for the list. A bound rather than a page: a developer with
 * more than fifty recorded checkouts is reading history, and the list says
 * "newest first" rather than pretending to hold all of it.
 */
const JOURNEYS_SHOWN = 50;

/**
 * The Journeys list for issues #444 and #356.
 *
 * Every row is one `journeys` row projected through lib/journey-model.ts from
 * the calls, deliveries and resource state its recording id was stamped onto
 * (lib/journey-store.ts). `listJourneyRows` returns saved journeys only, so a
 * discarded recording is not history and the open session appears once, above
 * the list, as the session it still is.
 *
 * A server component with no subscription of its own: the proxy emits
 * REFRESH_UI after each recorded call, the header's single EventSource turns
 * that into `router.refresh()`, and the dashboard layout is force-dynamic, so
 * the open recording's row updates itself without polling.
 */
export default async function JourneysPage() {
  const [rows, open] = await Promise.all([
    listJourneyRows(JOURNEYS_SHOWN),
    getRecordingJourney(),
  ]);
  /* One round of builds rather than a waterfall: each journey reads its own
     evidence, and none of them depends on another's. */
  const [journeys, recording] = await Promise.all([
    Promise.all(rows.map((row) => buildJourneyFor(row))),
    open ? buildJourneyFor(open) : null,
  ]);
  return <JourneysIndex journeys={journeys} recording={recording} />;
}
