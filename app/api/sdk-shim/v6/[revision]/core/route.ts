/**
 * GET /api/sdk-shim/v6/<revision>/core: PayPal Emulator's offline stand-in for
 * PayPal's v6 web SDK, the script a page loads instead of
 * https://www.sandbox.paypal.com/web-sdk/v6/core (#620). The shim itself is
 * lib/sdk-shim/browser.ts; this route tells it where it came from.
 *
 * A `<script src>` is a no-cors fetch, so this answers any page's Origin:
 * the script carries no data. It is never cached, because it bakes in
 * whether PayPal Emulator is offline, and a reload must see the mode PayPal Emulator is in now.
 * It answers only a request addressed to this machine, though: the Host gate
 * runs here and not only in proxy.ts (#944).
 */

import { isOffline } from "@/lib/env";
import { forbiddenTunnel } from "@/lib/request-origin";
import { snapshotRefusal } from "@/lib/mode-copy";
import { sandboxSnapshotActive } from "@/lib/state-store";
import { renderShimScript } from "@/lib/sdk-shim/browser";
import {
  SDK_SHIM_APPROVAL_PATH,
  SDK_SHIM_CORE_PATH,
  SDK_SHIM_HEADER,
  SDK_SHIM_ID,
  SDK_SHIM_MESSAGE_SOURCE,
  SDK_SHIM_PARAMS,
  SDK_SHIM_REVISION,
} from "@/lib/sdk-shim/protocol";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ revision: string }> };

const SANDBOX_REFUSAL =
  "PayPal Emulator's API target is PayPal's sandbox, so its offline SDK shim cannot " +
  "approve payments: your orders are PayPal's now. Load " +
  "https://www.sandbox.paypal.com/web-sdk/v6/core while you test against " +
  "the sandbox, or switch PayPal Emulator back to the local emulator.";

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const forbidden = forbiddenTunnel(req, "SDK shim script");
  if (forbidden) return forbidden;
  const { revision } = await ctx.params;
  const headers = {
    "Cache-Control": "no-store",
    [SDK_SHIM_HEADER]: SDK_SHIM_ID,
  };
  const paypalEmulatorOrigin = new URL(req.url).origin;

  if (revision !== SDK_SHIM_REVISION) {
    return new Response(
      `PayPal Emulator serves its v6 SDK shim at revision ${SDK_SHIM_REVISION} only. ` +
        `Load ${paypalEmulatorOrigin}${SDK_SHIM_CORE_PATH}.`,
      {
        status: 404,
        headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
      },
    );
  }

  const unavailable = (await isOffline())
    ? null
    : sandboxSnapshotActive()
      ? snapshotRefusal("PayPal Emulator's offline SDK shim")
      : SANDBOX_REFUSAL;

  return new Response(
    renderShimScript({
      revision: SDK_SHIM_REVISION,
      shimId: SDK_SHIM_ID,
      paypalEmulatorOrigin,
      approvePath: "/approve",
      approvalUrl: `${paypalEmulatorOrigin}${SDK_SHIM_APPROVAL_PATH}`,
      messageSource: SDK_SHIM_MESSAGE_SOURCE,
      params: SDK_SHIM_PARAMS,
      unavailable,
    }),
    {
      headers: {
        ...headers,
        "Content-Type": "text/javascript; charset=utf-8",
      },
    },
  );
}
