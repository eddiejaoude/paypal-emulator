/**
 * The seeded-sample mark for a webhook row that is a link (#1018): the
 * Overview's recent deliveries. The Webhooks feed marks the same rows with
 * an Explanation button, which cannot nest inside a link, so this uses the
 * focusable chip the payments rows beside it already carry.
 *
 * Nothing for a real delivery. On a seeded row the chip's sentence is the one
 * the feed puts on the status while every attempt is a fixture, since a link
 * row's badge has no explanation of its own to override.
 */

import { ProvenanceChip } from "@/components/dashboard/payment-provenance";
import {
  SAMPLE_ATTEMPT_EXPLANATION,
  SAMPLE_EXPLANATION,
  SAMPLE_LABEL,
  isMockEvent,
  isUntouchedSample,
} from "@/lib/webhook-health";
import type { WebhookEventSummary } from "@/types";

export function SeededSampleChip({
  event,
  className,
}: {
  event: Pick<WebhookEventSummary, "id" | "attempts">;
  /** Extra layout classes only: margin, alignment. */
  className?: string;
}) {
  if (!isMockEvent(event)) return null;

  return (
    <ProvenanceChip
      label={SAMPLE_LABEL}
      hue="inert"
      tooltip={
        isUntouchedSample(event)
          ? SAMPLE_ATTEMPT_EXPLANATION
          : SAMPLE_EXPLANATION
      }
      className={className}
    />
  );
}
