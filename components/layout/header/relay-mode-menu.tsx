/**
 * The two ways PayPal Emulator can receive PayPal's webhooks, offered only while
 * neither is running: a Cloudflare tunnel (PayPal pushes, signatures intact)
 * or polling (PayPal Emulator pulls, forwards PayPal Emulator-signed). They are mutually
 * exclusive, which is why one menu picks between them rather than two chips
 * competing in the toolbar.
 */

import { Button } from "@/components/ui/button";

export function RelayModeMenu({
  onStartTunnel,
  onStartPolling,
}: {
  onStartTunnel: () => void;
  onStartPolling: () => void;
}) {
  return (
    <div
      role="menu"
      aria-label="Webhook relay mode"
      className="overlay-enter absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 shadow-xl"
    >
      <Button
        variant="ghost"
        size="none"
        role="menuitem"
        onClick={onStartTunnel}
        className="w-full flex-col items-start rounded-md px-3 py-2 text-left hover:bg-zinc-800"
      >
        <p className="text-xs font-medium text-zinc-200">Cloudflare tunnel</p>
        <p className="mt-0.5 text-[11px] text-zinc-400">
          Public URL: PayPal pushes deliveries in real time, signatures intact.
          Needs the cloudflared binary.
        </p>
      </Button>
      <Button
        variant="ghost"
        size="none"
        role="menuitem"
        onClick={onStartPolling}
        className="w-full flex-col items-start rounded-md px-3 py-2 text-left hover:bg-zinc-800"
      >
        <p className="text-xs font-medium text-zinc-200">
          Poll PayPal <span className="text-zinc-400">(no tunnel)</span>
        </p>
        <p className="mt-0.5 text-[11px] text-zinc-400">
          PayPal Emulator pulls new events every few seconds: no inbound
          connectivity, works behind firewalls. Forwards are PayPal
          Emulator-signed and verify through PayPal Emulator&apos;s API base.
        </p>
      </Button>
    </div>
  );
}
