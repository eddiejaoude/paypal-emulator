import {
  getMode,
  forwardUrlSetting,
  getProxyBaseUrl,
  getPayPalEmulatorOrigin,
  shadowedForwardUrl,
} from "@/lib/env";
import { certificateUrl, handlerWebhookId } from "@/lib/emulator/cert";
import { SDK_SHIM_CORE_PATH } from "@/lib/sdk-shim/protocol";
import { getTunnelState } from "@/lib/tunnel";
import { ConnectWizard } from "@/components/dashboard/connect-wizard";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("connect") };

// The tunnel webhook id lives in server memory — never prerender it stale.
export const dynamic = "force-dynamic";

export default async function ConnectPage() {
  const mode = await getMode();
  const tunnelWebhookId = getTunnelState().webhookId;
  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Connect your app</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Point your integration at the local emulator and build with no PayPal
          account. When you&apos;re ready, switch to PayPal&apos;s sandbox with
          a single environment change.
        </p>
      </div>

      <ConnectWizard
        mode={mode}
        proxyUrl={getProxyBaseUrl()}
        sdkShimUrl={`${getPayPalEmulatorOrigin()}${SDK_SHIM_CORE_PATH}`}
        forward={forwardUrlSetting()}
        shadowedForward={shadowedForwardUrl()}
        // The verification values come from the server, through the same
        // helpers the startup block and the wiring JSON read (#1244), so
        // Connect never recomposes one in the client and the three agree.
        webhookId={handlerWebhookId(mode, tunnelWebhookId)}
        // The tunnel id is the one to use only on the sandbox target; on the
        // emulator target the id is the emulator's, tunnel or not.
        tunnelWebhookActive={mode !== "offline" && tunnelWebhookId !== null}
        certUrl={certificateUrl()}
      />
    </div>
  );
}
