"use server";

/**
 * Buyer-approval Server Action backing the /approve interstitial page.
 * Dogfoods the emulator's own approve endpoint, then resolves where the
 * "buyer" should be sent next (the order's return_url, if the create-order
 * call supplied one — with ?token=&PayerID= appended like real PayPal).
 *
 * Offline-only gates the mode, not the caller, so the action also goes
 * through `assertLocalRequest`: approving an order is a state change in the
 * developer's local data (#525).
 */

import {
  type ActionResult,
  assertLocalRequest,
  fail,
  requireOffline,
  refuseInSnapshot,
} from "@/app/actions/result";
import { handleEmulatorRequest } from "@/lib/emulator/handlers";
import { getApprovalContext } from "@/lib/emulator/approval-context";
import { errorBodyMessage } from "@/lib/paypal-errors";

export type ApproveOrderResult = ActionResult<{
  /** Where to send the buyer after approval (return_url flow), if anywhere. */
  returnUrl?: string;
}>;

function withQuery(url: string, params: Record<string, string>): string {
  const joined = new URLSearchParams(params).toString();
  return `${url}${url.includes("?") ? "&" : "?"}${joined}`;
}

/**
 * What the emulator said, or the sentence for when it said nothing at all.
 * The refusal a developer actually meets here is the emulator's own ("Order
 * already approved", an expired token), so this is only reached by an error
 * body carrying neither `details[0].description` nor `message` (#431).
 */
const APPROVAL_REFUSED =
  "PayPal Emulator's emulator refused that approval and gave no reason. Reload the " +
  "page to see whether it was already approved, then try again.";

export async function approveOrderAction(
  token: string,
): Promise<ApproveOrderResult> {
  await assertLocalRequest("order approval");
  const frozen = refuseInSnapshot("Approving an order");
  if (frozen) return frozen;
  const guard = await requireOffline(
    "The emulator is disabled while PayPal Emulator shows real PayPal data.",
  );
  if (guard) return guard;

  const res = await handleEmulatorRequest(
    "GET",
    ["approve"],
    {},
    new URLSearchParams({ token }),
  );
  if (res.status !== 200) {
    return fail(errorBodyMessage(res.body, APPROVAL_REFUSED));
  }

  // Deliberately NO revalidatePath: it would re-render this page server-side
  // and replace the client success panel with the "already approved" state
  // mid-interaction. PayPal Emulator's dashboard pages are force-dynamic, so they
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
