import { Explanation } from "@/components/ui/explanation";

/**
 * How far Advance to date… has billed a subscription ahead of the real
 * calendar: the date its latest sale is dated, beside the next billing date,
 * with the real date in the explanation. Nothing when it has not been
 * advanced past today.
 *
 * On the Subscriptions list and the subscription page, which read `day`
 * from the same sales ledger (simulatedBillingDays in lib/emulator/sales.ts).
 */
export function SimulatedToChip({
  day,
  today,
}: {
  day: string | undefined;
  today: string;
}) {
  if (!day) return null;
  const sentence = `Billing for this subscription has been simulated up to ${day}. Real date: ${today}.`;
  return (
    // Free to wrap: a chip held on one line widened the Next billing column
    // by half again and squeezed every other column into more lines.
    <Explanation
      wrapperClassName="mt-1 flex"
      className="border border-violet-900/60 bg-violet-950/40 px-1.5 py-0.5 text-left text-[10px] font-medium text-violet-400"
      explanation={sentence}
      accessibleName={`Simulated to ${day}. ${sentence}`}
      align="start"
    >
      Simulated to {day}
    </Explanation>
  );
}
