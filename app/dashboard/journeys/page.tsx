import type { Metadata } from "next";
import { JourneysIndexMockup } from "@/components/dashboard/journeys-index-mockup";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("journeys") };

/**
 * Interaction-only prototype for issues #444 and #356. The list, the saved
 * journeys behind it and the example journeys it links to are fixed example
 * data, so the workflow can be reviewed before the recording-session id, the
 * journey query and the correlation contracts are implemented.
 */
export default function JourneysPage() {
  return <JourneysIndexMockup />;
}
