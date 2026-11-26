import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { inspectId } from "@/lib/inspect";
import { InspectMatches, InspectNotFound } from "../inspect-views";

interface PageProps {
  params: Promise<{ id: string }>;
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  return { title: `Inspect ${id}` };
}

/**
 * Paste any id, see what it is (#1223). The command palette's fallthrough
 * opens this for a query that matches nothing it indexes.
 *
 * One record with the id redirects to its page, on the Resource JSON tab
 * where the page has one. Several are listed by kind, because an id string
 * is only unique within a kind. None says so, with the recorded calls that
 * mention the id.
 *
 * Next hands the page the segment already decoded (its route matcher runs
 * decodeURIComponent on every dynamic param), so `/dashboard/inspect/..%2Fx`
 * arrives as `../x`, and the page names it exactly as it arrived rather
 * than decoding it a second time. The refusal does not depend on which form
 * arrives: `/`, `.` and `%` all fail the id pattern, so no store is asked
 * about either (lib/inspect.ts).
 */
export default async function InspectPage({ params }: PageProps) {
  const { id } = await params;
  const result = await inspectId(id);
  if (result.kind === "found") {
    const [only] = result.matches;
    if (only && result.matches.length === 1) redirect(only.href);
    return <InspectMatches id={id} matches={result.matches} />;
  }
  return (
    <InspectNotFound
      id={id}
      mentions={
        result.kind === "none"
          ? { calls: result.mentions, total: result.mentionTotal }
          : null
      }
    />
  );
}
