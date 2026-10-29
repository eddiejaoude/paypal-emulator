import Link from "next/link";
import { ApprovalCard } from "@/components/approval/approval-card";
import { ApprovalChrome } from "@/components/approval/approval-chrome";
import { RealApprovalCard } from "@/components/approval/real-approval-card";
import {
  classifyApprovalReturn,
  type ApprovalReturnParams,
} from "@/lib/approval-return";
import { isOffline } from "@/lib/env";
import { isLocalOrigin } from "@/lib/request-origin";
import { SDK_SHIM_ID, SDK_SHIM_PARAMS } from "@/lib/sdk-shim/protocol";

/**
 * The two parameters PayPal Emulator's v6 SDK shim adds when it opens this page as its
 * checkout popup (#620, lib/sdk-shim/protocol.ts).
 */
type ApprovePageParams = ApprovalReturnParams & {
  [SDK_SHIM_PARAMS.shim]?: string;
  [SDK_SHIM_PARAMS.openerOrigin]?: string;
};

/**
 * The buyer approval interstitial — what the emulator's approve link opens in
 * a browser. Real PayPal shows the buyer a checkout page with approve and
 * cancel as genuine choices; this page gives offline integrations the same
 * two paths (scripts hitting /api/mock/approve directly still approve
 * instantly). Local-only like everything else: the tunnel host gate 404s it.
 *
 * This standalone page serves hard navigations — an app's redirect, a pasted
 * approve link. Reaching /approve from inside the dashboard is intercepted
 * by app/dashboard/@modal/(...)approve and renders the same ApprovalCard as
 * an overlay instead.
 *
 * In sandbox mode a REAL PayPal buyer is redirected here after approving
 * on paypal.com. classifyApprovalReturn reads the query PayPal appends
 * (subscription_id + ba_token, or token + PayerID) to tell that return from
 * the emulator flow; RealApprovalCard then fetches the resource and shows its
 * real status. Offline never reaches that branch, so no PayPal call is ever
 * made from the offline server.
 *
 * Opened by PayPal Emulator's v6 SDK shim, the page also tells the app's window when
 * the buyer has chosen, so the shim can fire onApprove or onCancel. It only
 * ever tells a loopback origin: PayPal Emulator is a local tool, and the shim's page
 * is the developer's app on this machine.
 */
export default async function ApprovePage({
  searchParams,
}: {
  searchParams: Promise<ApprovePageParams>;
}) {
  const params = await searchParams;
  const offline = await isOffline();
  const ret = offline
    ? ({ kind: "emulator" } as const)
    : classifyApprovalReturn(params);
  const opener = params[SDK_SHIM_PARAMS.openerOrigin];
  const shimOpenerOrigin =
    params[SDK_SHIM_PARAMS.shim] === SDK_SHIM_ID &&
    opener !== undefined &&
    isLocalOrigin(opener)
      ? new URL(opener).origin
      : undefined;

  // The one <main> on the page, around everything it shows (#670): /approve
  // sits outside the dashboard layout that supplies <main id="main">
  // everywhere else, so without this a screen reader user arriving from
  // PayPal's redirect has no main region to jump to. The card's title is the
  // page's <h1>.
  return (
    <main className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
      <div className="w-full max-w-md">
        <ApprovalChrome
          kind={ret.kind}
          footerEnd={
            <Link
              href="/dashboard"
              className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
            >
              Back to PayPal Emulator
            </Link>
          }
        >
          {ret.kind === "emulator" ? (
            // A subscription returns with PayPal's query
            // (lib/approval-redirect.ts), where `token` is a placeholder EC
            // token and `subscription_id` names it. Offline, a return to this
            // page (what the Test Lab's subscriptions send) must still find
            // the subscription rather than an order called EC-….
            <ApprovalCard
              token={params.subscription_id ?? params.token}
              shimOpenerOrigin={shimOpenerOrigin}
              titleAs="h1"
            />
          ) : (
            <RealApprovalCard ret={ret} />
          )}
        </ApprovalChrome>
      </div>
    </main>
  );
}
