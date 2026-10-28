/**
 * The contract between PayPal Emulator's v6 web SDK shim (#620) and the two PayPal Emulator
 * surfaces it talks to: the approve page it opens as the checkout popup, and
 * the approval endpoint it reads the outcome from.
 *
 * Shared by the route that serves the shim (which passes these into the
 * script, because the script runs on the developer's page and can import
 * nothing), the approve page, and the endpoint. No "server-only": the approve
 * page's client component reads the message source.
 */

/**
 * The shim's own revision, in its URL. Bumped when the shim's behavior changes
 * in a way a developer's page could notice, so a bug report that quotes the
 * script URL says which shim it ran. Only the current revision is served.
 */
export const SDK_SHIM_REVISION = "1";

/** The base every shim URL hangs off: `/api/sdk-shim/v6/<revision>`. */
export const SDK_SHIM_BASE = `/api/sdk-shim/v6/${SDK_SHIM_REVISION}`;

/** The script a page loads instead of `https://www.sandbox.paypal.com/web-sdk/v6/core`. */
export const SDK_SHIM_CORE_PATH = `${SDK_SHIM_BASE}/core`;

/** Where the shim reads whether the buyer approved: `?token=<id>`. */
export const SDK_SHIM_APPROVAL_PATH = `${SDK_SHIM_BASE}/approval`;

/**
 * Sent with every shim response, so a bug report that includes response
 * headers can never be read as one about PayPal's SDK.
 */
export const SDK_SHIM_HEADER = "x-paypal-emulator-sdk-shim";

/** The header's value: the PayPal SDK major the shim imitates, then its revision. */
export const SDK_SHIM_ID = `v6/${SDK_SHIM_REVISION}`;

/**
 * The query parameters the shim adds to `/approve?token=<id>` when it opens
 * it as the checkout popup. `shim` carries SDK_SHIM_ID; `openerOrigin` is the
 * page's origin, which the approve page posts its message to and nowhere
 * else.
 */
export const SDK_SHIM_PARAMS = {
  shim: "paypal_emulator_sdk_shim",
  openerOrigin: "paypal_emulator_opener_origin",
} as const;

/**
 * `source` on the message the approve page posts to the page that opened it.
 * The message only says "the buyer made a choice about this token"; the shim
 * reads what that choice was from the approval endpoint, so a message can
 * never be what makes onApprove fire.
 */
export const SDK_SHIM_MESSAGE_SOURCE = "paypal-emulator-sdk-shim";

/** The message the approve page posts: `{ source, token }`. */
export interface SdkShimMessage {
  source: typeof SDK_SHIM_MESSAGE_SOURCE;
  token: string;
}

/**
 * What the approval endpoint answers for a token: which resource it is and
 * whether the buyer approved it. `approved` is decided on the server so the
 * shim carries no copy of PayPal Emulator's status vocabulary. The status itself is
 * left out on purpose: PayPal Emulator's store holds a fresh order as PENDING while
 * the Orders API presents it as CREATED, and a developer's page should not
 * see a status its own GET of the order never shows.
 */
export interface SdkShimApproval {
  token: string;
  kind: "order" | "subscription" | "setup-token";
  approved: boolean;
}
