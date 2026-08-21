import Link from "next/link";
import {
  ApprovalCard,
  ApprovalChrome,
} from "@/components/approval/approval-card";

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
 */
export default async function ApprovePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 p-6">
      <div className="w-full max-w-md">
        <ApprovalChrome>
          <ApprovalCard token={token} />
        </ApprovalChrome>
        <p className="mt-4 text-center text-xs text-zinc-500">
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
