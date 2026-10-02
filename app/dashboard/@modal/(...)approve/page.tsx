import { RouteModal } from "@/components/ui/route-modal";
import { ApprovalCard } from "@/components/approval/approval-card";
import { ApprovalChrome } from "@/components/approval/approval-chrome";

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
      {/* The overlay only renders the emulator's card. A real PayPal return
          is a hard navigation from paypal.com, which the standalone page
          classifies and frames as a sandbox return (#671). */}
      <ApprovalChrome kind="emulator" footerEnd="Esc returns to the dashboard.">
        <ApprovalCard token={token} titleAs="h2" />
      </ApprovalChrome>
    </RouteModal>
  );
}
