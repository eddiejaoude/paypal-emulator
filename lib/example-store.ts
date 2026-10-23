/**
 * Whether the bundled example store (examples/nextjs-checkout) is running,
 * for the status beside the sidebar's "Open example store" link (#1030).
 *
 * The link is on every dashboard page whether or not the store was started,
 * so without this it opened a dead tab. The store is dialled from the
 * server, the way the forward target is (lib/forward-target.ts), and behind
 * GET /api/health/example-store rather than in the layout render for the
 * same reason: the probe waits up to 2s for a port that never answers, and
 * the layout sits above the dashboard's Suspense boundary.
 */
import { probeOrigin } from "@/lib/forward-target";
import { EXAMPLE_STORE_URL } from "@/lib/journey-model";

export interface ExampleStoreHealth {
  /** Whether anything answered at the store's origin. */
  reachable: boolean;
}

export async function checkExampleStore(): Promise<ExampleStoreHealth> {
  return { reachable: await probeOrigin(EXAMPLE_STORE_URL) };
}
