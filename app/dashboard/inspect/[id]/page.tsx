import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { inspectId } from "@/lib/inspect";
import { InspectMatches, InspectNotFound } from "../inspect-views";

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * The segment as the developer typed it, for the page to name. A value
 * that does not decode is shown as it arrived: it is refused either way,
 * and naming it is all the page does with it.
 */
function shown(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

export async function generateMetadata({
  params,
}: PageProps): Promise<Metadata> {
  const { id } = await params;
  return { title: `Inspect ${shown(id)}` };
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
 * The segment is checked against the id pattern as it arrives, not after
 * decoding: a real id has nothing to decode, and a `%2F` or `..` fails the
 * pattern either way, so no store is asked about it (lib/inspect.ts).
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
      id={shown(id)}
      mentions={
        result.kind === "none"
          ? { calls: result.mentions, total: result.mentionTotal }
          : null
      }
    />
  );
}
