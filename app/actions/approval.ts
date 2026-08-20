"use server";

/**
 * Buyer-approval Server Action backing the /approve interstitial page.
 * Dogfoods the emulator's own approve endpoint, then resolves where the
 * "buyer" should be sent next (the order's return_url, if the create-order
 * call supplied one — with ?token=&PayerID= appended like real PayPal).
 */

import { isOffline } from "@/lib/env";
import { handleEmulatorRequest } from "@/lib/emulator/handlers";
import { getApprovalContext } from "@/lib/emulator/approval-context";

export interface ApproveOrderResult {
  success: boolean;
  error?: string;
  /** Where to send the buyer after approval (return_url flow), if anywhere. */
  returnUrl?: string;
}

function withQuery(url: string, params: Record<string, string>): string {
  const joined = new URLSearchParams(params).toString();
  return `${url}${url.includes("?") ? "&" : "?"}${joined}`;
}

export async function approveOrderAction(
  token: string,
): Promise<ApproveOrderResult> {
  if (!(await isOffline())) {
    return {
      success: false,
      error: "The emulator is disabled while Studio shows real PayPal data.",
    };
  }

  const res = await handleEmulatorRequest(
    "GET",
    ["approve"],
    {},
    new URLSearchParams({ token }),
  );
  if (res.status !== 200) {
    const body = res.body as { message?: string } | null;
    return { success: false, error: body?.message ?? "Approval failed" };
  }

  // Deliberately NO revalidatePath: it would re-render this page server-side
  // and replace the client success panel with the "already approved" state
  // mid-interaction. Studio's dashboard pages are force-dynamic, so they
  // show the new status on the next navigation regardless — matching the
  // script-path approve, which doesn't revalidate either.

  const { returnUrl } = getApprovalContext(token);
  return {
    success: true,
    returnUrl: returnUrl
      ? withQuery(returnUrl, { token, PayerID: "MOCKPAYER123" })
      : undefined,
  };
}
