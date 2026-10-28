import { NextResponse } from "next/server";

/**
 * The one error envelope every endpoint under app/api answers with.
 *
 * No "server-only" import: the client components that read these bodies
 * (the webhook payload drawer, the sidebar feed) import the type.
 *
 * `name` is a stable, greppable key — a spec, the docs and a caller's switch
 * all key on it and never on prose. `message` is the sentence a developer
 * reads. That is the same pair `forbiddenOrigin` and `forbiddenLocalControl`
 * already return (lib/request-origin.ts), so a caller has exactly one shape
 * to parse whether it was refused at the gate or inside the handler.
 */
export interface ApiError {
  /** `PAYPAL_EMULATOR_`-prefixed, SCREAMING_SNAKE, stable across wording changes. */
  name: string;
  /** One or two sentences, addressed to the developer reading the UI. */
  message: string;
}

/**
 * Build the refusal. `extra` carries the fields a particular endpoint's
 * clients act on beyond the envelope — the webhook retry's `blockReason`, a
 * re-verification's `verification` — which stay alongside `name`/`message`
 * rather than nested, because that is how they were already consumed.
 *
 * A `NextResponse`, matching the handlers that return one; `init` exists for
 * the one refusal that also needs a header (`Retry-After` on a 503).
 */
export function jsonError(
  status: number,
  name: string,
  message: string,
  extra?: Record<string, unknown>,
  init?: Omit<ResponseInit, "status">,
): NextResponse {
  return NextResponse.json({ name, message, ...extra }, { ...init, status });
}
