import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { JourneyDetail } from "@/components/dashboard/journey-detail";
import { buildJourneyFor, getJourneyRow } from "@/lib/journey-store";

export const metadata: Metadata = { title: "Journey" };

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * One saved journey for issues #444 and #356: the developer's own recorded
 * history, read back from the evidence its recording id was stamped onto.
 *
 * A journey is a row in Studio's own database, so the server can answer for
 * it: an id that names no row, or one whose recording was discarded, is a
 * 404 rather than a panel apologising for a lookup it could have done. A
 * discarded recording is deliberately unreachable by id, because keeping it
 * readable would make "discard" mean "hide".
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
  if (!row || row.status === "discarded") notFound();
  const journey = await buildJourneyFor(row);
  return <JourneyDetail journey={journey} arrived={query.saved === "1"} />;
}
