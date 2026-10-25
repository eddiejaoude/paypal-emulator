import type { Metadata } from "next";
import { JourneyRecording } from "@/components/dashboard/journey-recording";
import { DEFAULT_SOURCE, SOURCES } from "@/lib/journey-model";
import { isOffline } from "@/lib/env";
import {
  buildJourneyFor,
  getRecordingJourneyForRender,
} from "@/lib/journey-store";

export const metadata: Metadata = { title: "Record a journey" };

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The guided recording session for issue #444.
 *
 * Two states, and the server decides which: an open `journeys` row means a
 * session is recording, so the page renders the guide built from the evidence
 * that row's recording id was stamped onto; no open row means the developer is
 * choosing what PayPal Emulator should watch.
 *
 * The guide stays live without an activity stream of its own. The proxy emits
 * REFRESH_UI after each call it records, the header's single EventSource
 * debounces that into `router.refresh()`, and the dashboard layout is
 * force-dynamic: a step flips because the server correlated recorded evidence,
 * which is the only thing allowed to flip it.
 *
 * `?source=` is resolved here rather than with useSearchParams in the client
 * component: this is a Server Component page, so it reads the search param from
 * its prop and passes the chosen source down, the way the sibling journey route
 * reads `?saved=1` (the installed guidance in
 * node_modules/next/dist/docs/01-app/03-api-reference/04-functions/use-search-params.md).
 */
export default async function RecordJourneyPage({ searchParams }: PageProps) {
  const [open, offline, query] = await Promise.all([
    getRecordingJourneyForRender(),
    isOffline(),
    searchParams,
  ]);
  const journey = open ? await buildJourneyFor(open) : null;
  const asked = query.source;
  const initialSource =
    SOURCES.find((source) => source.id === asked)?.id ?? DEFAULT_SOURCE.id;
  return (
    <JourneyRecording
      journey={journey}
      sources={SOURCES}
      mode={offline ? "offline" : "sandbox"}
      initialSource={initialSource}
    />
  );
}
