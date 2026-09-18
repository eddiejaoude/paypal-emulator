/**
 * Pure argument validation + result-unwrapping helpers for the MCP tools.
 *
 * Kept in their own module (no imports) so they're unit-testable in isolation
 * and so the tool registry stays free of heavy dependencies. Every thrown
 * Error here surfaces to the agent as an `isError` tool result, so the messages
 * are written for a machine caller to act on.
 */

// ─── Shared patterns ───────────────────────────────────────────────────────────

/**
 * PayPal money amount: digits with at most 2 decimals. Written once and
 * exported so the tool schemas can advertise (via JSON Schema `pattern`)
 * exactly what this module enforces — a constraint that drifts from the
 * validator is worse than none, because the agent trusts what tools/list says.
 * No `g` flag, so the instance is stateless and safe to share.
 */
export const MONEY_RE = /^[0-9]+(\.[0-9]{1,2})?$/;

/** 3-letter upper-case ISO currency code — advertised as a `pattern` too. */
export const CURRENCY_RE = /^[A-Z]{3}$/;

// ─── Argument parsing ──────────────────────────────────────────────────────────

/** Read a required non-empty string, distinguishing "missing" from "wrong type". */
export function reqStr(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (v === undefined || v === null) {
    throw new Error(`Missing required argument: ${key}`);
  }
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`Argument '${key}' must be a non-empty string`);
  }
  return v;
}

/** Read a required string constrained to an allowed set. */
export function reqEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T {
  const v = reqStr(args, key);
  if (!(allowed as readonly string[]).includes(v)) {
    throw new Error(
      `Invalid ${key}: '${v}' (expected one of ${allowed.join(", ")})`,
    );
  }
  return v as T;
}

/**
 * Parse a list `limit` argument into a clamped row count.
 *
 * Floor first, then require >= 1 — so `0`, negatives, and fractions like `0.5`
 * (which floors to 0) fall back to the default instead of returning an empty
 * list. Anything valid is clamped to `max`.
 */
export function limitArg(
  args: Record<string, unknown>,
  fallback = 50,
  max = 500,
): number {
  const raw = args.limit;
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  if (floored < 1) return fallback;
  return Math.min(floored, max);
}

/** Optional PayPal money amount: present-but-invalid throws; absent = undefined. */
export function optAmount(
  args: Record<string, unknown>,
  key: string,
): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  // ≤2 decimals, via the string form: the amount is serialised downstream with
  // toFixed(2), so 0.001 would silently become "0.00" and 9.999 would round to
  // a different amount than validated. String(1e21) is "1e+21" → also rejected.
  if (
    typeof v !== "number" ||
    !Number.isFinite(v) ||
    v <= 0 ||
    !MONEY_RE.test(String(v))
  ) {
    throw new Error(
      `Invalid ${key}: must be a positive number with at most 2 decimals`,
    );
  }
  return v;
}

/** Required PayPal money amount string, e.g. "9.99" (> 0, ≤ 2 decimals). */
export function reqMoney(args: Record<string, unknown>, key: string): string {
  const v = reqStr(args, key);
  if (!MONEY_RE.test(v) || Number(v) <= 0) {
    throw new Error(`Invalid ${key}: use a positive value like "9.99"`);
  }
  return v;
}

/** Optional 3-letter ISO currency, upper-case; falls back when absent. */
export function optCurrency(
  args: Record<string, unknown>,
  key: string,
  fallback: string,
): string {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "string" || !CURRENCY_RE.test(v)) {
    throw new Error(`Invalid ${key}: use a 3-letter ISO code like "USD"`);
  }
  return v;
}

/**
 * Enforce the `additionalProperties: false` that every tool schema advertises.
 *
 * Without this the keyword is decoration: a mistyped argument name (`orderID`
 * for `orderId`) is silently dropped, and the call then either fails with a
 * misleading "missing required argument" or — on an OPTIONAL argument like a
 * refund `amount` — succeeds with the wrong behaviour (a full refund). The
 * constraint is read off the advertised schema rather than restated per tool,
 * so whatever tools/list promised is exactly what tools/call enforces.
 */
export function rejectUnknownArgs(
  args: Record<string, unknown>,
  schema: Record<string, unknown>,
): void {
  if (schema.additionalProperties !== false) return;
  // The schema is advertised JSON (Record<string, unknown>), so narrow rather
  // than assert: a schema with no `properties` accepts nothing, which is
  // exactly how the no-argument tools are written.
  const props = schema.properties;
  const accepted =
    typeof props === "object" && props !== null ? Object.keys(props) : [];
  const unknown = Object.keys(args).filter((key) => !accepted.includes(key));
  if (unknown.length === 0) return;
  throw new Error(
    `Unknown argument${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} ` +
      `(this tool accepts ${accepted.length > 0 ? accepted.join(", ") : "no arguments"})`,
  );
}

// ─── Result unwrapping ──────────────────────────────────────────────────────────

/**
 * Studio's Server Actions report failure by RESOLVING with `{success:false,
 * error}` rather than throwing. Left alone, `tools/call` would wrap that as a
 * success. Rethrow so the failure surfaces as an `isError` tool result.
 *
 * A failure with no `error` (or an empty one) still has to say something the
 * agent can act on: the bare two-word fallback this replaced named neither
 * the surface nor a next step (#426). There is no cause to keep here, because
 * nothing was thrown: the action returned this result, and the string is all
 * it returned.
 */
export function unwrap<T extends { success: boolean; error?: string }>(
  result: T,
): T {
  if (result && result.success === false) {
    throw new Error(
      result.error !== undefined && result.error !== ""
        ? result.error
        : "The Studio action failed and reported no reason. Check the " +
            "resource in the Studio dashboard for its current state, then " +
            "call this tool again.",
    );
  }
  return result;
}

/**
 * Tunnel actions report a hard failure in `state.error`, and a half-failure
 * (tunnel up but no PayPal webhook) in `state.webhookError`. Both must
 * surface: a "success" with no registration leaves the agent waiting for
 * webhook deliveries that can never arrive.
 *
 * Both are raised verbatim. `webhookError` carries
 * `webhookRegistrationFailure`'s whole sentence (lib/tunnel.ts), which
 * already says that nothing will be delivered until a webhook is registered;
 * this used to append a second copy of that clause (#431).
 */
export function tunnelOrThrow<
  T extends { error: string | null; webhookError?: string | null },
>(state: T): T {
  if (state.error) throw new Error(state.error);
  if (state.webhookError) throw new Error(state.webhookError);
  return state;
}

/** A poll start that refused lands its reason in `lastError` with `active:false`. */
export function pollerOrThrow<
  T extends { active: boolean; lastError: string | null },
>(state: T): T {
  if (!state.active && state.lastError) throw new Error(state.lastError);
  return state;
}
