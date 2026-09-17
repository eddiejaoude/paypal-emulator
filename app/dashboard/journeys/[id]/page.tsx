import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { JourneyDetail } from "@/components/dashboard/journey-detail";
import {
  buildJourneyFor,
  buildJourneyForResource,
  getJourneyRow,
} from "@/lib/journey-store";

export const metadata: Metadata = { title: "Journey" };

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * One journey for issues #444 and #356, from either of the two things this
 * segment can name.
 *
 * A JOURNEY ID resolves a row in Studio's own database: the developer's own
 * recorded history, read back from the evidence its recording id was stamped
 * onto. A discarded recording is deliberately unreachable, because keeping it
 * readable would make "discard" mean "hide".
 *
 * A RESOURCE ID resolves a journey built on demand from whatever Studio
 * already recorded for that order, capture, refund or delivery. That is what
 * the Inspect action on an API request, a payment and a webhook opens (#447
 * task 9): the same rules, the same trace, and a source that claims nothing,
 * because no session was open to claim anything.
 *
 * Either way an id that names nothing is a 404 rather than a panel
 * apologising for a lookup the server could have done.
 *
 * `?saved=1` is written by the record page's Save journey, which navigates
 * here instead of showing a confirmation screen of its own.
 */
export default async function JourneyDetailPage({
  params,
  searchParams,
}: PageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const row = await getJourneyRow(id);
  if (row && row.status === "discarded") notFound();
  const journey = row
    ? await buildJourneyFor(row)
    : await buildJourneyForResource(id);
  if (!journey) notFound();
  return <JourneyDetail journey={journey} arrived={query.saved === "1"} />;
}
