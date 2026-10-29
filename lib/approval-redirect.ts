/**
 * Where PayPal Emulator's offline approval page sends the buyer next (#1191).
 *
 * Pure and client-safe (no `server-only` import): the Server Action builds
 * the approve leg on the server (app/actions/approval.ts), the approval
 * buttons build the cancel leg in the browser
 * (components/approval/approve-buttons.tsx). One module, so the two cannot
 * disagree about the query.
 *
 * The query is the one PayPal appends, which lib/approval-return.ts already
 * reads on a real sandbox return:
 *
 *   subscription or plan change  →  ?subscription_id=I-…&ba_token=BA-…&token=EC-…
 *   order approved               →  ?token=<order id>&PayerID=MOCKPAYER123
 *   order cancelled              →  ?token=<order id>
 *
 * PayPal's reference does not spell out the subscription cancel query, and
 * sandbox's has not been measured (it needs a signed-in buyer), so cancel
 * sends the same three parameters as approve.
 */

/** The buyer's two choices on the approval page. */
export type ApprovalOutcome = "approved" | "cancelled";

/** The PayerID every offline order approval returns with. */
const MOCK_PAYER_ID = "MOCKPAYER123";

/**
 * `base` with PayPal's return query for `id` and `outcome` appended (see the
 * module comment). A subscription is told apart by its `I-` prefix, the test
 * the approval card (components/approval/approval-card.tsx) and the approve
 * handler (lib/emulator/handlers/approve.ts) route on; a plan change
 * approves the same subscription id. Its `ba_token` and `token` are PayPal
 * Emulator placeholders derived from the id, so one subscription always
 * returns the same values; they are not PayPal tokens.
 */
export function approvalRedirectUrl(
  base: string,
  id: string,
  outcome: ApprovalOutcome,
): string {
  let params: Record<string, string>;
  if (id.startsWith("I-")) {
    const suffix = id.slice("I-".length);
    params = {
      subscription_id: id,
      ba_token: `BA-${suffix}`,
      token: `EC-${suffix}`,
    };
  } else if (outcome === "approved") {
    params = { token: id, PayerID: MOCK_PAYER_ID };
  } else {
    params = { token: id };
  }
  const joined = new URLSearchParams(params).toString();
  return `${base}${base.includes("?") ? "&" : "?"}${joined}`;
}
