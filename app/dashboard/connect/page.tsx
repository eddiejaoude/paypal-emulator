import {
  getMode,
  getMockPublicUrl,
  getForwardUrl,
  getProxyBaseUrl,
  getStudioOrigin,
} from "@/lib/env";
import { SDK_SHIM_CORE_PATH } from "@/lib/sdk-shim/protocol";
import { getTunnelState } from "@/lib/tunnel";
import { ConnectWizard } from "@/components/dashboard/connect-wizard";

import type { Metadata } from "next";
import { navLabel } from "@/components/layout/nav-items";

export const metadata: Metadata = { title: navLabel("connect") };

// The tunnel webhook id lives in server memory — never prerender it stale.
export const dynamic = "force-dynamic";

export default async function ConnectPage() {
  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">Connect your app</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Point your integration at Studio&apos;s emulator and build with no
          PayPal account. When you&apos;re ready, switch to PayPal&apos;s
          sandbox with a single environment change.
        </p>
      </div>

      <ConnectWizard
        mode={await getMode()}
        mockUrl={getMockPublicUrl()}
        proxyUrl={getProxyBaseUrl()}
        sdkShimUrl={`${getStudioOrigin()}${SDK_SHIM_CORE_PATH}`}
        forwardUrl={getForwardUrl()}
        tunnelWebhookId={getTunnelState().webhookId}
      />
    </div>
  );
}
