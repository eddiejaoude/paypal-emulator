import { RouteModal } from "@/components/ui/route-modal";
import {
  ApprovalCard,
  ApprovalChrome,
} from "@/components/approval/approval-card";

/**
 * Intercepts /approve when navigated to from inside the dashboard: the same
 * buyer consent renders as an overlay on top of the page you were on, so
 * approving a plan change or an order doesn't lose your place. Hard
 * navigations (an app's redirect, a pasted link, a refresh) bypass this and
 * get the standalone /approve page.
 */
export default async function ApproveOverlay({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;

  return (
    <RouteModal label="Simulated buyer approval">
      <ApprovalChrome>
        <ApprovalCard token={token} titleAs="h2" />
      </ApprovalChrome>
      <p className="mt-4 text-center text-xs text-zinc-400">
        Simulated buyer approval: no account, no money. Esc returns to the
        dashboard.
      </p>
    </RouteModal>
  );
}
