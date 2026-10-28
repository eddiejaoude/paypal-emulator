import type { ApprovalReturn } from "@/lib/approval-return";
import { MODE_LABEL } from "@/lib/mode-copy";
import {
  environmentChipStyles,
  type Environment,
} from "@/components/ui/environment-chip";

/**
 * The frame around every buyer approval card: the standalone /approve page
 * (emulator and real PayPal returns alike) and the dashboard's overlay. Its
 * own module rather than beside ApprovalCard because it is pure presentation:
 * it reads no store and makes no PayPal call, whatever card it wraps.
 */

/**
 * What the chrome says about where the approval happened. The emulator's
 * approval is simulated: no buyer account, no money. A real return is not:
 * the buyer signed in to a PayPal sandbox account and approved (or
 * cancelled) a real sandbox resource, so calling it "offline" or "simulated"
 * would be false on the one page a developer reads after PayPal's redirect
 * (#671). Sandbox money is still never real money, which the line says.
 */
const CHROME_COPY: Record<
  "emulator" | "sandbox",
  { badge: string; hue: Environment; footer: string }
> = {
  emulator: {
    badge: "Offline checkout",
    hue: "emulator",
    footer: "Simulated buyer approval: no account, no money.",
  },
  sandbox: {
    badge: MODE_LABEL.sandbox,
    hue: "sandbox",
    footer: "Returned from PayPal's sandbox: no real money moved.",
  },
};

/**
 * The "PayPal Emulator" header and its badge, the card box, and the line under
 * it. `kind` is the return's classification (lib/approval-return.ts): only
 * the emulator's own approval is framed as a simulation. `footerEnd` follows
 * that line: the standalone page's way back, or the overlay's Esc hint.
 */
export function ApprovalChrome({
  kind,
  footerEnd,
  children,
}: {
  kind: ApprovalReturn["kind"];
  footerEnd: React.ReactNode;
  children: React.ReactNode;
}) {
  const copy = CHROME_COPY[kind === "emulator" ? "emulator" : "sandbox"];
  return (
    <>
      <div className="mb-4 flex items-center justify-center gap-2">
        <span className="font-semibold text-zinc-200">PayPal Emulator</span>
        <span
          className={`rounded border px-2 py-0.5 text-[10px] font-medium ${environmentChipStyles[copy.hue]}`}
        >
          {copy.badge}
        </span>
      </div>
      <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-6">
        {children}
      </div>
      {/* zinc-400, not zinc-500: at 12px on zinc-950 the latter is 4.12:1,
          under the 4.5:1 WCAG AA floor the a11y audit enforces (#80). */}
      <p className="mt-4 text-center text-xs text-zinc-400">
        {copy.footer} {footerEnd}
      </p>
    </>
  );
}
