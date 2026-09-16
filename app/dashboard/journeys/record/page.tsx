import type { Metadata } from "next";
import { JourneyRecording } from "@/components/dashboard/journey-recording";
import { SOURCES } from "@/lib/journey-model";
import { isOffline } from "@/lib/env";
import { buildJourneyFor, getRecordingJourney } from "@/lib/journey-store";

export const metadata: Metadata = { title: "Record a journey" };

/**
 * The guided recording session for issue #444.
 *
 * Two states, and the server decides which: an open `journeys` row means a
 * session is recording, so the page renders the guide built from the evidence
 * that row's recording id was stamped onto; no open row means the developer is
 * choosing what Studio should watch.
 *
 * The guide stays live without an activity stream of its own. The proxy emits
 * REFRESH_UI after each call it records, the header's single EventSource
 * debounces that into `router.refresh()`, and the dashboard layout is
 * force-dynamic: a step flips because the server correlated recorded evidence,
 * which is the only thing allowed to flip it.
 */
export default async function RecordJourneyPage() {
  const [open, offline] = await Promise.all([
    getRecordingJourney(),
    isOffline(),
  ]);
  const journey = open ? await buildJourneyFor(open) : null;
  return (
    <JourneyRecording
      journey={journey}
      sources={SOURCES}
      mode={offline ? "offline" : "sandbox"}
    />
  );
}
