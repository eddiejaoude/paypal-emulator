import { ButtonLink } from "@/components/ui/button";
import { cn } from "@/lib/cn";

/**
 * The one Inspect control the four entry points share (API Requests, a
 * payment, the webhook drawer, a finished Test Lab run). It carried four
 * different wordings before #451; here the visible label and the accessible
 * name live once, so the docs describe one control and a screen reader hears
 * the same verb everywhere with the id it opens.
 *
 * The words are written as literal text on purpose, not pulled from a
 * constant: tests/unit/docs-references.test.ts only sees copy rendered inside
 * app/ and components/, so a label moved into a lib module would read as
 * documented but unrendered.
 *
 * The accessible name STARTS with the visible label and ends with the id
 * (#690): WCAG 2.2 SC 2.5.3 Label in Name, so a speech user who says "click
 * Inspect journey" matches the name, while a screen reader still tells the
 * links apart by the id. The old "Inspect the journey for <id>" split the
 * label with "the", so the name never contained what the link shows.
 *
 * `className` carries the one difference between the sites: the link size
 * (text-xs or text-[11px]) and the odd margin, so everything else stays here.
 */
export function InspectJourneyLink({
  id,
  className,
}: {
  id: string;
  className?: string;
}) {
  return (
    <ButtonLink
      href={`/dashboard/journeys/${encodeURIComponent(id)}`}
      variant="link"
      className={cn("text-blue-400 hover:text-blue-300", className)}
      aria-label={`Inspect journey for ${id}`}
    >
      Inspect journey
    </ButtonLink>
  );
}
