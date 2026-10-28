import "server-only";

/**
 * Per-order approval context: the return_url / cancel_url a create request
 * supplied. The approval page uses them to redirect the "buyer" back into
 * the developer's app exactly like real PayPal does (?token=<orderId>&PayerID=…
 * on approve, ?token=<orderId> on cancel), which is what makes onCancel
 * handling testable offline.
 *
 * An order names them in `payment_source.paypal.experience_context`, PayPal's
 * current field, or in the deprecated top-level `application_context`; a
 * subscription only has the latter. The caller passes every context the
 * request carries, most current first, and each URL is taken from the first
 * one that supplies a usable value (#838).
 * https://developer.paypal.com/docs/api/orders/v2/#definition-paypal_wallet_experience_context
 *
 * In-memory on purpose: approval context matters for minutes, not restarts,
 * and real PayPal's checkout session is similarly ephemeral. globalThis
 * keeps it across dev HMR.
 */

export interface ApprovalContext {
  returnUrl?: string;
  cancelUrl?: string;
}

const MAX_ENTRIES = 500;

const globalForApproval = globalThis as unknown as {
  __paypalEmulatorApprovalContext?: Map<string, ApprovalContext>;
};

function store(): Map<string, ApprovalContext> {
  return (globalForApproval.__paypalEmulatorApprovalContext ??= new Map());
}

/** Only http(s) URLs are ever redirected to. */
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** The first context, in precedence order, whose `key` is a usable URL. */
function firstUrl(
  contexts: readonly unknown[],
  key: string,
): string | undefined {
  for (const context of contexts) {
    if (typeof context !== "object" || context === null) continue;
    const url = safeUrl((context as Record<string, unknown>)[key]);
    if (url) return url;
  }
  return undefined;
}

export function rememberApprovalContext(
  orderId: string,
  ...contexts: unknown[]
): void {
  const entry: ApprovalContext = {
    returnUrl: firstUrl(contexts, "return_url"),
    cancelUrl: firstUrl(contexts, "cancel_url"),
  };
  if (!entry.returnUrl && !entry.cancelUrl) return;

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
