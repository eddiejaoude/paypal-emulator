import Link from "next/link";
import { IconWarn } from "@/components/ui/icons";
import { chaosEnabled, chaosSummary, type ChaosSettings } from "@/lib/chaos";

/**
 * The header's chaos warning: shown ONLY while the emulator is deliberately
 * being made to fail (lib/chaos.ts).
 *
 * Chaos is the one PayPal Emulator setting that makes correct code look broken, and it
 * outlives the tab that set it — a 30% error rate configured on Monday is
 * still there on Tuesday, turning every capture into a mystery. So while it
 * is on, every dashboard page says so, in amber, next to the other status
 * chips, and links straight to the switch that turns it off — the Testing tab
 * that holds it, plus the `#chaos` anchor so the section is scrolled to
 * rather than merely on screen somewhere.
 *
 * Server-rendered from the settings the layout already read (#94): no mount
 * fetch, no pop-in, and nothing to keep in sync — the chip cannot disagree
 * with the emulator because it is reading the same values the emulator will.
 */
export function ChaosChip({ chaos }: { chaos: ChaosSettings }) {
  if (!chaosEnabled(chaos)) return null;

  return (
    <Link
      href="/dashboard/settings?tab=testing#chaos"
      data-testid="chaos-chip"
      title={`Chaos is on: ${chaosSummary(chaos)}. Click to change it in Settings.`}
      className="toolbar-chip toolbar-enter flex h-11 items-center gap-1.5 rounded-md border border-amber-900/50 bg-amber-950/30 px-2.5 text-xs font-medium text-amber-300 hover:border-amber-700 hover:bg-amber-950/60 md:h-auto md:py-1.5"
    >
      <IconWarn size={11} />
      <span>Chaos</span>
      <span className="hidden font-mono text-[10px] text-amber-400/90 sm:inline">
        {chaosSummary(chaos)}
      </span>
    </Link>
  );
}
