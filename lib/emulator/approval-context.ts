import "server-only";
import {
  classifyReturnUrl,
  ignoredReturnUrl,
  type IgnoredReturnUrl,
} from "@/lib/approval-redirect";

/**
 * Per-resource approval context: the return_url / cancel_url a create (or a
 * subscription revise) supplied. The approval page uses them to redirect the
 * "buyer" back into the developer's app with the query real PayPal appends
 * (lib/approval-redirect.ts: ?token=&PayerID= for an order,
 * ?subscription_id=&ba_token=&token= for a subscription), which is what makes
 * return and onCancel handling testable offline.
 *
 * An order names them in `payment_source.paypal.experience_context`, PayPal's
 * current field, or in the deprecated top-level `application_context`; a
 * subscription only has the latter. The caller passes every context the
 * request carries, most current first, and each URL is taken from the first
 * one that supplies a value PayPal Emulator will follow (#838).
 * https://developer.paypal.com/docs/api/orders/v2/#definition-paypal_wallet_experience_context
 *
 * A value it will not follow (a `javascript:` URL, a relative path) is kept
 * as refused, by value, when no context supplies one it will, so the page
 * can tell "no URL sent" from "URL sent and refused" and say which (#1191).
 *
 * In-memory on purpose: approval context matters for minutes, not restarts,
 * and real PayPal's checkout session is similarly ephemeral. globalThis
 * keeps it across dev HMR.
 */

export interface ApprovalContext {
  returnUrl?: string;
  cancelUrl?: string;
  /** A return_url sent and refused, when no context supplied one to follow. */
  ignoredReturnUrl?: IgnoredReturnUrl;
  /** A cancel_url sent and refused, when no context supplied one to follow. */
  ignoredCancelUrl?: IgnoredReturnUrl;
}

const MAX_ENTRIES = 500;

const globalForApproval = globalThis as unknown as {
  __paypalEmulatorApprovalContext?: Map<string, ApprovalContext>;
};

function store(): Map<string, ApprovalContext> {
  return (globalForApproval.__paypalEmulatorApprovalContext ??= new Map());
}

/**
 * The URL to follow for `key`: the first context, in precedence order, whose
 * value classifyReturnUrl follows. Failing that, the first refused value, so
 * an unusable `experience_context` URL beside a valid `application_context`
 * one is never reported.
 */
function resolveUrl(
  contexts: readonly unknown[],
  key: string,
): { url?: string; ignored?: IgnoredReturnUrl } {
  let ignored: IgnoredReturnUrl | undefined;
  for (const context of contexts) {
    if (typeof context !== "object" || context === null) continue;
    const verdict = classifyReturnUrl(
      (context as Record<string, unknown>)[key],
    );
    if (!verdict) continue;
    if ("ok" in verdict) return { url: verdict.ok };
    ignored ??= ignoredReturnUrl(verdict);
  }
  return { ignored };
}

export function rememberApprovalContext(
  orderId: string,
  ...contexts: unknown[]
): void {
  const ret = resolveUrl(contexts, "return_url");
  const cancel = resolveUrl(contexts, "cancel_url");
  const entry: ApprovalContext = {
    returnUrl: ret.url,
    cancelUrl: cancel.url,
    ignoredReturnUrl: ret.ignored,
    ignoredCancelUrl: cancel.ignored,
  };
  if (
    !entry.returnUrl &&
    !entry.cancelUrl &&
    !entry.ignoredReturnUrl &&
    !entry.ignoredCancelUrl
  ) {
    return;
  }

  const map = store();
  map.set(orderId, entry);
  while (map.size > MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getApprovalContext(orderId: string): ApprovalContext {
  return store().get(orderId) ?? {};
}
