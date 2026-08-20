import "server-only";

/**
 * Per-order approval context — the application_context.return_url /
 * cancel_url a create-order request supplied. The approval page uses them to
 * redirect the "buyer" back into the developer's app exactly like real
 * PayPal does (?token=<orderId>&PayerID=… on approve, ?token=<orderId> on
 * cancel), which is what makes onCancel handling testable offline.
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
  __studioApprovalContext?: Map<string, ApprovalContext>;
};

function store(): Map<string, ApprovalContext> {
  return (globalForApproval.__studioApprovalContext ??= new Map());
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

export function rememberApprovalContext(
  orderId: string,
  applicationContext: unknown,
): void {
  const ctx = (applicationContext ?? {}) as Record<string, unknown>;
  const entry: ApprovalContext = {
    returnUrl: safeUrl(ctx.return_url),
    cancelUrl: safeUrl(ctx.cancel_url),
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
