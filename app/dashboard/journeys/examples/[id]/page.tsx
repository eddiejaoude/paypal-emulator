import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { JourneyDetail } from "@/components/dashboard/journey-detail";
import { getJourneyExample } from "@/lib/journey-examples";

export const metadata: Metadata = { title: "Example journey" };

interface PageProps {
  params: Promise<{ id: string }>;
}

/** Static examples resolve only inside their collision-free route namespace. */
export default async function ExampleJourneyPage({ params }: PageProps) {
  const { id } = await params;
  const example = getJourneyExample(id);
  if (!example) notFound();

  return (
    <JourneyDetail
      journey={example.journey}
      arrived={false}
      illustrative={{
        action: example.action,
        actionDescription: example.actionDescription,
      }}
    />
  );
}
