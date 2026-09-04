import Link from "next/link";
import {
  ApprovalCard,
  ApprovalChrome,
} from "@/components/approval/approval-card";
import { RealApprovalCard } from "@/components/approval/real-approval-card";
import {
  classifyApprovalReturn,
  type ApprovalReturnParams,
} from "@/lib/approval-return";
import { getMode, isOffline, liveWritesEnabled } from "@/lib/env";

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
 * In sandbox/live mode a REAL PayPal buyer is redirected here after approving
 * on paypal.com. classifyApprovalReturn reads the query PayPal appends
 * (subscription_id + ba_token, or token + PayerID) to tell that return from
 * the emulator flow; RealApprovalCard then fetches the resource and shows its
 * real status. Offline never reaches that branch, so no PayPal call is ever
 * made from the offline server.
 */
export default async function ApprovePage({
  searchParams,
}: {
  searchParams: Promise<ApprovalReturnParams>;
}) {
  const params = await searchParams;
  const offline = await isOffline();
  const ret = offline
    ? ({ kind: "emulator" } as const)
    : classifyApprovalReturn(params);

  // A read is always allowed; whether the buyer's next step (an order capture)
  // can be taken FROM Studio is gated in live mode — computed on the server so
  // no client can widen it.
  const writesAllowed =
    ret.kind === "real-order" && !ret.cancelled
      ? (await getMode()) !== "live" || liveWritesEnabled()
      : false;

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
      <div className="w-full max-w-md">
        <ApprovalChrome>
          {ret.kind === "emulator" ? (
            <ApprovalCard token={params.token} />
          ) : (
            <RealApprovalCard ret={ret} writesAllowed={writesAllowed} />
          )}
        </ApprovalChrome>
        {/* zinc-400, not zinc-500: at 12px on zinc-950 the latter is 4.12:1,
            under the 4.5:1 WCAG AA floor the a11y audit enforces (#80). */}
        <p className="mt-4 text-center text-xs text-zinc-400">
          Simulated buyer approval — no account, no money.{" "}
          <Link
            href="/dashboard"
            className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
          >
            Back to Studio
          </Link>
        </p>
      </div>
    </div>
  );
}
