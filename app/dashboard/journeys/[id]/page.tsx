import type { Metadata } from "next";
import { JourneyDetailMockup } from "@/components/dashboard/journey-detail-mockup";

export const metadata: Metadata = { title: "Journey" };

/**
 * One saved journey, interaction-only prototype for issues #444 and #356. The
 * recordings, the example journeys, and every piece of evidence behind a
 * checked step are fixed example data, so the read-only history a developer
 * lands on after "Stop and save" can be reviewed before the recording-session
 * id and the server-side correlation contracts exist.
 *
 * The id is resolved inside the client component with useParams, not awaited
 * here: a saved journey lives in this browser's localStorage, so the server
 * has nothing to look it up in and nothing to await.
 */
export default function JourneyDetailPage() {
  return <JourneyDetailMockup />;
}
