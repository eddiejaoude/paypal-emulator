import type { Metadata } from "next";
import { JourneyInspectorMockup } from "@/components/dashboard/journey-inspector-mockup";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("journeys") };

/**
 * Interaction-only prototype for issue #356. The trace is intentionally fed
 * by fixed example data so the product shape can be reviewed before the data
 * query and correlation contracts are implemented.
 */
export default function JourneysPage() {
  return <JourneyInspectorMockup />;
}
