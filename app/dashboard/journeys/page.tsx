import type { Metadata } from "next";
import { JourneysIndex } from "@/components/dashboard/journeys-index";
import { navLabel } from "@/components/layout/nav-items";
import {
  buildJourneyFor,
  getRecordingJourneyForRender,
  listJourneySummaries,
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
 * Every row is one saved `journeys` row read from its own stamped summary
 * (title, outcome, step counts), not a projection: a saved journey is
 * immutable, so it is built once at save and read back here rather than
 * re-projected on every render (Decision B, #444 review). That turns the
 * list from roughly three hundred queries into one. `listJourneySummaries`
 * returns saved journeys only, so a discarded recording is not history; the
 * open session is still built live and appears once, above the list, as the
 * session it still is.
 *
 * A server component with no subscription of its own: the proxy emits
 * REFRESH_UI after each recorded call, the header's single EventSource turns
 * that into `router.refresh()`, and the dashboard layout is force-dynamic, so
 * the open recording's row updates itself without polling.
 */
export default async function JourneysPage() {
  const [journeys, open] = await Promise.all([
    listJourneySummaries(JOURNEYS_SHOWN),
    getRecordingJourneyForRender(),
  ]);
  /* Only the open recording is projected live now; the saved rows above are
     served from their stamped summaries. */
  const recording = open ? await buildJourneyFor(open) : null;
  return <JourneysIndex journeys={journeys} recording={recording} />;
}
