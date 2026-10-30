import { explorerOperationHref } from "@/lib/inspect-id";
import { ButtonLink } from "@/components/ui/button";

/**
 * An object page's way into the API Explorer (#1223): the resource's GET,
 * opened with its id already in the path, so the developer can send the
 * same read their app makes and see PayPal Emulator's answer for it. Only
 * the id travels in the URL (lib/inspect-id.ts).
 *
 * The accessible name starts with the visible label (WCAG 2.5.3, the rule
 * InspectJourneyLink follows) and names the operation, so two of these on
 * one page could be told apart.
 */
export function OpenInExplorer({
  operation,
  id,
}: {
  /** The catalog operation id, e.g. "GET /v2/checkout/orders/{id}". */
  operation: string;
  id: string;
}) {
  return (
    <ButtonLink
      href={explorerOperationHref(operation, id)}
      variant="default"
      size="md"
      aria-label={`Open in API Explorer: ${operation}`}
    >
      Open in API Explorer
    </ButtonLink>
  );
}
