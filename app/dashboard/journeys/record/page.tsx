import type { Metadata } from "next";
import { JourneyRecordingMockup } from "@/components/dashboard/journey-recording-mockup";

export const metadata: Metadata = { title: "Record a journey" };

/**
 * Interaction-only prototype for issue #444. The recordings, the activity that
 * arrives during a session, and every piece of evidence behind a checked step
 * are fixed example data, so the guided experience can be reviewed before the
 * recording-session id, the activity stream, and the server-side correlation
 * contracts exist.
 *
 * The Journeys empty state is rendered here as the guide's first stage rather
 * than on /dashboard/journeys, so this branch reviews end to end without
 * editing the #356 inspector route that the same directory owns.
 */
export default function RecordJourneyPage() {
  return <JourneyRecordingMockup />;
}
